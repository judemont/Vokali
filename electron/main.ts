/**
 * VOKALI — processus principal Electron.
 *
 * Aucune dépendance externe : le main fait trois choses,
 *
 *   1. Ouvre une fenêtre (état sauvegardé) et sert le renderer Svelte.
 *   2. Gère yt-dlp : détection du chemin, auto-install au premier lancement
 *      (binaire officiel depuis GitHub, SHA256 vérifié), rafraîchissement
 *      automatique si une extraction échoue.
 *   3. Télécharge l'audio des liens YouTube dans une bibliothèque locale
 *      (userData/tracks) : re-écoute instantanée, zéro re-téléchargement.
 *
 * Tout passe par IPC : le renderer ne touche ni au disque ni aux process.
 * (`--selftest` lance une vérification sans fenêtre, pour les tests headless.)
 */

import { app, BrowserWindow, ipcMain, Menu } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import type { DownloadProgress, TrackMeta } from '../src/lib/ipc-types';

/* ── chemins ───────────────────────────────────────────────────────────────── */

// Nom d'app canonique : sans ça, Electron dérive les chemins du champ « name »
// de package.json (tout en minuscules) → ~/.config/vokali. On veut Vokali.
app.setName('Vokali');

/** Dossier de données de l'app (~/.config/Vokali sur Linux). */
const USER_DATA = app.getPath('userData');
const TRACKS_DIR = join(USER_DATA, 'tracks');
const BIN_DIR = join(USER_DATA, 'bin');
/** Binaire yt-dlp installé par l'app. */
const MANAGED_YTDLP = join(BIN_DIR, 'yt-dlp');
/** Version du binaire installé, pour éviter un appel au premier lancement. */
const VERSION_FILE = join(BIN_DIR, 'version.txt');
/** Taille/framboise de la fenêtre persistée ici. */
const WINDOW_STATE_FILE = join(USER_DATA, 'window.json');

/* ── fenêtre ───────────────────────────────────────────────────────────────── */

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

const DEFAULT_STATE: WindowState = { width: 1280, height: 800, maximized: false };

let win: BrowserWindow | null = null;

async function loadWindowState(): Promise<WindowState> {
  try {
    const raw = JSON.parse(await readFile(WINDOW_STATE_FILE, 'utf8')) as Partial<WindowState>;
    return {
      x: typeof raw.x === 'number' ? raw.x : undefined,
      y: typeof raw.y === 'number' ? raw.y : undefined,
      width: typeof raw.width === 'number' && raw.width >= 960 ? raw.width : DEFAULT_STATE.width,
      height: typeof raw.height === 'number' && raw.height >= 600 ? raw.height : DEFAULT_STATE.height,
      maximized: raw.maximized === true
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

async function saveWindowState(): Promise<void> {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  const bounds = win.getNormalBounds();
  const state: WindowState = {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    maximized: win.isMaximized()
  };
  try {
    await writeFile(WINDOW_STATE_FILE, JSON.stringify(state));
  } catch {
    /* rien de grave : on repartira des valeurs par défaut */
  }
}

/** Envoie un événement au renderer si la fenêtre existe encore. */
function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function sendProgress(progress: DownloadProgress): void {
  send('track:progress', progress);
}

/* ── menu ──────────────────────────────────────────────────────────────────── */

/**
 * Barre masquée (autoHideMenuBar) mais raccourcis actifs : Ctrl+N nouvelle
 * piste, Ctrl+Q quitter, F11 plein écran. Le renderer reçoit ui:focus-input.
 */
function buildMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'File',
        submenu: [
          {
            label: 'New track…',
            accelerator: 'CmdOrCtrl+N',
            click: () => send('ui:focus-input', null)
          },
          { type: 'separator' },
          { role: 'quit' }
        ]
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      }
    ])
  );
}

async function createWindow(): Promise<void> {
  const state = await loadWindowState();
  win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 600,
    // L'app s'ouvre directement en plein écran : c'est un visualiseur de fête,
    // pas une fenêtre de bureau. F11 permet de sortir quand même.
    fullscreen: true,
    fullscreenable: true,
    backgroundColor: '#050508', // jamais de flash blanc au démarrage
    autoHideMenuBar: true,
    icon: join(app.getAppPath(), 'build', 'icon.png'),
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  if (state.maximized) win.maximize();

  win.once('ready-to-show', () => {
    win?.show();
    // Certains WM Linux ignorent l'option fullscreen à la création :
    // on la ré-applique une fois la fenêtre affichée.
    win?.setFullScreen(true);
  });
  win.on('close', () => void saveWindowState());
  win.on('closed', () => {
    win = null;
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Dev : le serveur Vite. Prod : le build statique.
  const devUrl = process.env.VOKALI_DEV_URL;
  if (devUrl) await win.loadURL(devUrl);
  else await win.loadFile(join(app.getAppPath(), 'dist', 'index.html'));
}

/* ── gestionnaire yt-dlp ───────────────────────────────────────────────────── */

const YTDL_RELEASES = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download';

/** Nom du binaire autonome officiel pour la plateforme courante (pas de Python requis). */
function ytDlpAsset(): string {
  if (process.platform === 'linux') {
    return process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
  }
  if (process.platform === 'win32') return 'yt-dlp.exe';
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'yt-dlp_macos_legacy' : 'yt-dlp_macos';
  }
  throw new Error(`unsupported platform: ${process.platform}`);
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    const s = await stat(file);
    return s.isFile() && (s.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Chemin yt-dlp utilisable, ou '' si rien n'est prêt. */
async function findYtDlp(): Promise<string> {
  const fromEnv = process.env.VOKALI_YTDLP;
  if (fromEnv && (await isExecutable(fromEnv))) return fromEnv;
  if (await isExecutable(MANAGED_YTDLP)) return MANAGED_YTDLP;
  return '';
}

/** Exécute une commande et renvoie stdout (trim), avec timeout. */
function runCapture(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let done = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c: Buffer) => {
      out += c.toString();
    });
    child.on('error', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, out });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, out });
    });
  });
}

async function ytDlpVersion(bin: string): Promise<string> {
  const res = await runCapture(bin, ['--version'], 15000);
  return res.code === 0 ? res.out.trim() : 'unknown';
}

/**
 * Télécharge le binaire officiel yt-dlp (release GitHub), vérifie son SHA256
 * contre le fichier SHA2-256SUMS de la même release, puis le rend exécutable.
 */
async function installManagedYtDlp(): Promise<void> {
  const asset = ytDlpAsset();
  // Staging DANS le dossier de destination : le rename final reste sur le
  // même système de fichiers (un rename /tmp → $HOME échoue en EXDEV).
  await mkdir(BIN_DIR, { recursive: true });
  const staging = await mkdtemp(join(BIN_DIR, 'staging-'));
  try {
    // SHA2-256SUMS d'abord : petit fichier, pas de progression utile.
    const sumsRes = await fetch(`${YTDL_RELEASES}/SHA2-256SUMS`);
    if (!sumsRes.ok) throw new Error(`SHA2-256SUMS: HTTP ${sumsRes.status}`);
    const sums = await sumsRes.text();
    const wanted = sums
      .split('\n')
      .find((line) => line.trimEnd().endsWith(asset))
      ?.trim()
      .split(/\s+/)[0];
    if (!wanted) throw new Error(`SHA2-256SUMS does not list ${asset}`);

    // Binaire : téléchargement streamé avec progression pour l'UI.
    const binRes = await fetch(`${YTDL_RELEASES}/${asset}`);
    if (!binRes.ok || binRes.body === null) throw new Error(`download: HTTP ${binRes.status}`);
    const total = Number(binRes.headers.get('content-length') ?? 0);
    const chunks: Buffer[] = [];
    let received = 0;
    const reader = binRes.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const buf = Buffer.from(value);
      chunks.push(buf);
      received += buf.length;
      if (total > 0) {
        sendProgress({ stage: 'ytdlp', percent: received / total });
      }
    }
    const binary = Buffer.concat(chunks);
    const digest = createHash('sha256').update(binary).digest('hex');
    if (digest !== wanted) throw new Error('SHA256 mismatch — download corrupted, retry');

    // Écriture dans le staging (même système de fichiers que la destination)
    // puis rename atomique. Le chmod explicite garantit le bit exécutable
    // même si le système de fichiers ne conserve pas le mode.
    const staged = join(staging, 'yt-dlp');
    await writeFile(staged, binary, { mode: 0o755 });
    await chmod(staged, 0o755);
    await rm(MANAGED_YTDLP, { force: true });
    await rename(staged, MANAGED_YTDLP);
    await writeFile(VERSION_FILE, await ytDlpVersion(MANAGED_YTDLP));
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Séquence utilisée par les tests headless. */
async function ytDlpStatus(): Promise<{ ready: boolean; path: string; managed: boolean; version: string }> {
  const found = await findYtDlp();
  return {
    ready: found !== '',
    path: found,
    managed: found === MANAGED_YTDLP,
    version: found !== '' ? await ytDlpVersion(found) : 'none'
  };
}

/**
 * Garantit un yt-dlp exécutable. Ordre : variable d'environnement, binaire
 * déjà installé, téléchargement officiel (auto-install du premier lancement).
 */
async function ensureYtDlp(): Promise<string> {
  const found = await findYtDlp();
  if (found !== '') return found;
  sendProgress({ stage: 'ytdlp', percent: null });
  await installManagedYtDlp();
  return MANAGED_YTDLP;
}

/* ── liens YouTube ─────────────────────────────────────────────────────────── */

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Extrait l'id vidéo des formes courantes d'URL (ou d'un id nu). */
function parseVideoId(raw: string): string | null {
  const text = raw.trim();
  if (VIDEO_ID_RE.test(text)) return text;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    const host = url.hostname.replace(/^(www|m)\./, '');
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0] ?? '';
      return VIDEO_ID_RE.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'music.youtube.com') {
      const v = url.searchParams.get('v');
      if (v && VIDEO_ID_RE.test(v)) return v;
      const parts = url.pathname.split('/').filter(Boolean);
      const marker = parts.findIndex((p) => p === 'shorts' || p === 'embed' || p === 'live');
      if (marker >= 0 && parts[marker + 1] && VIDEO_ID_RE.test(parts[marker + 1])) {
        return parts[marker + 1];
      }
    }
  } catch {
    /* pas une URL valide */
  }
  return null;
}

/* ── bibliothèque ──────────────────────────────────────────────────────────── */

function metaPath(id: string): string {
  return join(TRACKS_DIR, `${id}.json`);
}

async function listLibrary(): Promise<TrackMeta[]> {
  let entries: string[] = [];
  try {
    entries = await readdir(TRACKS_DIR);
  } catch {
    return [];
  }
  const metas: TrackMeta[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(await readFile(join(TRACKS_DIR, entry), 'utf8')) as TrackMeta;
      if (typeof meta.id === 'string' && typeof meta.file === 'string') {
        await stat(meta.file).then(
          () => metas.push(meta),
          () => undefined
        );
      }
    } catch {
      /* json corrompu : on l'ignore */
    }
  }
  metas.sort((a, b) => b.addedAt - a.addedAt);
  return metas;
}

async function readMeta(id: string): Promise<TrackMeta | null> {
  try {
    return JSON.parse(await readFile(metaPath(id), 'utf8')) as TrackMeta;
  } catch {
    return null;
  }
}

async function writeMeta(meta: TrackMeta): Promise<void> {
  await mkdir(TRACKS_DIR, { recursive: true });
  await writeFile(metaPath(meta.id), JSON.stringify(meta));
}

/* ── téléchargement ────────────────────────────────────────────────────────── */

/** Traduit une erreur yt-dlp brute en une phrase calme pour l'UI. */
function prettifyError(message: string): string {
  const lower = message.toLowerCase();
  if (str(lower, 'age-restricted') || str(lower, 'age restricted') || str(lower, 'confirm your age')) {
    return 'this video is age-restricted — try another link';
  }
  if (str(lower, 'sign in to confirm') || str(lower, 'not a bot')) {
    return 'youtube is asking for a sign-in (anti-bot check) — retry in a moment, or export cookies from a logged-in session';
  }
  if (str(lower, 'private') || str(lower, 'unavailable') || str(lower, 'removed')) {
    return 'this video is private or unavailable — try another link';
  }
  if (str(lower, 'no video formats') || str(lower, 'requested format is not available')) {
    return 'no audio stream available for this video — try another link';
  }
  if (str(lower, 'live event will begin') || str(lower, 'is live')) {
    return 'live streams cannot be analyzed — use a finished video';
  }
  return `the download failed — ${message.slice(0, 140)}`;
}

function str(haystack: string, needle: string): boolean {
  return haystack.includes(needle);
}

/**
 * Télécharge une piste. Renvoie la méta (déjà en bibliothèque → pas de
 * re-téléchargement). La progression part au renderer au fil des lignes de
 * yt-dlp ([download] 12.3% of … at …).
 */
async function downloadTrack(url: string): Promise<TrackMeta> {
  const id = parseVideoId(url);
  if (id === null) throw new Error('that does not look like a YouTube link');

  // Bibliothèque : re-écoute instantanée.
  const existing = await readMeta(id);
  if (existing && (await stat(existing.file).then(() => true, () => false))) {
    return existing;
  }

  const bin = await ensureYtDlp();
  await mkdir(TRACKS_DIR, { recursive: true });
  const canonical = `https://www.youtube.com/watch?v=${id}`;
  const outTemplate = join(TRACKS_DIR, `${id}.%(ext)s`);

  const result = await runYtDlp(bin, outTemplate, canonical);
  if ('error' in result) {
    // Un échec d'extraction signifie souvent un yt-dlp périmé : si le binaire
    // est géré par l'app, on se met à jour une fois puis on réessaie.
    const heuristics = /unable to extract|no such option|sign in to confirm|not a bot|failed to morsel/i;
    if (heuristics.test(result.error) && bin === MANAGED_YTDLP) {
      sendProgress({ stage: 'ytdlp', percent: null });
      await rm(MANAGED_YTDLP, { force: true }).catch(() => undefined);
      const fresh = await ensureYtDlp();
      const retry = await runYtDlp(fresh, outTemplate, canonical);
      if ('error' in retry) throw new Error(prettifyError(retry.error));
      return retry.meta;
    }
    throw new Error(prettifyError(result.error));
  }
  return result.meta;
}

interface YtDlpSuccess {
  meta: TrackMeta;
}
interface YtDlpFailure {
  error: string;
}

/** Un appel yt-dlp complet : télécharge, renomme proprement, écrit la méta. */
async function runYtDlp(bin: string, outTemplate: string, canonicalUrl: string): Promise<YtDlpSuccess | YtDlpFailure> {
  return new Promise<YtDlpSuccess | YtDlpFailure>((resolve) => {
    const args = [
      '-f',
      'bestaudio[ext=m4a]/bestaudio',
      '--no-playlist',
      '--no-warnings',
      '--newline',
      '--print-json'
    ];
    // Cookies facultatifs (VOKALI_COOKIES=/chemin/cookies.txt) : à n'utiliser
    // que si YouTube demande une connexion sur ce réseau malgré tout.
    const cookies = process.env.VOKALI_COOKIES?.trim();
    if (cookies) args.push('--cookies', cookies);
    args.push('-o', outTemplate, canonicalUrl);
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString();
      // Dernière ligne de progression : [download]  12.3% of 3.42MiB at 1.2MiB/s
      const lines = stdout.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const m = lines[i].match(/\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+\S+\s+at\s+(\S+)/);
        if (m) {
          sendProgress({
            stage: 'audio',
            percent: Number(m[1]) / 100,
            speed: m[2]
          });
          break;
        }
      }
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString();
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      resolve({ error: `yt-dlp could not start: ${err.message}` });
    });
    child.on('close', async (code) => {
      if (settled) return;
      settled = true;
      const tail = stderr.trim().split('\n').slice(-3).join(' ');
      if (code !== 0) {
        resolve({ error: tail !== '' ? tail : `yt-dlp exited with code ${code}` });
        return;
      }
      // Le JSON de yt-dlp arrive sur stdout, éventuellement après des lignes
      // de progression : on garde le dernier objet valide.
      let info: Record<string, unknown> | null = null;
      for (const line of stdout.split('\n')) {
        const t = line.trim();
        if (t.startsWith('{')) {
          try {
            info = JSON.parse(t) as Record<string, unknown>;
          } catch {
            /* ligne partielle, on ignore */
          }
        }
      }
      if (info === null) {
        resolve({ error: 'yt-dlp produced no metadata' });
        return;
      }
      const id = extractId(info);
      const filepath = await extractFilepath(info, id);
      if (id === '' || filepath === null) {
        resolve({ error: 'yt-dlp metadata is incomplete' });
        return;
      }
      const meta: TrackMeta = {
        id,
        title: typeof info.title === 'string' ? info.title : 'Untitled',
        duration: typeof info.duration === 'number' ? Math.round(info.duration) : 0,
        addedAt: Date.now(),
        file: filepath
      };
      try {
        await writeMeta(meta);
        resolve({ meta });
      } catch (err) {
        resolve({ error: `could not save metadata: ${err instanceof Error ? err.message : String(err)}` });
      }
    });
  });
}

/** Id vidéo depuis l'info dict yt-dlp (robuste : id parfois absent). */
function extractId(info: Record<string, unknown>): string {
  return typeof info.id === 'string' ? info.id : '';
}

/**
 * Trouve le fichier écrit par yt-dlp. L'info dict imprimée par --print-json
 * ne contient pas toujours requested_downloads[].filepath selon la version :
 * on essaie dans l'ordre filepath (requested_downloads), filename, _filename,
 * puis on retombe sur le fichier réellement présent dans TRACKS_DIR.
 */
async function extractFilepath(info: Record<string, unknown>, id: string): Promise<string | null> {
  const requested = info.requested_downloads;
  if (Array.isArray(requested)) {
    for (const rd of requested) {
      if (rd !== null && typeof rd === 'object') {
        const fp = (rd as Record<string, unknown>).filepath;
        if (typeof fp === 'string' && fp !== '') return fp;
      }
    }
  }
  for (const key of ['filename', '_filename']) {
    const value = info[key];
    if (typeof value === 'string' && value !== '') {
      try {
        await stat(value);
        return value;
      } catch {
        /* n'existe pas (skip-download) : on continue */
      }
    }
  }
  // Dernier recours : le fichier que yt-dlp a réellement laissé sur place.
  if (id !== '') {
    const entries = await readdir(TRACKS_DIR).catch(() => []);
    const found = entries.find((entry) => entry.startsWith(`${id}.`));
    if (found) return join(TRACKS_DIR, found);
  }
  return null;
}

/* ── IPC ───────────────────────────────────────────────────────────────────── */

function registerIpc(): void {
  ipcMain.handle('lib:list', () => listLibrary());
  ipcMain.handle('track:download', (_e, url: unknown) => {
    if (typeof url !== 'string') return Promise.reject(new Error('bad request'));
    return downloadTrack(url);
  });
  ipcMain.handle('track:read', async (_e, id: unknown): Promise<Uint8Array> => {
    if (typeof id !== 'string') throw new Error('bad request');
    const meta = await readMeta(id);
    if (meta === null) throw new Error('this track is no longer in the library');
    return new Uint8Array(await readFile(meta.file));
  });
  ipcMain.handle('track:delete', async (_e, id: unknown): Promise<TrackMeta[]> => {
    if (typeof id !== 'string') throw new Error('bad request');
    const meta = await readMeta(id);
    if (meta !== null) {
      await rm(meta.file, { force: true }).catch(() => undefined);
      await rm(metaPath(id), { force: true }).catch(() => undefined);
    }
    return listLibrary();
  });
  ipcMain.handle('ytdlp:status', () => ytDlpStatus());
}

/* ── selftest (headless, sans fenêtre) ─────────────────────────────────────── */

/**
 * Séquence de vérification sans UI : yt-dlp prêt, version lisible,
 * bibliothèque listable. `--download <url>` ajoute un vrai téléchargement.
 * Sortie JSON sur stdout, code de sortie 0/1 — utilisable en CI.
 */
async function selftest(): Promise<void> {
  const args = process.argv;
  const downloadIdx = args.indexOf('--download');
  const result: Record<string, unknown> = {};
  try {
    const bin = await ensureYtDlp();
    result.ytdlp = await ytDlpStatus();
    result.library = (await listLibrary()).length;
    if (downloadIdx >= 0 && args[downloadIdx + 1]) {
      const meta = await downloadTrack(args[downloadIdx + 1]);
      result.download = { id: meta.id, title: meta.title, duration: meta.duration };
    } else {
      result.bin = bin;
    }
    result.ok = true;
  } catch (err) {
    result.ok = false;
    result.error = err instanceof Error ? err.message : String(err);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  app.exit(result.ok === true ? 0 : 1);
}

/* ── démarrage ─────────────────────────────────────────────────────────────── */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  void app.whenReady().then(async () => {
    registerIpc();
    buildMenu();
    if (argsIncludesSelftest()) {
      await selftest();
      return;
    }
    await createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

function argsIncludesSelftest(): boolean {
  return process.argv.includes('--selftest');
}
