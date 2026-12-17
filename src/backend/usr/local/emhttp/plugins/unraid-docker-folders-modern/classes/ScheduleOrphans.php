<?php

require_once dirname(__DIR__) . '/include/config.php';
require_once __DIR__ . '/Database.php';
require_once __DIR__ . '/ScheduleManager.php';

/**
 * Container schedules whose container no longer exists (#62).
 *
 * An orphan is a schedule with target_type 'container' whose target_id (the
 * container name) is absent from a SUCCESSFUL list of all containers. A
 * stopped container is listed, so it is never an orphan. A list that failed
 * is not an empty list: when Docker does not answer, nothing is an orphan,
 * because Docker being down says nothing about any container.
 *
 * Stack schedules are left out on purpose. A stack with no containers is
 * usually `compose down`, not gone, and nothing here can tell the two apart.
 *
 * The plugin's twin is schedules/schedule-orphans.ts.
 */
class ScheduleOrphans
{
  /** A schedule is removed on its own after its container has been gone this long. */
  const REMOVE_AFTER_SECONDS = 86400;
  /**
   * ...and only after it was seen gone on at least this many sweeps, about an
   * hour of observed absence at MIN_INTERVAL. The window is wall-clock time, so
   * without this two passing sightings a day apart (a recreate caught twice,
   * with Docker down in between) would be enough.
   */
  const MIN_SWEEPS = 12;
  /** The temporary name a recreate gives the original: `<name>-recreating-<unix seconds>`. */
  const RECREATING_PATTERN = '/^(.+)-recreating-\\d+$/';
  /** The sweep runs at most this often, from the once-a-minute runner. */
  const MIN_INTERVAL = 300;
  /** The job name in the plugin runner's heartbeat file. */
  const JOB = 'schedule-orphans';
  const STATE_PATH = '/var/run/' . PLUGIN_NAME . '.schedule-orphans';
  const LOCK_PATH = '/tmp/unraid-docker-schedule-orphans.lock';

  /** When the sweep will remove the schedule, or null while it is not tracked. */
  public static function removeAt($row)
  {
    $since = $row['missing_since'] ?? null;
    return $since === null ? null : (int) $since + self::REMOVE_AFTER_SECONDS;
  }

  /**
   * What one sweep does, from rows and a Docker list. Pure; the plugin's twin
   * is planOrphanSweep() in schedule-orphans.ts, and both read the same
   * fixture. A null $names (failed list) changes nothing, so a failed list
   * never starts, advances or completes the window. Stack rows are ignored.
   *
   * @param array[] $rows id, target_type, target_id, missing_since, missing_sweeps
   * @param string[]|null $names
   * @return array{updates: array[], delete: int[]}
   */
  public static function planSweep($now, array $rows, $names)
  {
    $plan = ['updates' => [], 'delete' => []];
    if ($names === null) {
      return $plan;
    }
    $present = array_flip($names);
    foreach ($rows as $row) {
      if (($row['target_type'] ?? '') !== 'container') {
        continue;
      }
      $id = (int) $row['id'];
      $since = $row['missing_since'] === null ? null : (int) $row['missing_since'];
      $sweeps = (int) $row['missing_sweeps'];
      if (isset($present[(string) $row['target_id']])) {
        if ($since !== null || $sweeps !== 0) {
          $plan['updates'][] = ['id' => $id, 'missing_since' => null, 'missing_sweeps' => 0];
        }
        continue;
      }
      $since = $since ?? (int) $now;
      $sweeps += 1;
      if ($now - $since >= self::REMOVE_AFTER_SECONDS && $sweeps >= self::MIN_SWEEPS) {
        $plan['delete'][] = $id;
      } else {
        $plan['updates'][] = ['id' => $id, 'missing_since' => $since, 'missing_sweeps' => $sweeps];
      }
    }
    return $plan;
  }

  /** The notification for one automatic deletion. */
  public static function removalNotice($row)
  {
    return [
      'subject' => 'Schedule removed',
      'description' => "Schedule '{$row['name']}' was removed because container '{$row['target_id']}' no longer exists.",
    ];
  }

  /**
   * One sweep: record absences, then delete what has been gone long enough.
   * The live list is read again right before deleting, and a name that came
   * back in between is kept (the next sweep resets it).
   *
   * @param callable|null $lister returns the raw Docker list or null
   * @return array[] the schedule rows deleted
   */
  public static function sweep($now, $lister = null)
  {
    $names = self::liveNames($lister);
    if ($names === null) {
      return [];
    }
    $db = Database::getInstance();
    $rows = $db->fetchAll(
      "SELECT id, name, target_type, target_id, missing_since, missing_sweeps FROM schedules WHERE target_type = 'container'"
    );
    $plan = self::planSweep($now, $rows, $names);
    foreach ($plan['updates'] as $u) {
      $db->update('schedules', ['missing_since' => $u['missing_since'], 'missing_sweeps' => $u['missing_sweeps']], 'id = ?', [$u['id']]);
    }
    if (empty($plan['delete'])) {
      return [];
    }
    $doomed = array_values(array_filter($rows, static function ($r) use ($plan) {
      return in_array((int) $r['id'], $plan['delete'], true);
    }));
    return self::deleteStillOrphaned($doomed, self::liveNames($lister));
  }

  /**
   * Delete each row that is still an orphan in $names, which the caller read
   * right before. The DELETE matches the target too, so a schedule edited to
   * another container since its row was read is kept. Database only: the
   * caller rebuilds the scheduler cron. Not ScheduleManager::bulkDelete,
   * which deletes by id alone and rebuilds the cron itself.
   *
   * @param array[] $rows id, target_type, target_id
   * @param string[]|null $names a null (failed) list deletes nothing
   * @return array[] the rows deleted
   */
  private static function deleteStillOrphaned(array $rows, $names)
  {
    $deleted = [];
    $db = Database::getInstance();
    foreach (self::find($rows, $names) as $row) {
      $changed = $db->delete(
        'schedules',
        "id = ? AND target_type = 'container' AND target_id = ?",
        [(int) $row['id'], (string) $row['target_id']]
      );
      if ($changed > 0) {
        $deleted[] = $row;
      }
    }
    return $deleted;
  }

  /** The runner entry: ownership, lock, interval, sweep, notify, cron. */
  public static function run()
  {
    if (!file_exists(DOCKER_SOCKET) || dfmPluginRunnerOwns(self::JOB)) {
      return;
    }
    $fp = @fopen(self::LOCK_PATH, 'w');
    if (!$fp || !flock($fp, LOCK_EX | LOCK_NB)) {
      return;
    }
    try {
      $now = time();
      clearstatcache(true, self::STATE_PATH);
      $last = @filemtime(self::STATE_PATH);
      if ($last !== false && $now - $last < self::MIN_INTERVAL) {
        return;
      }
      @touch(self::STATE_PATH);
      $deleted = self::sweep($now);
      if (!empty($deleted)) {
        require_once __DIR__ . '/CronManager.php';
        require_once __DIR__ . '/WebSocketPublisher.php';
        CronManager::ensureSchedulerCron();
        WebSocketPublisher::publish('schedules', 'deleted', ['count' => count($deleted)]);
        foreach ($deleted as $row) {
          $n = self::removalNotice($row);
          sendUnraidNotification($n['subject'], $n['description'], 'normal');
        }
      }
    } finally {
      flock($fp, LOCK_UN);
      fclose($fp);
    }
  }
  /**
   * Container names from a raw Docker list, or null when the list failed.
   *
   * @param array|null $raw result of DockerClient::listContainersRaw()
   * @return string[]|null
   */
  public static function namesFrom($raw)
  {
    if (!is_array($raw)) {
      return null;
    }
    $names = [];
    foreach ($raw as $c) {
      foreach (($c['Names'] ?? []) as $n) {
        $name = ltrim((string) $n, '/');
        $names[] = $name;
        // A recreate whose rollback could not rename the original back leaves
        // it as `<name>-recreating-<ts>` until the user renames it by hand.
        // The container still exists, so its schedules are not orphans.
        if (preg_match(self::RECREATING_PATTERN, $name, $m)) {
          $names[] = $m[1];
        }
      }
    }
    return $names;
  }

  /**
   * The container schedules whose container is not in $names. A null $names
   * (failed list) yields none.
   *
   * @param array[] $schedules rows with target_type and target_id
   * @param string[]|null $names
   */
  public static function find(array $schedules, $names)
  {
    if ($names === null) {
      return [];
    }
    $present = array_flip($names);
    return array_values(array_filter($schedules, static function ($s) use ($present) {
      return ($s['target_type'] ?? '') === 'container' && !isset($present[(string) ($s['target_id'] ?? '')]);
    }));
  }

  /** The live list of container names, or null when Docker did not answer. */
  private static function liveNames($lister)
  {
    $raw = $lister ? $lister() : (new DockerClient())->listContainersRaw();
    return self::namesFrom($raw);
  }

  /**
   * @param callable|null $lister returns the raw Docker list or null; tests inject it
   * @return array{docker_available: bool, orphans: array[]}
   */
  public static function listOrphans($lister = null)
  {
    $names = self::liveNames($lister);
    if ($names === null) {
      return ['docker_available' => false, 'orphans' => []];
    }
    $rows = Database::getInstance()->fetchAll(
      "SELECT id, name, target_type, target_id, action, enabled, missing_since FROM schedules WHERE target_type = 'container' ORDER BY name ASC"
    );
    $orphans = array_map(static function ($s) {
      return [
        'id' => (int) $s['id'],
        'name' => $s['name'],
        'target_id' => $s['target_id'],
        'action' => $s['action'],
        'enabled' => (bool) $s['enabled'],
        'remove_at' => self::removeAt($s),
      ];
    }, self::find($rows, $names));
    return ['docker_available' => true, 'orphans' => $orphans];
  }

  /**
   * Delete the given schedules that are still orphaned right now. The list is
   * read again here, so an id the caller saw earlier is not deleted if its
   * container came back (a recreate) or Docker stopped answering.
   *
   * @param int[] $ids
   * @return array{deleted: int, skipped: int}
   */
  public static function removeOrphans(array $ids, $lister = null)
  {
    $ids = array_values(array_unique(array_filter(array_map('intval', $ids))));
    $names = self::liveNames($lister);
    if ($names === null || empty($ids)) {
      return ['deleted' => 0, 'skipped' => count($ids)];
    }
    $manager = new ScheduleManager();
    $rows = [];
    foreach ($ids as $id) {
      $row = $manager->getSchedule($id);
      if ($row) {
        $rows[] = $row;
      }
    }
    // Database only: the caller rebuilds the scheduler cron.
    $deleted = count(self::deleteStillOrphaned($rows, $names));
    return ['deleted' => $deleted, 'skipped' => count($ids) - $deleted];
  }
}
