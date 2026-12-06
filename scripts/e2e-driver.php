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
      $image = (string) ($args['image'] ?? '');
      if ($image === '') return ['ok' => false, 'error' => 'pull needs args.image'];
      $events = [];
      $success = $client->pullImage($image, function ($event) use (&$events) {
        $events[] = $event;
      });
      return ['ok' => true, 'result' => ['success' => (bool) $success, 'events' => $events]];
    default:
      return ['ok' => false, 'error' => 'Unknown action'];
  }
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
