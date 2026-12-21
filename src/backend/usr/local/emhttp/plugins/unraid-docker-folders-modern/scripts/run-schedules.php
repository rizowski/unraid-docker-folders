#!/usr/bin/php
<?php

require_once dirname(__DIR__) . '/include/config.php';
require_once dirname(__DIR__) . '/classes/Database.php';
require_once dirname(__DIR__) . '/classes/DockerClient.php';
require_once dirname(__DIR__) . '/classes/CronManager.php';
require_once dirname(__DIR__) . '/classes/WebSocketPublisher.php';
require_once dirname(__DIR__) . '/classes/ScheduleManager.php';
require_once dirname(__DIR__) . '/classes/BackupManager.php';

set_time_limit(300);

// Heartbeat first, before every early exit below, so the file proves cron
// itself fired rather than proving a schedule ran. api/schedules.php reports
// its mtime, and the schedules screen warns when it goes stale.
@touch(SCHEDULER_TICK_FILE);

// Switch back to PHP if the GraphQL backend broke. It runs at shutdown, after
// the schedules and after any early exit below, so its checks never delay a
// schedule, and an error in it never stops one.
register_shutdown_function(function () {
  try {
    require_once dirname(__DIR__) . '/classes/BackendWatchdog.php';
    BackendWatchdog::run();
  } catch (Throwable $e) {
    error_log('Backend watchdog error: ' . $e->getMessage());
  }
});

// The container watch (ContainerWatch.php). At shutdown, so a schedule's
// flock or a long backup never holds it back, and after the watchdog above,
// so a hung Docker socket never delays that. It takes its own lock and checks
// its own ownership and socket.
register_shutdown_function(function () {
  try {
    require_once dirname(__DIR__) . '/classes/ContainerWatch.php';
    ContainerWatch::run();
  } catch (Throwable $e) {
    error_log('Container watch error: ' . $e->getMessage());
  }
});

// Remove schedules whose container has been gone for good (#62). At shutdown
// for the same reason as the container watch, and it takes its own lock,
// ownership check and interval.
register_shutdown_function(function () {
  try {
    require_once dirname(__DIR__) . '/classes/ScheduleOrphans.php';
    ScheduleOrphans::run();
  } catch (Throwable $e) {
    error_log('Schedule orphan sweep error: ' . $e->getMessage());
  }
});

if (!file_exists(DOCKER_SOCKET)) {
  exit(0);
}

// In GraphQL mode the Unraid API plugin runs due schedules instead, and a
// schedule fired by both would run twice. See dfmPhpOwnsSchedules().
if (!dfmPhpOwnsSchedules()) {
  exit(0);
}

$lockFile = '/tmp/unraid-docker-schedules.lock';
$fp = fopen($lockFile, 'w');
if (!$fp || !flock($fp, LOCK_EX | LOCK_NB)) {
  exit(0);
}

try {
  $manager = new ScheduleManager();
  $results = $manager->runDueSchedules();

  if (!empty($results)) {
    WebSocketPublisher::publish('schedules', 'executed', [
      'count' => count($results),
      'results' => $results,
    ]);
  }

  // Automatic runs happen with nobody watching, so tell the user about a
  // failure. A manual "Run now" shows its result in the UI instead. One
  // notice per kind for the whole tick: Unraid keeps only one notice file
  // per second and event, so one per schedule would lose all but one.
  ScheduleManager::notifyTick($results);
} catch (Exception $e) {
  error_log('Schedule runner error: ' . $e->getMessage());
  sendUnraidNotification('Schedule runner failed', $e->getMessage(), 'warning');
} finally {
  flock($fp, LOCK_UN);
  fclose($fp);
}

exit(0);
