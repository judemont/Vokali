<?php
/**
 * VOKALI — GET /api/health.php
 * → { "ok": true, "ytdlp": "<version>" }   ("missing" si yt-dlp est absent)
 */

declare(strict_types=1);

require dirname(__DIR__) . '/lib.php';

vk_cors();

// Jamais fatal : si l'exécution de processus est bloquée par l'hébergeur,
// on le signale proprement.
$res = vk_run([vk_ytdlp(), '--version'], 10);
$version = 'missing';
if ($res['code'] === 0) {
    $firstLine = strtok($res['stdout'], "\n");
    $version = $firstLine !== false && trim($firstLine) !== '' ? trim($firstLine) : 'unknown';
} elseif (str_contains($res['stderr'], 'disables process execution')) {
    $version = 'blocked (process execution disabled on this host)';
}

vk_send_json(200, ['ok' => true, 'ytdlp' => $version]);
