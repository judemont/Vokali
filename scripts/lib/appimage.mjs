import fs from 'node:fs';
import path from 'node:path';

/**
 * APPDIR SURGERY — what the AppImage must leave to the distribution.
 *
 * The AppImage links against the distribution's WebKit, and WebKit pulls a
 * whole multimedia stack with it. linuxdeploy resolves those dependencies and
 * copies them in, which is how an AppImage built on Ubuntu 22.04 ends up
 * carrying GStreamer 1.20 and WebKit 2.46 next to a system that has far newer
 * ones.
 *
 * Both halves are harmful:
 *
 *   • the bundled GStreamer silently wins (`LD_LIBRARY_PATH` puts the AppDir
 *     first), so the system WebKit binds against an older libgstreamer than the
 *     one it was compiled for. On a distribution whose WebKit expects
 *     `gst_debug_log_id` (GStreamer 1.24 and later) the app dies at startup
 *     with "symbol lookup error";
 *   • the bundled WebKit carried the Bluetooth silence: its PulseAudio client
 *     is 15.99, from the same old base, and it wrote samples that never reached
 *     an A2DP sink, while the distribution's WebKit played fine.
 *
 * So the AppImage ships the application and nothing else: a few dozen megabytes
 * instead of a second, older copy of the system.
 */

/**
 * Libraries and helpers that must come from the system.
 *
 * GStreamer is matched by its family name (`libgst*.so`) plus `liborc`, the
 * runtime its plugins are built on; `libgstpython` and the GI bindings around
 * it are part of the same stack.
 */
const PRUNED = [
  /^libwebkit2gtk-4\.1\.so/,
  /^libjavascriptcoregtk-4\.1\.so/,
  /^libWPEWebKit.*\.so/,
  /^libwebkit2gtkinjectedbundle\.so/,
  /^WebKit(Web|Network|GPU)Process$/,
  /^libgstreamer-1\.0\.so/,
  /^libgst[a-z0-9]+-1\.0\.so/,
  /^libgstpython.*\.so/,
  /^liborc-0\.4\.so/
];

/** Directories pruned as a whole: WebKit's processes and GStreamer's plugins. */
const PRUNED_DIRS = [/^webkit2gtk-4\.1$/, /^wpe-webkit.*$/, /^gstreamer-1\.0$/];

/**
 * Removes those entries from `dir` (an AppDir's `usr`). Returns the number of
 * entries dropped. Symlinks are matched by name too: linuxdeploy makes heavy
 * use of them.
 */
export function pruneSystemStack(dir) {
  if (!fs.existsSync(dir)) {
    return 0;
  }
  let removed = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (PRUNED_DIRS.some((pattern) => pattern.test(entry.name))) {
        fs.rmSync(full, { recursive: true, force: true });
        removed += 1;
        continue;
      }
      removed += pruneSystemStack(full);
      continue;
    }
    if (PRUNED.some((pattern) => pattern.test(entry.name))) {
      fs.rmSync(full, { force: true });
      removed += 1;
    }
  }
  return removed;
}

/**
 * Removes every shared library from `dir` and its subdirectories.
 *
 * Pruning WebKit and GStreamer by name is not enough: each of them drags its
 * own base libraries (GLib, GTK, cairo, pango…), and the bundled copies shadow
 * the newer system ones the distribution's WebKit is compiled against. The
 * symptom simply moves — after the GStreamer clash came
 * "libgstreamer-1.0.so.0: undefined symbol: g_once_init_leave_pointer", the
 * bundled GLib 2.72 being too old for the system GStreamer 1.26.
 *
 * The .deb already declares what the system must provide (webkit2gtk-4.1 and
 * GTK 3), so the AppImage can hold the application alone: that is also what
 * makes it a few dozen megabytes instead of a second, outdated copy of the
 * whole desktop stack.
 */
export function pruneLibraries(dir) {
  if (!fs.existsSync(dir)) {
    return 0;
  }
  let removed = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += pruneLibraries(full);
      continue;
    }
    if (/\.so(\.[0-9]+)*$/.test(entry.name)) {
      fs.rmSync(full, { force: true });
      removed += 1;
    }
  }
  return removed;
}

/** Every leftover of those stacks under `dir` (empty = success). */
export function systemStackLeftovers(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (PRUNED.some((pattern) => pattern.test(entry.name))) {
        found.push(path.relative(dir, full));
      }
      if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  if (fs.existsSync(dir)) {
    walk(dir);
  }
  return found;
}

