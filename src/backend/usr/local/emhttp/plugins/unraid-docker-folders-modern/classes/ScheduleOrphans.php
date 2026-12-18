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
  /** A schedule is switched off once its container has been gone this long... */
  const DISABLE_AFTER_SECONDS = 600;
  /**
   * ...and only after it was seen gone on at least this many sweeps. The
   * window is wall-clock time, so without this one passing sighting after a
   * long gap (a recreate caught once, with Docker down in between) would be
   * enough. Switching off loses nothing: the schedule keeps its settings,
   * and turns back on when the container returns if the
   * `schedules_reenable_on_return` setting is on.
   */
  const MIN_SWEEPS = 2;
  /** The temporary name a recreate gives the original: `<name>-recreating-<unix seconds>`. */
  const RECREATING_PATTERN = '/^(.+)-recreating-\\d+$/';
  /** The sweep runs at most this often, from the once-a-minute runner. */
  const MIN_INTERVAL = 300;
  /** The job name in the plugin runner's heartbeat file. */
  const JOB = 'schedule-orphans';
  const STATE_PATH = '/var/run/' . PLUGIN_NAME . '.schedule-orphans';
  const LOCK_PATH = '/tmp/unraid-docker-schedule-orphans.lock';

  /**
   * What one sweep does, from rows and a Docker list. Pure; the plugin's twin
   * is planOrphanSweep() in schedule-orphans.ts, and both read the same
   * fixture. A null $names (failed list) changes nothing, so a failed list
   * never starts, advances or completes the window. Stack rows are ignored.
   *
   * - A name that is listed resets the window. With $reenable (the
   *   `schedules_reenable_on_return` setting, off by default) it also turns
   *   back on a schedule this sweep switched off ('container_missing'). A
   *   schedule the user switched off, or one off for repeated failures, is
   *   never turned on, and with $reenable false none is.
   * - A name that is absent for DISABLE_AFTER_SECONDS over MIN_SWEEPS sweeps
   *   switches off a schedule that is enabled right now.
   *
   * @param array[] $rows id, target_type, target_id, enabled, disabled_reason, missing_since, missing_sweeps
   * @param string[]|null $names
   * @param bool $reenable
   * @return array{updates: array[], disable: int[], enable: int[]}
   */
  public static function planSweep($now, array $rows, $names, $reenable = false)
  {
    $plan = ['updates' => [], 'disable' => [], 'enable' => []];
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
        if ($reenable && ($row['disabled_reason'] ?? null) === ScheduleManager::DISABLED_CONTAINER_MISSING) {
          $plan['enable'][] = $id;
        } elseif ($since !== null || $sweeps !== 0) {
          $plan['updates'][] = ['id' => $id, 'missing_since' => null, 'missing_sweeps' => 0];
        }
        continue;
      }
      $first = $since ?? (int) $now;
      // The count stops at MIN_SWEEPS, past which it changes nothing, so a
      // container that stays gone stops costing a flash write every sweep.
      $count = min($sweeps + 1, self::MIN_SWEEPS);
      if ((int) $row['enabled'] === 1 && $now - $first >= self::DISABLE_AFTER_SECONDS && $count >= self::MIN_SWEEPS) {
        $plan['disable'][] = $id;
      }
      if ($first !== $since || $count !== $sweeps) {
        $plan['updates'][] = ['id' => $id, 'missing_since' => $first, 'missing_sweeps' => $count];
      }
    }
    return $plan;
  }

  /** Whether a returning container turns its schedules back on. */
  public static function reenableOnReturn()
  {
    return Database::getInstance()->fetchValue('SELECT value FROM settings WHERE key = ?', ['schedules_reenable_on_return']) === '1';
  }

  /** Own events, so a disabled and an enabled notice in one second keep separate files. */
  const EVENT_ORPHAN_DISABLED = 'Docker Folders schedule container missing';
  const EVENT_ORPHAN_ENABLED = 'Docker Folders schedule enabled';

  public static function disabledNotice($row, $reenable = false)
  {
    return [
      'event' => self::EVENT_ORPHAN_DISABLED,
      'subject' => 'Schedule disabled',
      'description' => "Schedule '{$row['name']}' was disabled because container '{$row['target_id']}' no longer exists. "
        . self::disabledTail($reenable, false),
    ];
  }

  /** The last sentence of a disable notice, which follows the setting. */
  private static function disabledTail($reenable, $plural)
  {
    if ($reenable) {
      return $plural ? 'They turn back on if the container returns.' : 'It turns back on if the container returns.';
    }
    return $plural ? 'They stay disabled until you turn them back on.' : 'It stays disabled until you turn it back on.';
  }

  /**
   * One notice per kind for a whole sweep. Unraid names a notice file from
   * the second and the event, so several sent in the same second overwrite
   * each other and only one survives. A single schedule keeps its own text.
   *
   * @param array[] $disabled rows with name, target_id
   * @param array[] $enabled
   * @return array[] subject and description
   */
  public static function sweepNotices(array $disabled, array $enabled, $reenable = false)
  {
    $list = static function (array $rows) {
      return implode(', ', array_map(static function ($r) {
        return "{$r['name']} ({$r['target_id']})";
      }, $rows));
    };
    $notices = [];
    if (count($disabled) === 1) {
      $notices[] = self::disabledNotice($disabled[0], $reenable);
    } elseif (count($disabled) > 1) {
      $notices[] = [
        'event' => self::EVENT_ORPHAN_DISABLED,
        'subject' => 'Schedules disabled',
        'description' => count($disabled) . ' schedules were disabled because their container no longer exists: ' . $list($disabled) . '. '
          . self::disabledTail($reenable, true),
      ];
    }
    if (count($enabled) === 1) {
      $notices[] = self::enabledNotice($enabled[0]);
    } elseif (count($enabled) > 1) {
      $notices[] = [
        'event' => self::EVENT_ORPHAN_ENABLED,
        'subject' => 'Schedules enabled',
        'description' => count($enabled) . ' schedules were turned back on because their container is back: ' . $list($enabled) . '.',
      ];
    }
    return $notices;
  }

  public static function enabledNotice($row)
  {
    return [
      'event' => self::EVENT_ORPHAN_ENABLED,
      'subject' => 'Schedule enabled',
      'description' => "Schedule '{$row['name']}' was turned back on because container '{$row['target_id']}' is back.",
    ];
  }

  /**
   * One sweep: record absences, switch off what has been gone long enough,
   * and turn back on what returned. The live list is read again right before
   * switching off, and a name that came back in between is kept (the next
   * sweep resets it).
   *
   * @param callable|null $lister returns the raw Docker list or null
   * @return array{disabled: array[], enabled: array[], reenable: bool} the
   *         schedule rows changed, and the setting the plan used, so the
   *         notices match it
   */
  public static function sweep($now, $lister = null)
  {
    $none = ['disabled' => [], 'enabled' => [], 'reenable' => false];
    $names = self::liveNames($lister);
    if ($names === null) {
      return $none;
    }
    $db = Database::getInstance();
    $rows = $db->fetchAll(
      "SELECT id, name, target_type, target_id, cron_expression, enabled, disabled_reason, missing_since, missing_sweeps FROM schedules WHERE target_type = 'container'"
    );
    $reenable = self::reenableOnReturn();
    $plan = self::planSweep($now, $rows, $names, $reenable);
    if (!empty($plan['updates'])) {
      // One transaction, so a sweep with many orphans syncs to flash once.
      $db->beginTransaction();
      try {
        foreach ($plan['updates'] as $u) {
          $db->update('schedules', ['missing_since' => $u['missing_since'], 'missing_sweeps' => $u['missing_sweeps']], 'id = ?', [$u['id']]);
        }
        $db->commit();
      } catch (Throwable $e) {
        $db->rollback();
        throw $e;
      }
    }
    $pick = static function (array $ids) use ($rows) {
      return array_values(array_filter($rows, static function ($r) use ($ids) {
        return in_array((int) $r['id'], $ids, true);
      }));
    };
    $enabled = [];
    foreach ($pick($plan['enable']) as $row) {
      // The UPDATE matches the reason and the target, so a schedule the user
      // switched off or moved since the row was read is left alone. Turning
      // back on starts from now: no catch-up run for the time it was off.
      $changed = $db->update(
        'schedules',
        [
          'enabled' => 1,
          'disabled_reason' => null,
          'missing_since' => null,
          'missing_sweeps' => 0,
          'next_run_at' => ScheduleManager::computeNextRun($row['cron_expression'], $now),
          'updated_at' => $now,
        ],
        "id = ? AND target_type = 'container' AND target_id = ? AND disabled_reason = ?",
        [(int) $row['id'], (string) $row['target_id'], ScheduleManager::DISABLED_CONTAINER_MISSING]
      );
      if ($changed > 0) {
        $enabled[] = $row;
      }
    }
    $disabled = [];
    if (!empty($plan['disable'])) {
      foreach (self::find($pick($plan['disable']), self::liveNames($lister)) as $row) {
        // Only a schedule that is enabled right now, on the same target.
        $changed = $db->update(
          'schedules',
          ['enabled' => 0, 'disabled_reason' => ScheduleManager::DISABLED_CONTAINER_MISSING, 'updated_at' => $now],
          "id = ? AND enabled = 1 AND target_type = 'container' AND target_id = ?",
          [(int) $row['id'], (string) $row['target_id']]
        );
        if ($changed > 0) {
          $disabled[] = $row;
        }
      }
    }
    return ['disabled' => $disabled, 'enabled' => $enabled, 'reenable' => $reenable];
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

  /** The runner entry, under the shared runner-job guard (as ContainerWatch). */
  public static function run()
  {
    dfmRunRunnerJob(self::JOB, self::LOCK_PATH, static function () {
      $now = time();
      clearstatcache(true, self::STATE_PATH);
      $last = @filemtime(self::STATE_PATH);
      if ($last !== false && $now - $last < self::MIN_INTERVAL) {
        return;
      }
      @touch(self::STATE_PATH);
      $result = self::sweep($now);
      ScheduleManager::announceUpdated(count($result['disabled']) + count($result['enabled']));
      foreach (self::sweepNotices($result['disabled'], $result['enabled'], $result['reenable']) as $n) {
        sendUnraidNotification($n['subject'], $n['description'], 'normal', $n['event']);
      }
    });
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

  /**
   * The live list of container names, or null when Docker did not answer.
   *
   * @param callable|null $lister returns the raw Docker list or null; tests inject it
   */
  public static function liveNames($lister = null)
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
      "SELECT id, name, target_type, target_id, action, enabled, disabled_reason FROM schedules WHERE target_type = 'container' ORDER BY name ASC"
    );
    $orphans = array_map(static function ($s) {
      return [
        'id' => (int) $s['id'],
        'name' => $s['name'],
        'target_id' => $s['target_id'],
        'action' => $s['action'],
        'enabled' => (bool) $s['enabled'],
        'disabled_reason' => $s['disabled_reason'],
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
    $rows = Database::getInstance()->fetchAll(
      'SELECT id, target_type, target_id FROM schedules WHERE id IN (' . implode(',', array_fill(0, count($ids), '?')) . ')',
      $ids
    );
    // Database only: the caller rebuilds the scheduler cron.
    $deleted = count(self::deleteStillOrphaned($rows, $names));
    return ['deleted' => $deleted, 'skipped' => count($ids) - $deleted];
  }
}
