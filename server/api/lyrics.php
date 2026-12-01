<?php
/**
 * VOKALI — POST /api/lyrics.php
 *
 * Corps : { "title": "<titre de la vidéo YouTube>", "duration": <secondes> }
 *
 * Interroge LRCLIB (https://lrclib.net — API publique, sans clé) et renvoie :
 *
 *     200 { "found": true, "synced": "<LRC>", "plain": "<texte>",
 *          "track": "Faded", "artist": "Alan Walker" }
 *     200 { "found": false, "reason": "no synced lyrics on LRCLIB" }
 *     400/502 { "error": "…" }   (entrée invalide / LRCLIB injoignable)
 *
 * Stratégie de matching :
 *   1. Le titre de la vidéo est nettoyé (« Alan Walker - Faded (Official
 *      Video) » → artiste « Alan Walker », morceau « Faded »).
 *   2. `get` (match exact, durée en appui) ; sinon `search` et on prend le
 *      candidat le plus proche en durée, pour autant qu'il ait des paroles
 *      synchronisées (le karaoké en a besoin).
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
$title = is_array($parsed) && isset($parsed['title']) && is_string($parsed['title']) ? trim($parsed['title']) : '';
$duration = is_array($parsed) && isset($parsed['duration']) && is_numeric($parsed['duration'])
    ? (int) round((float) $parsed['duration'])
    : 0;

if ($title === '') {
    vk_send_error(400, 'Missing title');
    exit;
}

[$artist, $track] = vk_split_title($title);
if ($track === '') {
    vk_send_json(200, ['found' => false, 'reason' => 'could not read a track name from the video title']);
    exit;
}



/** Extrait une entrée LRCLIB valide (non instrumentale, avec paroles sync). */
$extract = static function (array $entry) use ($track, $artist): ?array {
    if (($entry['instrumental'] ?? false) === true) {
        return null;
    }
    $rawSynced = $entry['syncedLyrics'] ?? null;
    if (!is_string($rawSynced) || trim($rawSynced) === '') {
        return null;
    }
    return [
        'synced' => $rawSynced,
        'plain' => is_string($entry['plainLyrics'] ?? null) ? $entry['plainLyrics'] : null,
        'track' => is_string($entry['trackName'] ?? null) ? $entry['trackName'] : $track,
        'artist' => is_string($entry['artistName'] ?? null) ? $entry['artistName'] : $artist,
    ];
};

// 1. Match exact (la durée aide LRCLIB à départager les versions).
$res = vk_lrclib_query('/get', ['artist_name' => $artist, 'track_name' => $track, 'duration' => $duration]);
if ($res['code'] === 0) {
    vk_send_error(502, 'LRCLIB is unreachable from this server');
    exit;
}
if ($res['code'] === 200) {
    $entry = json_decode($res['body'], true);
    $hit = is_array($entry) ? $extract($entry) : null;
    if ($hit !== null) {
        vk_send_json(200, ['found' => true] + $hit);
        exit;
    }
}

// 2. Recherche floue : candidats avec paroles synchronisées, plus proche durée.
$res = vk_lrclib_query('/search', ['track_name' => $track, 'artist_name' => $artist]);
if ($res['code'] === 0) {
    vk_send_error(502, 'LRCLIB is unreachable from this server');
    exit;
}
$candidates = $res['code'] === 200 ? json_decode($res['body'], true) : null;
$best = null;
$bestDist = PHP_INT_MAX;
if (is_array($candidates)) {
    foreach ($candidates as $entry) {
        if (!is_array($entry)) {
            continue;
        }
        $hit = $extract($entry);
        if ($hit === null) {
            continue;
        }
        $entryDuration = (int) round((float) ($entry['duration'] ?? 0));
        $dist = abs($entryDuration - $duration);
        if ($dist < $bestDist) {
            $bestDist = $dist;
            $best = $hit;
        }
    }
}
if ($best !== null) {
    vk_send_json(200, ['found' => true] + $best);
    exit;
}

// Second essai sans artiste (titres YouTube parfois trompeurs).
if ($artist !== '') {
    $res = vk_lrclib_query('/search', ['track_name' => $track]);
    if ($res['code'] === 200) {
        $candidates = json_decode($res['body'], true);
        if (is_array($candidates)) {
            foreach ($candidates as $entry) {
                if (!is_array($entry)) {
                    continue;
                }
                $hit = $extract($entry);
                if ($hit === null) {
                    continue;
                }
                $entryDuration = (int) round((float) ($entry['duration'] ?? 0));
                $dist = abs($entryDuration - $duration);
                if ($dist < $bestDist) {
                    $bestDist = $dist;
                    $best = $hit;
                }
            }
        }
    }
    if ($best !== null) {
        vk_send_json(200, ['found' => true] + $best);
        exit;
    }
}

vk_send_json(200, ['found' => false, 'reason' => 'no synced lyrics found on LRCLIB for this track']);
