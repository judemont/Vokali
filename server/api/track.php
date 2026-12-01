<?php
/**
 * VOKALI — POST /api/track.php
 *
 * Corps : { "url": "https://youtube.com/watch?v=…" }
 *
 * PAS DE CACHE : télécharge l'audio et le renvoie DIRECTEMENT dans le corps de
 * la réponse (Content-Type: audio/mpeg), avec les métadonnées en en-têtes :
 *
 *     X-Vokali-Id        id vidéo (11 caractères)
 *     X-Vokali-Title     titre (rawurlencode — décoder avec decodeURIComponent)
 *     X-Vokali-Duration  durée en secondes
 *
 * Le spool temporaire est supprimé après l'envoi. En cas d'échec (avant tout
 * envoi d'en-tête audio), répond en JSON : { "error": "…" } avec 400/502.
 */

declare(strict_types=1);

require dirname(__DIR__) . '/lib.php';

vk_cors();

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'POST') {
    vk_send_error(405, 'POST only');
    exit;
}

$body = file_get_contents('php://input', false, null, 0, 8192);
$parsed = json_decode($body ?: '', true);
$id = is_array($parsed) && isset($parsed['url']) && is_string($parsed['url'])
    ? vk_parse_video_id($parsed['url'])
    : null;

if ($id === null) {
    vk_send_error(400, 'Not a valid YouTube link');
    exit;
}

$tmp = null;
try {
    $track = vk_download_track($id);
    $tmp = $track['path'];

    // Tout est téléchargé : on peut enfin envoyer les en-têtes audio.
    header('Content-Type: audio/mpeg');
    header('Content-Length: ' . (string) filesize($tmp));
    header('Cache-Control: no-store');
    header('X-Vokali-Id: ' . $id);
    header('X-Vokali-Title: ' . rawurlencode($track['title']));
    header('X-Vokali-Duration: ' . (string) $track['duration']);
    readfile($tmp);
} catch (Throwable $e) {
    vk_send_error(502, vk_prettify_error($e->getMessage()));
} finally {
    if ($tmp !== null && is_file($tmp)) {
        @unlink($tmp);
    }
}
