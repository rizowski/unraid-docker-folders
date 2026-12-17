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
        $names[] = ltrim((string) $n, '/');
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
    $rows = (new ScheduleManager())->listSchedules(['target_type' => 'container']);
    $orphans = array_map(static function ($s) {
      return [
        'id' => (int) $s['id'],
        'name' => $s['name'],
        'target_id' => $s['target_id'],
        'action' => $s['action'],
        'enabled' => (bool) $s['enabled'],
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
    $confirmed = array_map(static function ($s) {
      return (int) $s['id'];
    }, self::find($rows, $names));
    // Database only: the caller rebuilds the scheduler cron.
    $db = Database::getInstance();
    foreach ($confirmed as $id) {
      $db->delete('schedules', 'id = ?', [$id]);
    }
    $deleted = count($confirmed);
    return ['deleted' => $deleted, 'skipped' => count($ids) - $deleted];
  }
}
