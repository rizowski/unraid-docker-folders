<?php
/**
 * Unraid Docker Folders - Containers API
 *
 * Endpoints for managing Docker containers
 *
 * @package UnraidDockerModern
 */

require_once dirname(__DIR__) . '/include/config.php';
require_once dirname(__DIR__) . '/include/auth.php';
require_once dirname(__DIR__) . '/classes/DockerClient.php';
require_once dirname(__DIR__) . '/classes/FolderManager.php';
require_once dirname(__DIR__) . '/classes/AdoptBuilder.php';
require_once dirname(__DIR__) . '/classes/SecurityAdvisor.php';
require_once dirname(__DIR__) . '/classes/ContainerWatch.php';
require_once dirname(__DIR__) . '/classes/WebSocketPublisher.php';

// Set JSON content type
header('Content-Type: application/json');

requireAuth();

$method = $_SERVER['REQUEST_METHOD'];
$dockerClient = new DockerClient();

try {
  switch ($method) {
    case 'GET':
      handleGet($dockerClient);
      break;

    case 'POST':
      handlePost($dockerClient);
      break;

    case 'OPTIONS':
      // Handle CORS preflight
      http_response_code(200);
      exit();

    default:
      errorResponse('Method not allowed', 405);
  }
} catch (InvalidArgumentException $e) {
  errorResponse($e->getMessage(), 400);
} catch (Exception $e) {
  error_log('Containers API error: ' . $e->getMessage());
  errorResponse($e->getMessage(), 500);
}

/**
 * A failed container action's message, with Docker's reason in it, for
 * example "Could not start container: failed to set up container networking:
 * endpoint with name X already exists in network bridge". The card shows it,
 * and the GraphQL backend words its failures the same way.
 */
function actionFailureMessage($verb, DockerClient $dockerClient)
{
  $reason = $dockerClient->getLastErrorReason();
  return $reason !== '' ? "Could not {$verb} container: {$reason}" : "Could not {$verb} container";
}

/**
 * Handle GET requests
 */
function handleGet($dockerClient)
{
  $action = $_GET['action'] ?? null;
  $id = $_GET['id'] ?? null;

  if ($action === 'logs') {
    if (!$id) {
      errorResponse('Container ID is required', 400);
    }
    $tail = isset($_GET['tail']) ? max(1, min(500, (int)$_GET['tail'])) : 50;
    $logs = $dockerClient->getContainerLogs($id, $tail);

    // Docker refused to serve the logs. Say why, instead of showing an empty
    // pane that looks identical to a container that simply hasn't logged
    // anything. Deliberately HTTP 200, not errorResponse(): the log pane polls
    // on a timer, so a container with an unreadable logging driver would
    // otherwise emit a failed request every tick. The body still uses
    // errorResponse()'s envelope (`error` boolean + `message` text) so `error`
    // never means two different things across the API.
    if ($logs === false) {
      jsonResponse([
        'logs' => '',
        'error' => true,
        'message' => $dockerClient->getLastError() ?: 'Failed to read container logs',
      ]);
      return;
    }

    jsonResponse(['logs' => $logs]);
    return;
  }

  // Field set for handing a CLI-created container to Unraid's own
  // /Docker/UpdateContainer endpoint, which writes the dockerMan template and
  // recreates the container with the net.unraid.docker.* labels. Read-only here:
  // nothing is written until the browser posts these fields to Unraid.
  if ($action === 'adopt-fields') {
    if (!$id) {
      errorResponse('Container ID is required', 400);
    }

    $inspect = $dockerClient->inspectContainerRaw($id);
    if (!$inspect) {
      errorResponse('Container not found', 404);
    }

    // The image is what makes the environment diff possible. Losing it is not
    // fatal, but every baked-in image variable then looks user-set, so the
    // caller is told rather than quietly handed a noisy result.
    $image = [];
    $imageId = $inspect['Image'] ?? '';
    if ($imageId) {
      $image = $dockerClient->getImageInfo($imageId) ?: [];
    }

    // The driver decides whether Unraid publishes ports or turns them into
    // TCP_PORT_n variables, so the preview cannot describe ports without it.
    $driver = $dockerClient->getNetworkDriver((string)($inspect['HostConfig']['NetworkMode'] ?? ''));

    // After an update-triggered recreate, Config.Image can be a sha256 digest.
    // The Unraid template needs the tag a user would recognize, the same one
    // the container list shows.
    if (!empty($inspect['Config']['Image'])) {
      $inspect['Config']['Image'] = $dockerClient->resolveImageTag(
        $inspect['Config']['Image'],
        ltrim((string)($inspect['Name'] ?? ''), '/')
      );
    }

    $result = AdoptBuilder::build($inspect, $image, $driver);
    $result['managed'] = $inspect['Config']['Labels']['net.unraid.docker.managed'] ?? null;

    jsonResponse($result);
    return;
  }

  if ($id) {
    // Get specific container
    $container = $dockerClient->inspectContainer($id);

    if ($container === null) {
      errorResponse('Container not found', 404);
    }

    jsonResponse([
      'container' => $container,
    ]);
  } else {
    // List all containers
    $containers = $dockerClient->listContainers(true, true);

    // listContainers() answers [] both for a server with no containers and for
    // a request that failed. Only the failure sets lastError. Report it,
    // instead of serving an empty list that looks like every container is
    // gone, and stop before the reconcile and compose sync run on no data.
    if (empty($containers) && $dockerClient->getLastError() !== '') {
      errorResponse('Cannot reach Docker: ' . $dockerClient->getLastError(), 503);
    }

    // What the once-a-minute container watch found: a process that exited
    // while Docker still lists it running, and ports gone dark.
    $containers = ContainerWatch::annotate($containers, ContainerWatch::loadSweep(ContainerWatch::STATE_PATH, time()), time());

    // Reconcile container IDs (handles container recreate/update)
    $folderManager = new FolderManager();
    $folderManager->reconcileContainerIds($containers);

    // Auto-group Docker Compose stacks into folders, then give every
    // container left unfoldered a fixed position.
    $changed = $folderManager->syncComposeStacks($containers);
    $changed = $folderManager->primeUnfolderedOrder($containers) || $changed;
    if ($changed) {
      WebSocketPublisher::publish('folder', 'updated');
    }

    // Security findings are derived in the frontend from fields already on each
    // container; only the dismissals live server-side. They ride along here so
    // the advisor needs no second request, and so a dismissal made in another
    // browser converges on the next poll.
    $advisor = new SecurityAdvisor();

    jsonResponse([
      'containers' => $containers,
      'count' => count($containers),
      'cached' => false,
      'dismissals' => $advisor->listDismissals(),
    ]);
  }
}

/**
 * Handle POST requests (start, stop, restart, remove)
 */
function handlePost($dockerClient)
{
  $action = $_GET['action'] ?? null;
  $id = $_GET['id'] ?? null;

  if (!$action) {
    errorResponse('Action is required', 400);
  }

  // Autostart toggle (uses container name, not ID)
  if ($action === 'autostart') {
    $name = $_GET['name'] ?? null;
    if (!$name) {
      errorResponse('Container name is required', 400);
    }
    // $name is interpolated into a template path below and written into the
    // autostart flat file. Constrain it to the Docker container-name character
    // set, which also blocks path separators and newline injection.
    if (!preg_match('/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/', $name)) {
      errorResponse('Invalid container name', 400);
    }
    $data = getRequestData();
    $enabled = requestFlag($data['enabled'] ?? false);
    $delay = isset($data['delay']) ? max(0, (int)$data['delay']) : null;

    // Update Unraid's autostart flat file (authoritative source)
    $autostartFile = '/var/lib/docker/unraid-autostart';
    $autostartNames = [];
    if (file_exists($autostartFile)) {
      $lines = @file($autostartFile, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
      if ($lines) $autostartNames = array_map('trim', $lines);
    }

    if ($enabled && !in_array($name, $autostartNames)) {
      $autostartNames[] = $name;
    } elseif (!$enabled) {
      $autostartNames = array_filter($autostartNames, function($n) use ($name) { return $n !== $name; });
    }

    if (@file_put_contents($autostartFile, implode(PHP_EOL, $autostartNames) . PHP_EOL) === false) {
      errorResponse('Failed to update autostart file', 500);
    }

    // Update AutostartDelay in XML template if delay provided
    if ($delay !== null) {
      $templateDir = '/boot/config/plugins/dockerMan/templates-user';
      // basename() matches DockerClient::getImageFromTemplate, which builds the
      // same path against the same directory.
      $xmlPath = $templateDir . '/my-' . basename($name) . '.xml';
      if (!file_exists($xmlPath)) {
        // Scan for matching <Name> element
        $files = @glob($templateDir . '/my-*.xml');
        if ($files) {
          foreach ($files as $f) {
            if (substr($f, -4) === '.bak') continue;
            $content = @file_get_contents($f);
            if ($content && preg_match('/<Name>([^<]+)<\/Name>/', $content, $nm) && trim($nm[1]) === $name) {
              $xmlPath = $f;
              break;
            }
          }
        }
      }

      if (file_exists($xmlPath)) {
        $doc = new DOMDocument();
        $doc->preserveWhiteSpace = true;
        $doc->formatOutput = false;
        if (@$doc->loadXML(@file_get_contents($xmlPath))) {
          $delayNodes = $doc->getElementsByTagName('AutostartDelay');
          if ($delayNodes->length > 0) {
            $delayNodes->item(0)->nodeValue = (string)$delay;
          } else {
            $doc->documentElement->appendChild($doc->createElement('AutostartDelay', (string)$delay));
          }
          @$doc->save($xmlPath);
        }
      }
    }

    jsonResponse(['success' => true, 'autostart' => $enabled, 'autostartDelay' => $delay]);
  }

  // Security finding dismissals (keyed by container name, not ID: the ID
  // changes every time a template edit or an image update recreates the
  // container, and a dismissal has to outlive that).
  if ($action === 'dismiss-finding' || $action === 'restore-finding') {
    $data = getRequestData();
    $name = $data['container_name'] ?? '';
    $type = $data['finding_type'] ?? '';

    // Both throw InvalidArgumentException on an empty name or an unknown type,
    // which the dispatch turns into a 400.
    $advisor = new SecurityAdvisor();
    if ($action === 'dismiss-finding') {
      $advisor->dismiss($name, $type);
    } else {
      $advisor->restore($name, $type);
    }

    jsonResponse(['success' => true, 'container_name' => $name, 'finding_type' => $type]);
  }

  if (!$id) {
    errorResponse('Container ID is required', 400);
  }

  $success = false;
  $message = '';

  switch ($action) {
    case 'start':
      // DockerClient::startContainer resumes a paused container itself.
      $success = $dockerClient->startContainer($id);
      $message = $success ? 'Container started successfully' : actionFailureMessage('start', $dockerClient);
      break;

    case 'resume':
      $success = $dockerClient->unpauseContainer($id);
      $message = $success ? 'Container resumed successfully' : actionFailureMessage('resume', $dockerClient);
      break;

    case 'stop':
      $success = $dockerClient->stopContainer($id);
      $message = $success ? 'Container stopped successfully' : actionFailureMessage('stop', $dockerClient);
      break;

    case 'restart':
      $success = $dockerClient->restartContainer($id);
      $message = $success ? 'Container restarted successfully' : actionFailureMessage('restart', $dockerClient);
      break;

    case 'remove':
      $force = isset($_GET['force']) && $_GET['force'] === '1';
      // Get container info before removing (need name and image for cleanup)
      $containerInfo = $dockerClient->inspectContainerRaw($id);
      $containerName = $containerInfo ? ltrim($containerInfo['Name'] ?? '', '/') : null;
      $containerImage = $containerInfo['Image'] ?? null;

      $success = $dockerClient->removeContainer($id, $force);
      $message = $success ? 'Container removed successfully' : actionFailureMessage('remove', $dockerClient);

      if ($success && $containerName) {
        // Clean up folder associations
        require_once dirname(__DIR__) . '/classes/FolderManager.php';
        $folderManager = new FolderManager();
        $folderManager->removeContainerByName($containerName);
        WebSocketPublisher::publish('folder', 'updated');

        // Its schedules can only fail now. Disable them, so they come back if
        // the container is added again, or delete them when asked (#62).
        $data = getRequestData();
        require_once dirname(__DIR__) . '/classes/ScheduleManager.php';
        (new ScheduleManager())->handleRemovedContainer($containerName, requestFlag($data['delete_schedules'] ?? false));

        // Optionally remove the image
        if (requestFlag($data['remove_image'] ?? false) && $containerImage) {
          $dockerClient->removeImage($containerImage, true);
        }
      }
      break;

    default:
      errorResponse('Invalid action', 400);
  }

  if (!$success) {
    errorResponse($message, 500);
  }

  // Get updated container info (may be null for 'remove')
  $container = $action !== 'remove' ? $dockerClient->inspectContainer($id) : null;

  WebSocketPublisher::publish('container', $action, [
    'id' => $id,
    'container' => $container,
  ]);

  jsonResponse([
    'success' => true,
    'message' => $message,
    'container' => $container,
  ]);
}
