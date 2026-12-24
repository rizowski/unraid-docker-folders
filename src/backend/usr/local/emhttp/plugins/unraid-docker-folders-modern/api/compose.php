<?php
/**
 * Unraid Docker Folders - Compose API
 *
 * Endpoints for managing Docker Compose stacks
 *
 * @package UnraidDockerModern
 */

require_once dirname(__DIR__) . '/include/config.php';
require_once dirname(__DIR__) . '/include/auth.php';
require_once dirname(__DIR__) . '/classes/ComposeManager.php';
require_once dirname(__DIR__) . '/classes/DockerClient.php';
require_once dirname(__DIR__) . '/classes/WebSocketPublisher.php';

header('Content-Type: application/json');

requireAuth();

$method = $_SERVER['REQUEST_METHOD'];

// One rule for the project name, shared with compose-stream.php. Before, this
// endpoint checked nothing and compose-stream.php accepted "..". The name is
// looked up in compose_stacks and passed to "docker compose -p", so it must be
// one path segment. Dots stay legal, because a stack imported from
// compose.manager keeps its directory name.
$projectParam = $_GET['project'] ?? null;
if ($projectParam !== null && $projectParam !== '' && safeComposeProjectParam($projectParam) === null) {
  errorResponse('Invalid project name', 400);
}

$composeManager = new ComposeManager();

try {
  switch ($method) {
    case 'GET':
      handleGet($composeManager);
      break;

    case 'POST':
      handlePost($composeManager);
      break;

    case 'OPTIONS':
      http_response_code(200);
      exit();

    default:
      errorResponse('Method not allowed', 405);
  }
} catch (Exception $e) {
  error_log('Compose API error: ' . $e->getMessage());
  errorResponse($e->getMessage(), 500);
}

/**
 * Handle GET requests
 */
function handleGet($composeManager)
{
  $action = $_GET['action'] ?? null;
  $project = $_GET['project'] ?? null;

  // Status check (binary available, conflict, etc.)
  if ($action === 'status') {
    jsonResponse($composeManager->getStatus());
  }

  // List all compose stacks
  if ($action === 'list') {
    $stacks = $composeManager->getAllStacks();
    jsonResponse([
      'stacks' => $stacks,
      'count' => count($stacks),
    ]);
  }

  // Get compose file content
  if ($action === 'file' && $project) {
    $result = $composeManager->getComposeFileContent($project);
    if (!$result['success']) {
      errorResponse($result['error'], 404);
    }
    jsonResponse($result);
  }

  // Get env file content
  if ($action === 'env' && $project) {
    $result = $composeManager->getEnvFileContent($project);
    if (!$result['success']) {
      errorResponse($result['error'], 404);
    }
    jsonResponse($result);
  }

  // Get version history for a file
  if ($action === 'versions' && $project) {
    $fileType = $_GET['file_type'] ?? 'compose';
    $result = $composeManager->getFileVersions($project, $fileType);
    if (!$result['success']) {
      errorResponse($result['error'], 400);
    }
    jsonResponse($result);
  }

  // Get specific version content
  if ($action === 'version' && $project) {
    $versionId = (int) ($_GET['version_id'] ?? 0);
    if (!$versionId) {
      errorResponse('version_id is required', 400);
    }
    $result = $composeManager->getFileVersionContent($project, $versionId);
    if (!$result['success']) {
      errorResponse($result['error'], 404);
    }
    jsonResponse($result);
  }

  // Get stack logs
  if ($action === 'logs' && $project) {
    $tail = (int) ($_GET['tail'] ?? 100);
    $result = $composeManager->stackLogs($project, $tail);
    jsonResponse($result);
  }

  // Get single stack
  if ($project) {
    $stack = $composeManager->getStack($project);
    if (!$stack) {
      errorResponse('Stack not found', 404);
    }
    jsonResponse(['stack' => $stack]);
  }

  errorResponse('Missing action or project parameter', 400);
}

/**
 * Handle POST requests
 */
function handlePost($composeManager)
{
  $action = $_GET['action'] ?? null;
  $project = $_GET['project'] ?? null;

  // Install docker compose binary
  if ($action === 'install_binary') {
    $result = $composeManager->installComposeBinary(true);
    if (!$result['success']) {
      errorResponse($result['error'], 500);
    }
    // The install worked, so an unreadable setting must not turn it into an
    // error. installComposeBinary() already put the warning in the result.
    try {
      $autoInstall = $composeManager->isAutoInstallEnabled();
    } catch (\Throwable $e) {
      $autoInstall = false;
    }
    $body = [
      'success' => true,
      'status' => $composeManager->getStatus(),
      // Whether Compose is reinstalled after a reboot. The banner says so only
      // when this is true.
      'auto_install' => $autoInstall,
    ];
    if (!empty($result['warning'])) {
      $body['warning'] = $result['warning'];
    }
    jsonResponse($body);
  }

  // Export compose configs to directory
  if ($action === 'export_configs') {
    $db = Database::getInstance();
    $exportDirSetting = $db->fetchOne("SELECT value FROM settings WHERE key = 'compose_export_dir'");
    $exportDir = ($exportDirSetting && !empty($exportDirSetting['value']))
      ? $exportDirSetting['value']
      : COMPOSE_STACKS_DIR;

    $result = $composeManager->exportConfigs($exportDir);
    if (!$result['success']) {
      errorResponse($result['error'], 500);
    }
    jsonResponse($result);
  }

  // Create new stack
  if ($action === 'create') {
    $data = getRequestData();
    $projectName = $data['project_name'] ?? null;
    if (!$projectName) {
      errorResponse('Project name is required', 400);
    }
    $composeContent = $data['compose_content'] ?? '';
    $envContent = $data['env_content'] ?? '';

    $result = $composeManager->createStack($projectName, $composeContent, $envContent);
    if (!$result['success']) {
      errorResponse($result['error'], 400);
    }

    WebSocketPublisher::publish('compose', 'create', ['project' => $projectName]);
    WebSocketPublisher::publish('folder', 'updated');
    jsonResponse($result);
  }

  // Import from compose_plugin
  if ($action === 'import') {
    // The import names each stack after its running containers when it has
    // any. A failed Docker request would look like "none running" and the
    // stack would be named by rule instead, so refuse and ask for a retry.
    $dockerClient = new DockerClient();
    $containers = $dockerClient->listContainers(true);
    if (ComposeManager::containerListFailed($containers, $dockerClient->getLastError())) {
      errorResponse('Cannot reach Docker, so nothing was imported. Try again. (' . $dockerClient->getLastError() . ')', 503);
    }

    $result = $composeManager->importFromComposePlugin($containers);

    if ($result['stacks_imported'] > 0) {
      WebSocketPublisher::publish('compose', 'import', $result);
      WebSocketPublisher::publish('folder', 'updated');
    }

    jsonResponse($result);
  }

  // All remaining actions require a project name
  if (!$project) {
    errorResponse('Project name is required', 400);
  }

  // Remove a stack from the plugin (row, schedules, stack folder; files only
  // when asked, and only the plugin's own copy). Not gated on
  // management_enabled by itself: it deletes the plugin's own records, and a
  // server that still has Compose Manager installed is exactly where a
  // duplicate stack needs to go. Only stop_containers, which takes the
  // containers and images down first, is gated. A POST, so Unraid's
  // local_prepend.php checks the CSRF token (see auth.php).
  if ($action === 'remove') {
    $data = getRequestData();
    $deleteFiles = requestFlag($data['delete_files'] ?? false);

    $dockerClient = new DockerClient();
    $containers = $dockerClient->listContainers(true);
    // listContainers() answers [] for "no containers" and for a failed
    // request alike. Removing on a failure would pass the containers check
    // and the next good poll would add the row back, so refuse (as
    // containers.php does) and ask for a retry.
    if (ComposeManager::containerListFailed($containers, $dockerClient->getLastError())) {
      errorResponse('Cannot reach Docker, so the stack was not removed. Try again. (' . $dockerClient->getLastError() . ')', 503);
    }
    // Optionally take the stack's containers and images down first. This
    // touches containers, so it is gated like Stack Down. With the option off,
    // removeStack() keeps refusing while containers exist.
    $stopContainers = requestFlag($data['stop_containers'] ?? false);
    $teardown = null;
    if ($stopContainers) {
      $hasContainers = false;
      foreach ($containers as $container) {
        if (($container['labels']['com.docker.compose.project'] ?? null) === $project) {
          $hasContainers = true;
          break;
        }
      }
      // Without containers there can still be images and networks, left by a
      // try that failed after it removed the containers. That cleanup needs
      // management too, but its lack does not block dropping the record.
      $managed = $composeManager->getStatus()['management_enabled'];
      if ($hasContainers && !$managed) {
        errorResponse('Compose management is disabled', 403);
      }
      if ($managed) {
        $teardown = $composeManager->teardownStack($project, requestFlag($data['force'] ?? false));
        if ($teardown['code'] === 'not_found') {
          errorResponse($teardown['error'], 404);
        }
        // The same cleanup a container Remove does: drop the removed
        // containers from any folder, and switch their schedules off. A
        // failed teardown may still have removed some, so this runs first.
        if ($teardown['containers_removed']) {
          require_once dirname(__DIR__) . '/classes/FolderManager.php';
          require_once dirname(__DIR__) . '/classes/ScheduleManager.php';
          $folderManager = new FolderManager();
          $scheduleManager = new ScheduleManager();
          foreach ($teardown['containers_removed'] as $name) {
            $folderManager->removeContainerByName($name);
            $scheduleManager->handleRemovedContainer($name, false);
          }
          WebSocketPublisher::publish('folder', 'updated');
        }
        if (!$teardown['success']) {
          // The plugin's record stays, so the user can retry or force.
          WebSocketPublisher::publish('compose', 'down', ['project' => $project]);
          jsonResponse([
            'error' => true,
            'message' => $teardown['error'] ?? 'The stack could not be taken down.',
            'teardown' => $teardown,
          ], 409);
        }
        $containers = $dockerClient->listContainers(true);
        if (ComposeManager::containerListFailed($containers, $dockerClient->getLastError())) {
          errorResponse('The stack was taken down, but Docker stopped answering, so it was not removed. Try again. (' . $dockerClient->getLastError() . ')', 503);
        }
      }
    }
    $result = $composeManager->removeStack($project, $deleteFiles, $containers);

    if (!$result['success']) {
      $statuses = ['not_found' => 404, 'in_use' => 409];
      errorResponse($result['error'], $statuses[$result['code']] ?? 500);
    }

    $result['teardown'] = $teardown;
    WebSocketPublisher::publish('compose', 'remove', ['project' => $project]);
    WebSocketPublisher::publish('folder', 'updated');
    if ($result['schedules_removed'] > 0) {
      WebSocketPublisher::publish('schedules', 'updated');
    }
    jsonResponse($result);
  }

  // Check conflict before management operations
  $status = $composeManager->getStatus();

  // Stack up
  if ($action === 'up') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled (compose_plugin may be installed)', 403);
    }

    $data = getRequestData();
    $forceRecreate = requestFlag($data['force_recreate'] ?? false);
    $result = $composeManager->stackUp($project, $forceRecreate);

    WebSocketPublisher::publish('compose', 'up', ['project' => $project]);

    jsonResponse($result);
  }

  // Stack down
  if ($action === 'down') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $result = $composeManager->stackDown($project);

    WebSocketPublisher::publish('compose', 'down', ['project' => $project]);

    jsonResponse($result);
  }

  // Stack stop (halt containers without removing them)
  if ($action === 'stop') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $result = $composeManager->stackStop($project);

    WebSocketPublisher::publish('compose', 'stop', ['project' => $project]);

    jsonResponse($result);
  }

  // Stack restart
  if ($action === 'restart') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $result = $composeManager->stackRestart($project);

    WebSocketPublisher::publish('compose', 'restart', ['project' => $project]);

    jsonResponse($result);
  }

  // Validate compose file (docker compose config)
  if ($action === 'validate') {
    $data = getRequestData();
    $content = isset($data['content']) ? $data['content'] : null;
    $result = $composeManager->validateComposeContent($project, $content);
    jsonResponse($result);
  }

  // Stack pull
  if ($action === 'pull') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $result = $composeManager->stackPull($project);

    WebSocketPublisher::publish('compose', 'pull', ['project' => $project]);

    jsonResponse($result);
  }

  // Save compose file
  if ($action === 'save_file') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $data = getRequestData();
    if (!isset($data['content'])) {
      errorResponse('content is required', 400);
    }

    $result = $composeManager->saveComposeFileContent($project, $data['content']);

    if (!$result['success']) {
      errorResponse($result['error'], 500);
    }

    WebSocketPublisher::publish('compose', 'save_file', ['project' => $project]);

    jsonResponse($result);
  }

  // Save env file
  if ($action === 'save_env') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $data = getRequestData();
    if (!isset($data['content'])) {
      errorResponse('content is required', 400);
    }

    $result = $composeManager->saveEnvFileContent($project, $data['content']);

    if (!$result['success']) {
      errorResponse($result['error'], 500);
    }

    WebSocketPublisher::publish('compose', 'save_env', ['project' => $project]);

    jsonResponse($result);
  }

  // Restore a previous file version
  if ($action === 'restore_version') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $data = getRequestData();
    $versionId = (int) ($data['version_id'] ?? 0);
    if (!$versionId) {
      errorResponse('version_id is required', 400);
    }

    $result = $composeManager->restoreFileVersion($project, $versionId);

    if (!$result['success']) {
      errorResponse($result['error'], 500);
    }

    WebSocketPublisher::publish('compose', 'restore_version', [
      'project' => $project,
      'version_id' => $versionId,
    ]);

    jsonResponse($result);
  }

  // Set env file path
  if ($action === 'set_env_path') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $data = getRequestData();
    if (!isset($data['path'])) {
      errorResponse('path is required', 400);
    }

    // Validate here, at the HTTP boundary, rather than inside ComposeManager.
    // upsertStack() is reached from the container-list GET with label-derived
    // working_dir values that legitimately point anywhere on the box, so a
    // containment check inside the manager would break the container list.
    $requestedEnvPath = is_string($data['path']) ? trim($data['path']) : '';
    $envWorkingDir = $composeManager->getStackWorkingDir($project);

    if ($requestedEnvPath === '') {
      // Empty means "revert to the default .env in working_dir".
      $envPathToStore = null;
    } else {
      $resolvedEnvPath = resolveAgainst($requestedEnvPath, $envWorkingDir);

      if ($resolvedEnvPath === null) {
        errorResponse(
          'This stack has no working directory, so a relative env file path cannot be resolved. Use an absolute path.',
          400
        );
      }

      $allowedEnvRoots = COMPOSE_ALLOWED_ROOTS;
      if (!empty($envWorkingDir)) {
        $allowedEnvRoots[] = $envWorkingDir;
      }

      if (!pathIsWithinAny($resolvedEnvPath, $allowedEnvRoots)) {
        errorResponse('Env file path must be inside the stack directory or under /mnt', 400);
      }

      // Store the normalized absolute path. The compose CLI flags (--env-file)
      // resolve env_file against the process working directory while the
      // read/write helpers resolve it against working_dir; normalizing here
      // makes those two agree.
      $envPathToStore = $resolvedEnvPath;
    }

    $composeManager->setEnvFilePath($project, $envPathToStore);

    WebSocketPublisher::publish('compose', 'set_env_path', ['project' => $project]);

    jsonResponse(['success' => true]);
  }

  // Set autostart
  if ($action === 'autostart') {
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $data = getRequestData();
    $enabled = requestFlag($data['enabled'] ?? false);
    $forceRecreate = requestFlag($data['force_recreate'] ?? false);

    $composeManager->setAutostart($project, $enabled, $forceRecreate);

    WebSocketPublisher::publish('compose', 'autostart', [
      'project' => $project,
      'enabled' => $enabled,
    ]);

    jsonResponse(['success' => true]);
  }

  // Set description
  if ($action === 'set_description') {
    // Every other per-stack write is refused while management is off, which
    // is when compose.manager owns the stacks. This one was the exception.
    if (!$status['management_enabled']) {
      errorResponse('Compose management is disabled', 403);
    }

    $data = getRequestData();
    if (!isset($data['description'])) {
      errorResponse('description is required', 400);
    }

    $composeManager->setDescription($project, $data['description']);

    jsonResponse(['success' => true]);
  }

  errorResponse('Unknown action: ' . $action, 400);
}
