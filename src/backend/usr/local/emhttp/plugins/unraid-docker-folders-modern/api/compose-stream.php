<?php
/**
 * Unraid Docker Folders - Compose Stack Streaming API (SSE)
 *
 * Streams docker compose output line-by-line via Server-Sent Events.
 *
 * Actions:
 *   up   — pull images, then bring the stack up
 *   pull — pull images only
 *
 * @package UnraidDockerModern
 */

require_once dirname(__DIR__) . '/include/config.php';
require_once dirname(__DIR__) . '/include/auth.php';
require_once dirname(__DIR__) . '/classes/ComposeManager.php';
require_once dirname(__DIR__) . '/classes/WebSocketPublisher.php';

$method = $_SERVER['REQUEST_METHOD'];

requireAuth();

// Release the PHP session lock so this long-running stream doesn't block every
// other request on the same session (including the rest of the Unraid webgui).
// Nothing below touches $_SESSION; POST CSRF is validated by local_prepend.php.
if (session_status() === PHP_SESSION_ACTIVE) {
  session_write_close();
}

if ($method !== 'POST') {
  header('Content-Type: application/json');
  errorResponse('Method not allowed', 405);
}

$action = $_GET['action'] ?? null;
$project = $_GET['project'] ?? null;

if (!in_array($action, ['up', 'pull'], true) || !$project) {
  header('Content-Type: application/json');
  errorResponse('Missing or invalid action/project', 400);
}

// The same rule as compose.php. The old pattern accepted "." and "..".
if (safeComposeProjectParam($project) === null) {
  header('Content-Type: application/json');
  errorResponse('Invalid project name', 400);
}

$composeManager = new ComposeManager();
$status = $composeManager->getStatus();
if (!$status['management_enabled']) {
  header('Content-Type: application/json');
  errorResponse('Compose management is disabled', 403);
}

$forceRecreate = requestFlag($_POST['force_recreate'] ?? false);

set_time_limit(0);
ignore_user_abort(true);

header('Content-Type: text/event-stream');
header('Cache-Control: no-cache');
header('X-Accel-Buffering: no');
header('Connection: keep-alive');

while (ob_get_level()) {
  ob_end_flush();
}

function sendSSE($event, $data)
{
  echo "event: {$event}\n";
  // Compose output can hold bytes that are not UTF-8 (a path, say). Without
  // the flag json_encode() returns false and the event arrives empty.
  echo "data: " . json_encode($data, JSON_INVALID_UTF8_SUBSTITUTE) . "\n\n";
  @flush();
}

$onPhase = function ($phase, $message) {
  sendSSE('phase', ['phase' => $phase, 'message' => $message]);
};
$onLine = function ($line, $stream) {
  sendSSE('log', ['line' => $line, 'stream' => $stream]);
};

$isPull = ($action === 'pull');

try {
  sendSSE('status', [
    'message' => $isPull ? "Pulling images for {$project}..." : "Starting {$project}...",
  ]);

  if ($isPull) {
    $result = $composeManager->stackPullStreaming($project, $onPhase, $onLine);
  } else {
    $result = $composeManager->stackUpStreaming($project, $forceRecreate, $onPhase, $onLine);
  }

  if ($result['success']) {
    try {
      WebSocketPublisher::publish('compose', $action, ['project' => $project]);
    } catch (\Throwable $e) {
      // non-critical
    }
    sendSSE('complete', [
      'message' => $isPull
        ? "Images for {$project} pulled successfully"
        : "{$project} started successfully",
      'project' => $project,
    ]);
  } else {
    // A failed preflight already wrote compose's whole text to the log. The
    // message carries its first line too, for a view with no log (batch update).
    $err = !empty($result['preflight'])
      ? 'the compose file did not pass its check: ' . trim(strtok(trim($result['output']), "\n"))
      : ($result['error'] ?? ('Exit code ' . ($result['exit_code'] ?? '?')));
    $payload = [
      'message' => $isPull
        ? "Failed to pull images for {$project}: {$err}"
        : "Failed to start {$project}: {$err}",
    ];
    if (!empty($result['explanation'])) {
      $payload['explanation'] = $result['explanation'];
    }
    sendSSE('error', $payload);
  }
} catch (\Throwable $e) {
  sendSSE('error', ['message' => $e->getMessage()]);
}

sendSSE('done', ['finished' => true]);
