<?php
/**
 * ═══════════════════════════════════════════════════════════════════════════════
 *
 *  VOKALI — bibliothèque partagée du backend PHP
 *
 *  Inclus par l'endpoint (api/track.php, api/health.php).
 *  Aucun routeur : chaque fichier PHP est appelé directement par Apache/nginx
 *  (ou `php -S 127.0.0.1:8787 -t server` en local).
 *
 *  PAS DE CACHE : chaque requête retélécharge l'audio (spool temporaire dans
 *  le dossier système, supprimé après envoi). C'est le choix demandé : zéro
 *  état sur le disque, l'hébergement n'a rien à stocker.
 *
 *  Variables d'environnement (définies dans la config du vhost / du pool fpm,
 *  ou exportées avant `php -S`) :
 *      YTDLP           binaire yt-dlp            (défaut "yt-dlp")
 *      ALLOWED_ORIGIN  origine autorisée en CORS (ex: https://mon-app.github.io)
 *                      — vide = same-origin, "*" = tout accepter (dev local)
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 */

declare(strict_types=1);

/** Binaire yt-dlp. */
function vk_ytdlp(): string
{
    return getenv('YTDLP') ?: 'yt-dlp';
}

/** Arrêt d'un téléchargement bloqué après ce délai (secondes). */
const VK_DOWNLOAD_TIMEOUT_S = 600;

/* ── CORS + JSON ───────────────────────────────────────────────────────────── */

/**
 * Envoie les en-têtes CORS si ALLOWED_ORIGIN est défini, et répond 204 au
 * preflight OPTIONS. À appeler en premier dans chaque endpoint.
 * Expose aussi les en-têtes X-Vokali-* pour que le frontend cross-origin puisse
 * lire les métadonnées de la réponse audio.
 */
function vk_cors(): void
{
    $origin = getenv('ALLOWED_ORIGIN') ?: '';
    if ($origin !== '') {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Vary: Origin');
        header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
        header('Access-Control-Allow-Headers: Content-Type');
        header('Access-Control-Expose-Headers: X-Vokali-Id, X-Vokali-Title, X-Vokali-Duration, Content-Length');
        header('Access-Control-Max-Age: 86400');
    }
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
        http_response_code(204);
        exit;
    }
}

function vk_send_json(int $status, array $body): void
{
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
}

function vk_send_error(int $status, string $message): void
{
    vk_send_json($status, ['error' => $message]);
}

/* ── liens YouTube ─────────────────────────────────────────────────────────── */

const VK_VIDEO_ID_RE = '/^[A-Za-z0-9_-]{11}$/';

/** Extrait l'id vidéo (11 caractères) de toutes les formes courantes d'URL YouTube. */
function vk_parse_video_id(string $raw): ?string
{
    $text = trim($raw);
    // Accepte les collages sans schéma (« youtube.com/watch?v=… »).
    if (!preg_match('#^[a-z][a-z0-9+.-]*://#i', $text)) {
        $text = 'https://' . $text;
    }
    $parts = parse_url($text);
    if ($parts === false || empty($parts['host'])) {
        return null;
    }
    $host = strtolower((string) preg_replace('#^(www|m)\.#', '', $parts['host']));
    $path = $parts['path'] ?? '';

    if ($host === 'youtu.be') {
        $segments = explode('/', trim($path, '/'));
        $id = $segments[0] ?? '';
        return preg_match(VK_VIDEO_ID_RE, $id) ? $id : null;
    }
    if ($host !== 'youtube.com' && $host !== 'music.youtube.com') {
        return null;
    }
    if (!empty($parts['query'])) {
        parse_str($parts['query'], $query);
        $v = $query['v'] ?? '';
        if (is_string($v) && preg_match(VK_VIDEO_ID_RE, $v)) {
            return $v;
        }
    }
    $segments = explode('/', trim($path, '/'));
    foreach (['shorts', 'embed', 'live'] as $marker) {
        $i = array_search($marker, $segments, true);
        if ($i !== false && isset($segments[$i + 1]) && preg_match(VK_VIDEO_ID_RE, $segments[$i + 1])) {
            return $segments[$i + 1];
        }
    }
    return null;
}

/* ── exécution de commandes ────────────────────────────────────────────────── */

/**
 * Exécute une commande (tableau d'arguments échappés individuellement — jamais
 * de chaîne passée telle quelle à un shell) et renvoie
 * ['code' => int, 'stdout' => string, 'stderr' => string].
 *
 * Essaie dans l'ordre proc_open, popen, exec, shell_exec : beaucoup
 * d'hébergements mutualisés désactivent proc_open (disable_functions), parfois
 * tout en gardant popen/exec. Sans proc_open, la commande est prefixée par
 * `timeout` (coreutils) pour borner l'attente. Si tout est désactivé, renvoie
 * un code -1 avec un message explicite.
 */
function vk_run(array $cmd, int $timeoutSec): array
{
    $cmdline = implode(' ', array_map('escapeshellarg', $cmd));

    if (function_exists('proc_open')) {
        $pipes = [];
        $proc = proc_open($cmd, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
        if (!is_resource($proc)) {
            return ['code' => -1, 'stdout' => '', 'stderr' => 'proc_open failed to start the process'];
        }
        fclose($pipes[0]);
        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);
        $stdout = '';
        $stderr = '';
        $deadline = microtime(true) + $timeoutSec;
        while (microtime(true) < $deadline) {
            $read = [$pipes[1], $pipes[2]];
            $write = null;
            $except = null;
            if (stream_select($read, $write, $except, 0, 200000) > 0) {
                foreach ($read as $pipe) {
                    $chunk = fread($pipe, 65536);
                    if ($chunk !== false && $chunk !== '') {
                        if ($pipe === $pipes[1]) {
                            $stdout .= $chunk;
                        } else {
                            $stderr .= $chunk;
                        }
                    }
                }
            }
            if (!proc_get_status($proc)['running']) {
                break;
            }
        }
        if (proc_get_status($proc)['running']) {
            proc_terminate($proc, 9);
        }
        $stdout .= (string) stream_get_contents($pipes[1]);
        $stderr .= (string) stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        $code = proc_close($proc);
        return ['code' => $code, 'stdout' => $stdout, 'stderr' => $stderr];
    }

    // Repli : popen / exec / shell_exec, bornés par `timeout` (coreutils).
    $wrapped = 'timeout ' . $timeoutSec . 's ' . $cmdline . ' 2>&1';
    if (function_exists('popen')) {
        $proc = popen($wrapped, 'r');
        if (!is_resource($proc)) {
            return ['code' => -1, 'stdout' => '', 'stderr' => 'popen failed'];
        }
        $out = (string) stream_get_contents($proc);
        $code = pclose($proc);
        return ['code' => $code, 'stdout' => $out, 'stderr' => ''];
    }
    if (function_exists('exec')) {
        $lines = [];
        $code = -1;
        exec($wrapped, $lines, $code);
        return ['code' => $code, 'stdout' => implode("\n", $lines), 'stderr' => ''];
    }
    if (function_exists('shell_exec')) {
        $out = shell_exec($wrapped);
        return ['code' => $out === null ? -1 : 0, 'stdout' => (string) $out, 'stderr' => ''];
    }
    return [
        'code' => -1,
        'stdout' => '',
        'stderr' => 'This host disables process execution (proc_open/popen/exec/shell_exec are all in disable_functions): yt-dlp cannot run here. Use a VPS, or ask the host to enable proc_open.',
    ];
}

/* ── téléchargement (sans cache : spool temporaire supprimé après envoi) ───── */

/**
 * Télécharge l'audio d'une vidéo dans un fichier temporaire (dossier système)
 * et renvoie ['path' => string, 'title' => string, 'duration' => int].
 * Le fichier appartient à l'appelant, qui doit le supprimer après usage.
 * Lance RuntimeException avec un message lisible en cas d'échec.
 */
function vk_download_track(string $id): array
{
    $tmp = tempnam(sys_get_temp_dir(), 'vokali_');
    if ($tmp === false) {
        throw new RuntimeException('Impossible de créer un fichier temporaire');
    }
    // yt-dlp écrira <tmp>.mp3 (on ajoute l'ext via le template) — on force le
    // chemin final nous-mêmes pour rester maîtres du nom.
    $outBase = $tmp . '.part';

    // yt-dlp en tableau d'arguments (échappés un par un dans vk_run) :
    // --js-runtimes node : l'extraction YouTube a besoin d'un runtime JS.
    $cmd = [
        vk_ytdlp(),
        '-x', '--audio-format', 'mp3', '--audio-quality', '128K',
        '--js-runtimes', 'node',
        '--no-playlist', '--no-warnings', '--newline', '--print-json',
        '-o', $outBase . '.%(ext)s',
        'https://www.youtube.com/watch?v=' . $id,
    ];
    ['code' => $code, 'stdout' => $stdout, 'stderr' => $stderr] = vk_run($cmd, VK_DOWNLOAD_TIMEOUT_S);

    $mp3 = $outBase . '.mp3';
    // yt-dlp écrit un objet JSON par ligne : on garde le dernier valide.
    $info = null;
    $errLines = [];
    foreach (explode("\n", $stdout . "\n" . $stderr) as $line) {
        $line = trim($line);
        if ($line === '') {
            continue;
        }
        if ($line[0] === '{') {
            $decoded = json_decode($line, true);
            if (is_array($decoded)) {
                $info = $decoded;
            }
        } else {
            $errLines[] = $line;
        }
    }

    if ($code === 0 && is_array($info) && is_file($mp3)) {
        rename($mp3, $tmp); // nom définitif sans extension parasite
        return [
            'path' => $tmp,
            'title' => is_string($info['title'] ?? null) ? $info['title'] : 'Sans titre',
            'duration' => (int) round((float) ($info['duration'] ?? 0)),
        ];
    }

    @unlink($mp3);
    @unlink($tmp);
    $tail = implode(' ', array_slice($errLines, -2));
    throw new RuntimeException($tail !== '' ? $tail : "Échec du téléchargement (code $code)");
}

/** Traduit une erreur yt-dlp brute en une phrase calme pour l'UI. */
function vk_prettify_error(string $message): string
{
    $lower = strtolower($message);
    if (str_contains($lower, 'private') || str_contains($lower, 'unavailable') || str_contains($lower, 'removed')) {
        return 'this video is private or unavailable — try another link';
    }
    if (str_contains($lower, 'age')) {
        return 'this video is age-restricted and cannot be fetched — try another link';
    }
    if (str_contains($lower, "n'a pas pu être lancé") || str_contains($lower, 'not installed') || str_contains($lower, 'no such file') || str_contains($lower, 'command not found')) {
        return 'the downloader (yt-dlp) is not installed on the server — see the README';
    }
    if (str_contains($lower, 'disables process execution')) {
        return 'this host blocks running yt-dlp (PHP process functions are disabled) — use a VPS, or ask your host to enable proc_open';
    }
    return 'the download failed — ' . mb_substr($message, 0, 160);
}

/* ── HTTP sortant + LRCLIB (paroles) ─────────────────────────────────────── */

/** Base de l'API LRCLIB (surchargeable pour les tests). */
function vk_lrclib_base(): string
{
    return getenv('LRCLIB_API') ?: 'https://lrclib.net/api';
}

/** Requête LRCLIB : ['code' => int, 'body' => string] (code 0 = injoignable). */
function vk_lrclib_query(string $path, array $params): array
{
    $url = vk_lrclib_base() . $path . '?' . http_build_query(
        array_filter($params, static fn ($v): bool => $v !== '')
    );
    return vk_http_get($url, 10);
}

/**
 * Requête HTTP GET sortante : curl si disponible (la plupart des hosts),
 * sinon file_get_contents avec contexte. Renvoie ['code' => int, 'body' => string].
 * Un code 0 = requête impossible (réseau bloqué, DNS…).
 */
function vk_http_get(string $url, int $timeoutS): array
{
    // LRCLIB demande un User-Agent descriptif — on s'exécute proprement.
    $ua = 'Vokali/1.0 (music visualizer; https://github.com/jdm/vokali)';
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        if ($ch === false) {
            return ['code' => 0, 'body' => 'curl_init failed'];
        }
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_TIMEOUT => $timeoutS,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_USERAGENT => $ua,
        ]);
        $body = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $err = curl_error($ch);
        curl_close($ch);
        if ($body === false) {
            return ['code' => 0, 'body' => $err !== '' ? $err : 'request failed'];
        }
        return ['code' => $code, 'body' => (string) $body];
    }
    $context = stream_context_create([
        'http' => [
            'method' => 'GET',
            'timeout' => $timeoutS,
            'header' => "User-Agent: $ua\r\n",
            'ignore_errors' => true,
        ],
    ]);
    $body = @file_get_contents($url, false, $context);
    if ($body === false) {
        return ['code' => 0, 'body' => 'request failed (allow_url_fopen disabled?)'];
    }
    $code = 0;
    foreach ($http_response_header ?? [] as $header) {
        if (preg_match('#^HTTP/\S+\s+(\d+)#', (string) $header, $m)) {
            $code = (int) $m[1];
        }
    }
    return ['code' => $code, 'body' => (string) $body];
}

/**
 * Nettoie un titre de vidéo YouTube et le sépare en [artiste, morceau] :
 * « Alan Walker - Faded (Official Video) [4K] » → ['Alan Walker', 'Faded'].
 * Les mentions entre parenthèses/crochets typiques de YouTube sont retirées
 * (« Official Video », « MV », « Remaster », …), les autres conservées
 * (« Remix » peut être significatif). Les « feat./ft. X » de fin sont retirés
 * pour améliorer le matching LRCLIB.
 */
function vk_split_title(string $title): array
{
    $t = str_replace(['’', '‘', '“', '”'], ["'", "'", '"', '"'], $title);
    $noise = 'official|video|audio|lyric|lyrics|visualizer|remaster|remastered|hd|4k|mv|m/v|clip|premiere|première|pre-save|version|sub|espanol|español|color coded|cover art';
    $t = (string) preg_replace_callback('#\(([^)]*)\)#', function (array $m) use ($noise): string {
        return preg_match('#\b(' . $noise . ')\b#i', $m[1]) === 1 ? ' ' : $m[0];
    }, $t);
    $t = (string) preg_replace_callback('#\[([^\]]*)\]#', function (array $m) use ($noise): string {
        return preg_match('#\b(' . $noise . ')\b#i', $m[1]) === 1 ? ' ' : $m[0];
    }, $t);
    $t = trim((string) preg_replace('#\s+#', ' ', $t));

    if (preg_match('#^(.*?)\s+[-–—]\s+(.*)$#', $t, $m) === 1) {
        $artist = trim($m[1]);
        $track = trim($m[2]);
    } else {
        $artist = '';
        $track = $t;
    }
    // « Despacito ft. Daddy Yankee » → « Despacito » (meilleur matching).
    $track = trim((string) preg_replace('#\s+(feat\.?|ft\.?)\s+.*$#i', '', $track));
    return [$artist, $track];
}
