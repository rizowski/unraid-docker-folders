<?php
/**
 * End-to-end test driver. Reads one JSON request on stdin, calls the real
 * plugin code, writes one JSON result on stdout.
 *
 *   {"action": "list" | "recreate" | "pull", "args": {...}}
 *
 *   list      args: {all?: bool}                 -> DockerClient::listContainers()
 *   recreate  args: {id: string, name?: string}  -> recreateOneContainer()
 *   pull      args: {image: string}              -> DockerClient::pullImage()
 *             args: {images: string[], staggerMs?: int}   a batch, one process per
 *                  image (as separate pull.php requests are), started staggerMs apart
 *             result: {success, error, pulls: [{image, success, error, notices: string[]}]}.
 *             notices are the rate limit wait notices the caller was given.
 *
 * Test use only. It lives outside the packaged plugin tree, so build.sh never
 * ships it and no web request can reach it, and it refuses to run unless
 * DFM_E2E=1 and the SAPI is the command line. The daemon comes from
 * DOCKER_SOCKET or DFM_DOCKER_SOCKET, paths from DFM_ROOT (see include/env.php).
 */

const DFM_E2E_PLUGIN = __DIR__ . '/../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern';

/** Why the driver may not run here, or null when it may. */
function dfmE2eRefusal()
{
  if (PHP_SAPI !== 'cli') return 'The e2e driver runs from the command line only';
  if (getenv('DFM_E2E') !== '1') return 'Refusing to run: set DFM_E2E=1 to use the e2e driver';
  return null;
}

/**
 * Run one request. $client is a DockerClient (or a test double with the same
 * methods); null builds the real one from DOCKER_SOCKET.
 *
 * @return array JSON-ready result: {ok: true, result: ...} or {ok: false, error: string}
 */
function dfmE2eHandle(array $request, $client = null)
{
  $action = $request['action'] ?? '';
  $args = is_array($request['args'] ?? null) ? $request['args'] : [];
  $client = $client ?? new DockerClient();

  switch ($action) {
    case 'list':
      return ['ok' => true, 'result' => $client->listContainers(($args['all'] ?? true) !== false)];
    case 'recreate':
      $id = (string) ($args['id'] ?? '');
      if ($id === '') return ['ok' => false, 'error' => 'recreate needs args.id'];
      return ['ok' => true, 'result' => recreateOneContainer($client, (string) ($args['name'] ?? $id), $id)];
    case 'pull':
      if (is_array($args['images'] ?? null)) return ['ok' => true, 'result' => dfmE2eBatch($args['images'], (int) ($args['staggerMs'] ?? 0))];
      $image = (string) ($args['image'] ?? '');
      if ($image === '') return ['ok' => false, 'error' => 'pull needs args.image'];
      return ['ok' => true, 'result' => dfmE2ePull($client, $image)];
    default:
      return ['ok' => false, 'error' => 'Unknown action'];
  }
}

/** The failure text as pull.php sends it in its terminal `error` event. */
function dfmE2ePullError($client, ?string $chunkError): string
{
  $reason = $client->getLastError();
  return 'Pull failed' . ($reason !== '' ? ": {$reason}" : ($chunkError !== null ? ": {$chunkError}" : ''));
}

/** One pull, with the wait notices and the last error line the callback saw. */
function dfmE2ePull($client, string $image): array
{
  $notices = [];
  $error = null;
  $success = (bool) $client->pullImage($image, function ($event) use (&$notices, &$error) {
    if (!empty($event['notice'])) $notices[] = (string) $event['status'];
    if (isset($event['error'])) $error = (string) $event['error'];
  });
  $pull = ['image' => $image, 'success' => $success, 'error' => $success ? null : dfmE2ePullError($client, $error), 'notices' => $notices];
  return ['success' => $success, 'error' => $pull['error'], 'pulls' => [$pull]];
}

/**
 * Pull several images at once, each in its own process: the pulls of a batch are separate
 * requests in production, and they share the rate limit wait only through a file.
 */
function dfmE2eBatch(array $images, int $staggerMs): array
{
  $running = [];
  foreach ($images as $i => $image) {
    if ($i > 0) usleep($staggerMs * 1000);
    $proc = proc_open([PHP_BINARY, __FILE__], [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
    fwrite($pipes[0], json_encode(['action' => 'pull', 'args' => ['image' => (string) $image]]));
    fclose($pipes[0]);
    $running[] = [$proc, $pipes, (string) $image];
  }
  $pulls = [];
  foreach ($running as [$proc, $pipes, $image]) {
    $out = trim((string) stream_get_contents($pipes[1]));
    fclose($pipes[1]);
    fclose($pipes[2]);
    proc_close($proc);
    $lines = array_values(array_filter(explode("\n", $out)));
    $one = json_decode((string) end($lines), true);
    $pulls[] = $one['result']['pulls'][0] ?? ['image' => $image, 'success' => false, 'error' => $one['error'] ?? 'driver gave no JSON', 'notices' => []];
  }
  $failed = array_values(array_filter($pulls, fn($p) => !$p['success']));
  return ['success' => $failed === [], 'error' => $failed[0]['error'] ?? null, 'pulls' => $pulls];
}

function dfmE2eMain()
{
  $refusal = dfmE2eRefusal();
  if ($refusal !== null) {
    fwrite(STDERR, $refusal . "\n");
    exit(2);
  }
  $request = json_decode((string) stream_get_contents(STDIN), true);
  if (!is_array($request)) {
    fwrite(STDOUT, json_encode(['ok' => false, 'error' => 'Request is not a JSON object']) . "\n");
    exit(1);
  }
  require_once DFM_E2E_PLUGIN . '/include/config.php';
  require_once DFM_E2E_PLUGIN . '/classes/DockerClient.php';
  fwrite(STDOUT, json_encode(dfmE2eHandle($request), JSON_UNESCAPED_SLASHES) . "\n");
}

// Run only as the entry script, so a test can include the file for dfmE2eHandle().
if (PHP_SAPI === 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && realpath($_SERVER['SCRIPT_FILENAME']) === __FILE__) {
  dfmE2eMain();
}
