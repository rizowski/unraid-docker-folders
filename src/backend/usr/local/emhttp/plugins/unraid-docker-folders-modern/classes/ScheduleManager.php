<?php

require_once dirname(__DIR__) . '/include/config.php';
require_once __DIR__ . '/Database.php';
require_once __DIR__ . '/DockerClient.php';
require_once __DIR__ . '/BackupManager.php';
require_once __DIR__ . '/PostgresBackup.php';
require_once __DIR__ . '/WebSocketPublisher.php';

class ScheduleManager
{
  // How late a run may be and still go ahead. The runner fires every minute,
  // so normal lateness is under 60 seconds. Anything past this means the
  // runner was not active when the schedule came due.
  const MISFIRE_GRACE_SECONDS = 300;

  // One lock file per schedule, held for the whole of a run.
  const RUN_LOCK_PATTERN = '/tmp/unraid-docker-schedule-%d.lock';

  // A schedule is switched off after this many failed runs in a row. A
  // 'skipped' run neither counts nor resets the streak. The plugin's twin is
  // MAX_CONSECUTIVE_FAILURES in schedule-notifications.ts.
  const MAX_CONSECUTIVE_FAILURES = 3;
  /**
   * Unraid names a notice file from the second and the event, so each kind of
   * runner notice has its own event: notices of different kinds sent in the
   * same second then keep separate files. The plugin's twins are in
   * schedule-notifications.ts.
   */
  const EVENT_FAILED = 'Docker Folders schedule failed';
  const EVENT_DISABLED = 'Docker Folders schedule disabled';
  const EVENT_SKIPPED = 'Docker Folders schedule skipped';

  /** A tick notice that lists several schedules cuts each error to this many characters. */
  const TICK_ERROR_LENGTH = 100;

  // disabled_reason values. Only 'container_missing' turns back on by itself,
  // and only with the schedules_reenable_on_return setting on.
  const DISABLED_CONTAINER_MISSING = 'container_missing';
  const DISABLED_REPEATED_FAILURES = 'repeated_failures';

  /** @var callable|null replaces sendUnraidNotification(); tests set it */
  public static $notifier = null;

  private $db;
  /**
   * True while the runner's tick runs a schedule. recordRun() then leaves the
   * switch-off notice to the tick's batch (notifyTick()), because Unraid
   * names a notice file from the second and the event, and two sent in the
   * same second overwrite each other.
   */
  private $deferSwitchOffNotice = false;
  /** @var callable|null returns the raw Docker list or null; tests inject it */
  private $lister;

  public function __construct($lister = null)
  {
    $this->db = Database::getInstance();
    $this->lister = $lister;
  }

  public function listSchedules($filters = [])
  {
    $where = [];
    $params = [];

    if (!empty($filters['target_type'])) {
      $where[] = 'target_type = ?';
      $params[] = $filters['target_type'];
    }
    if (!empty($filters['target_id'])) {
      $where[] = 'target_id = ?';
      $params[] = $filters['target_id'];
    }
    if (isset($filters['enabled'])) {
      $where[] = 'enabled = ?';
      $params[] = $filters['enabled'] ? 1 : 0;
    }

    $sql = 'SELECT * FROM schedules';
    if ($where) {
      $sql .= ' WHERE ' . implode(' AND ', $where);
    }
    $sql .= ' ORDER BY name ASC';

    $rows = $this->db->fetchAll($sql, $params);
    return array_map([$this, 'formatSchedule'], $rows);
  }

  public function getSchedule($id)
  {
    $row = $this->db->fetchOne('SELECT * FROM schedules WHERE id = ?', [$id]);
    return $row ? $this->formatSchedule($row) : null;
  }

  public function createSchedule($data)
  {
    $now = time();
    $cronExpr = $data['cron_expression'];

    if (!self::validateCronExpression($cronExpr)) {
      throw new InvalidArgumentException('Invalid cron expression');
    }

    $nextRun = self::computeNextRun($cronExpr, $now);

    $backupConfig = null;
    if ($data['action'] === 'backup') {
      if (empty($data['backup_config'])) {
        throw new InvalidArgumentException('Backup config required for backup action');
      }
      $backupConfig = self::prepareBackupConfig($data['backup_config'], $data['target_type'], null);
    }

    $id = $this->db->insert('schedules', [
      'name' => $data['name'],
      'target_type' => $data['target_type'],
      'target_id' => $data['target_id'],
      'action' => $data['action'],
      'cron_expression' => $cronExpr,
      'enabled' => isset($data['enabled']) ? ($data['enabled'] ? 1 : 0) : 1,
      'backup_config' => $backupConfig,
      'next_run_at' => $nextRun,
      'created_at' => $now,
      'updated_at' => $now,
    ]);

    CronManager::ensureSchedulerCron($this->db);

    return $id;
  }

  public function updateSchedule($id, $data)
  {
    $schedule = $this->db->fetchOne('SELECT * FROM schedules WHERE id = ?', [$id]);
    if (!$schedule) {
      return false;
    }

    $update = ['updated_at' => time()];

    $fields = ['name', 'target_type', 'target_id', 'action', 'enabled'];
    foreach ($fields as $field) {
      if (isset($data[$field])) {
        $update[$field] = $field === 'enabled' ? ($data[$field] ? 1 : 0) : $data[$field];
      }
    }

    if (isset($data['cron_expression'])) {
      if (!self::validateCronExpression($data['cron_expression'])) {
        throw new InvalidArgumentException('Invalid cron expression');
      }
      $update['cron_expression'] = $data['cron_expression'];
      $update['next_run_at'] = self::computeNextRun($data['cron_expression'], time());
    }

    // Turning a schedule back on must move it forward, exactly as
    // toggleSchedule() does. A row disabled last week still carries last
    // week's next_run_at, which is in the past and fires on the next tick.
    // The edit form always sends cron_expression, so only a PUT carrying just
    // `enabled` reaches this, but the stale value is real either way.
    if ((int) $schedule['enabled'] === 0 && !empty($update['enabled']) && !isset($update['next_run_at'])) {
      $cronExpr = isset($update['cron_expression'])
        ? $update['cron_expression']
        : $schedule['cron_expression'];
      $update['next_run_at'] = self::computeNextRun($cronExpr, time());
    }

    // A new target starts the orphan window over (#62). Otherwise a schedule
    // moved off a long-gone container would carry its old missing_since to
    // the new one, and the next sweep could disable it at once.
    $newType = $update['target_type'] ?? $schedule['target_type'];
    $newTarget = $update['target_id'] ?? $schedule['target_id'];
    $retargeted = $newType !== $schedule['target_type'] || (string) $newTarget !== (string) $schedule['target_id'];
    if ($retargeted) {
      $update['missing_since'] = null;
      $update['missing_sweeps'] = 0;
    }
    // Any edit by the user starts the failure streak again. What the plugin
    // switched off no longer applies only when the user switched the schedule
    // on or off for real or moved it to another target: the edit form always
    // sends `enabled`, and a rename of a schedule off for a missing container
    // must keep the mark.
    $update['consecutive_failures'] = 0;
    $toggled = isset($update['enabled']) && $update['enabled'] !== (int) $schedule['enabled'];
    if ($toggled || $retargeted) {
      $update['disabled_reason'] = null;
    }

    if (isset($data['backup_config'])) {
      $targetType = isset($data['target_type']) ? $data['target_type'] : $schedule['target_type'];
      $targetId = isset($data['target_id']) ? $data['target_id'] : $schedule['target_id'];
      // A saved password never follows the schedule to a different target.
      $sameTarget = $targetType === $schedule['target_type'] && $targetId === $schedule['target_id'];
      $update['backup_config'] = self::prepareBackupConfig(
        $data['backup_config'],
        $targetType,
        $sameTarget ? $schedule['backup_config'] : null
      );
    }

    $this->db->update('schedules', $update, 'id = ?', [$id]);

    CronManager::ensureSchedulerCron($this->db);

    return true;
  }

  /**
   * Turn a backup_config from a request into the JSON string to store.
   *
   * File mode passes through as before. Postgres mode fills in the stored
   * password when the request leaves it out, is checked, and keeps only the
   * keys it uses. Throws InvalidArgumentException, which the API answers
   * with a 400.
   *
   * @param mixed $config Array, or a JSON string
   * @param string $targetType
   * @param string|null $storedJson The row's current backup_config
   * @return string
   */
  public static function prepareBackupConfig($config, $targetType, $storedJson)
  {
    $decoded = is_string($config) ? json_decode($config, true) : $config;
    if (!is_array($decoded)) {
      throw new InvalidArgumentException('Invalid backup_config');
    }

    if (PostgresBackup::modeOf($decoded) !== PostgresBackup::MODE_POSTGRES) {
      return is_string($config) ? $config : json_encode($config);
    }

    $decoded = PostgresBackup::mergeStoredPassword($decoded, $storedJson);
    $error = PostgresBackup::validateConfig($decoded, $targetType);
    if ($error !== null) {
      throw new InvalidArgumentException($error);
    }

    // Unescaped, so the stored text is byte for byte what the Unraid API
    // plugin's JSON.stringify() writes for the same config.
    return json_encode(
      PostgresBackup::normalizeConfig($decoded, $targetType),
      JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE
    );
  }

  /**
   * The stored backup_config with its password, for server-side use only.
   * Never return this to a client.
   *
   * @param int $id
   * @return array|null
   */
  public function getStoredBackupConfig($id)
  {
    $row = $this->db->fetchOne('SELECT backup_config FROM schedules WHERE id = ?', [$id]);
    if (!$row || !$row['backup_config']) {
      return null;
    }
    $config = json_decode($row['backup_config'], true);
    return is_array($config) ? $config : null;
  }

  public function deleteSchedule($id)
  {
    $this->db->delete('schedules', 'id = ?', [$id]);
    CronManager::ensureSchedulerCron($this->db);
    return true;
  }

  /**
   * Delete every schedule that targets a container by name (#62). Container
   * schedules keep the name in target_id; stack schedules with the same name,
   * and backup archives on disk, are left alone. History cascades.
   *
   * Database only. The caller passes the count to announceDeleted().
   */
  public function deleteForContainer($containerName)
  {
    return (int) $this->db->delete('schedules', "target_type = 'container' AND target_id = ?", [$containerName]);
  }

  /**
   * After a database-only delete of $count schedules: rebuild the scheduler
   * cron and tell the UI. Does nothing for zero.
   */
  public static function announceDeleted($count)
  {
    self::announce($count, 'deleted');
  }

  /** As announceDeleted(), after $count schedules were switched off or on. */
  public static function announceUpdated($count)
  {
    self::announce($count, 'updated');
  }

  private static function announce($count, $event)
  {
    if ($count <= 0) {
      return;
    }
    require_once __DIR__ . '/CronManager.php';
    CronManager::ensureSchedulerCron();
    WebSocketPublisher::publish('schedules', $event, ['count' => $count]);
  }

  /**
   * Switch off the enabled schedules of a container the plugin just removed,
   * with disabled_reason 'container_missing', so they can turn back on if
   * the container is added again and schedules_reenable_on_return is on (#62). Removal is confirmed, so there is no
   * wait. A schedule the user already switched off is not touched. Stack
   * schedules and backup archives are left alone.
   *
   * Database only. The caller passes the count to announceUpdated().
   */
  public function disableForContainer($containerName)
  {
    return (int) $this->db->update(
      'schedules',
      ['enabled' => 0, 'disabled_reason' => self::DISABLED_CONTAINER_MISSING, 'updated_at' => time()],
      "target_type = 'container' AND target_id = ? AND enabled = 1",
      [$containerName]
    );
  }

  /**
   * What the Remove button does to a container's schedules: delete them when
   * the user asked, otherwise disable them. Announces the change.
   *
   * @return int schedules changed
   */
  public function handleRemovedContainer($containerName, $deleteSchedules)
  {
    $count = $deleteSchedules ? $this->deleteForContainer($containerName) : $this->disableForContainer($containerName);
    self::announce($count, $deleteSchedules ? 'deleted' : 'updated');
    return $count;
  }

  public function toggleSchedule($id, $enabled)
  {
    $schedule = $this->db->fetchOne('SELECT enabled, cron_expression FROM schedules WHERE id = ?', [$id]);
    $update = self::enabledUpdate($schedule, $enabled, time());

    $this->db->update('schedules', $update, 'id = ?', [$id]);
    CronManager::ensureSchedulerCron($this->db);
    return true;
  }

  /**
   * The columns a user's switch on or off writes. Switching on moves the
   * schedule to its next slot. Every switch starts the failure streak again.
   * A real change also clears what the plugin switched off (#62). Setting the
   * value a schedule already has keeps that, so a bulk "disable" over a
   * schedule off for a missing container keeps the mark. $pin clears it
   * anyway: the orphaned schedules popup sends it when the user keeps a
   * schedule off, so a returning container does not turn it back on.
   *
   * @param array|false $schedule enabled and cron_expression, or false
   */
  private static function enabledUpdate($schedule, $enabled, $now, $pin = false)
  {
    $update = ['enabled' => $enabled ? 1 : 0, 'updated_at' => $now];
    if (!$schedule) {
      return $update;
    }
    if ($enabled) {
      $update['next_run_at'] = self::computeNextRun($schedule['cron_expression'], $now);
    }
    $update['consecutive_failures'] = 0;
    if ($pin || (int) $schedule['enabled'] !== $update['enabled']) {
      $update['disabled_reason'] = null;
    }
    return $update;
  }

  /**
   * Apply enabled/disabled to many schedules in one transaction.
   *
   * $updates is a list of ['id' => int, 'enabled' => bool, 'pin' => bool?].
   * `pin` clears what the plugin switched off even when `enabled` does not
   * change (see enabledUpdate). Rows may move in
   * either direction in the same call, which is why this takes a per-row value
   * rather than one flag for the whole set.
   *
   * Rewrites next_run_at for rows being enabled, exactly as toggleSchedule
   * does, but rebuilds the scheduler cron once at the end instead of per row.
   *
   * Returns the number of rows updated. Ids that no longer exist are skipped.
   */
  public function bulkSetEnabled($updates)
  {
    if (empty($updates)) {
      return 0;
    }

    $now = time();
    $changed = 0;

    $this->db->beginTransaction();
    try {
      foreach ($updates as $entry) {
        $id = isset($entry['id']) ? (int) $entry['id'] : 0;
        if (!$id) {
          continue;
        }
        $enabled = !empty($entry['enabled']);

        $schedule = $this->db->fetchOne('SELECT enabled, cron_expression FROM schedules WHERE id = ?', [$id]);
        if (!$schedule) {
          continue;
        }

        $pin = !empty($entry['pin']);
        $this->db->update('schedules', self::enabledUpdate($schedule, $enabled, $now, $pin), 'id = ?', [$id]);
        $changed++;
      }
      $this->db->commit();
    } catch (Exception $e) {
      $this->db->rollback();
      throw $e;
    }

    CronManager::ensureSchedulerCron($this->db);

    return $changed;
  }

  /**
   * Delete many schedules in one transaction, rebuilding the scheduler cron
   * once at the end. Returns the number of ids acted on.
   */
  public function bulkDelete($ids)
  {
    if (empty($ids)) {
      return 0;
    }

    $deleted = 0;

    $this->db->beginTransaction();
    try {
      foreach ($ids as $rawId) {
        $id = (int) $rawId;
        if (!$id) {
          continue;
        }
        $this->db->delete('schedules', 'id = ?', [$id]);
        $deleted++;
      }
      $this->db->commit();
    } catch (Exception $e) {
      $this->db->rollback();
      throw $e;
    }

    CronManager::ensureSchedulerCron($this->db);

    return $deleted;
  }

  /**
   * Recompute next_run_at for every enabled schedule.
   *
   * Needed whenever the interpretation of a cron expression could have
   * changed without the expression itself changing — e.g. after config.php
   * starts resolving the server's actual timezone instead of always using
   * UTC. Existing next_run_at values would otherwise still reflect the old
   * zone until each schedule happened to fire or be edited.
   *
   * Returns the number of schedules updated.
   */
  public function recomputeAllNextRuns()
  {
    $rows = $this->db->fetchAll('SELECT id, cron_expression FROM schedules WHERE enabled = 1');

    $now = time();
    $count = 0;
    $this->db->beginTransaction();
    try {
      foreach ($rows as $row) {
        $nextRun = self::computeNextRun($row['cron_expression'], $now);
        if ($nextRun === null) {
          // Unparseable expression (shouldn't happen — validateCronExpression
          // gates writes — but next_run_at is polled with `<= ?`, which a NULL
          // would never satisfy, silently disabling the schedule forever).
          continue;
        }
        $this->db->update('schedules', ['next_run_at' => $nextRun], 'id = ?', [$row['id']]);
        $count++;
      }
      $this->db->commit();
    } catch (Exception $e) {
      $this->db->rollback();
      throw $e;
    }

    return $count;
  }

  /**
   * Decide whether an overdue run is too late to go ahead.
   *
   * A late backup that only reads files is still worth having, so it catches
   * up. A late start/stop/pause/resume/restart is a surprise state change in
   * the middle of the working day, so those are skipped instead.
   *
   * A backup that pauses or stops its container is a state change too. Without
   * this, a 3:00 AM backup in stop mode that catches up at 9:40 AM takes the
   * container down at 9:40 AM, which is the surprise this rule exists to stop.
   *
   * Pure and static on purpose: ScheduleManager's constructor needs a real
   * database, and the tests must reach this rule without one.
   *
   * @param string $action The schedule's action
   * @param int $lateBySeconds now() minus next_run_at
   * @param string $quiesce The backup's quiesce mode, 'none' for every other action
   * @return bool
   */
  public static function shouldSkipMissedRun($action, $lateBySeconds, $quiesce = BackupManager::QUIESCE_NONE)
  {
    if ($action === 'backup' && BackupManager::quiesceModeFor($quiesce) === BackupManager::QUIESCE_NONE) {
      return false;
    }

    return $lateBySeconds > self::MISFIRE_GRACE_SECONDS;
  }

  /**
   * Read the quiesce mode off a schedule row.
   *
   * Accepts the raw row, where backup_config is a JSON string, and a formatted
   * schedule, where it is already an array.
   *
   * @param array $schedule
   * @return string
   */
  public static function scheduleQuiesceMode($schedule)
  {
    if ((isset($schedule['action']) ? $schedule['action'] : '') !== 'backup') {
      return BackupManager::QUIESCE_NONE;
    }

    $config = isset($schedule['backup_config']) ? $schedule['backup_config'] : null;
    if (is_string($config)) {
      $config = json_decode($config, true);
    }

    // pg_dump never pauses or stops the container, so a late Postgres
    // backup is not a state change and catches up like quiesce 'none'.
    if (PostgresBackup::modeOf($config) === PostgresBackup::MODE_POSTGRES) {
      return BackupManager::QUIESCE_NONE;
    }

    return BackupManager::quiesceModeFor(
      is_array($config) && isset($config['quiesce']) ? $config['quiesce'] : null
    );
  }

  public function runDueSchedules()
  {
    $now = time();
    $due = $this->db->fetchAll(
      'SELECT * FROM schedules WHERE enabled = 1 AND next_run_at <= ?',
      [$now]
    );

    $results = [];
    $this->deferSwitchOffNotice = true;
    try {
      foreach ($due as $schedule) {
        if (!$this->claimSlot($schedule, $now)) {
          continue;
        }
        $lateBy = $now - (int) $schedule['next_run_at'];

        if (self::shouldSkipMissedRun($schedule['action'], $lateBy, self::scheduleQuiesceMode($schedule))) {
          $results[] = $this->skipSchedule($schedule, $lateBy);
          continue;
        }

        if ($schedule['action'] === 'update') {
          $results[] = $this->startDetached($schedule);
          continue;
        }

        $results[] = $this->executeSchedule($schedule['id']);
      }
    } catch (Throwable $e) {
      // The runner never gets these results, so send their notices here. A
      // switch-off was left to the tick's batch and would otherwise be lost.
      self::notifyTick($results);
      throw $e;
    } finally {
      $this->deferSwitchOffNotice = false;
    }

    return $results;
  }

  /**
   * Start a run in its own process, for an update, whose pull can take
   * minutes. The runner holds one lock for all schedules, so an inline pull
   * made every schedule due meanwhile late. The process records the run and
   * sends its own notification. See dfmLaunchScheduleRun().
   *
   * @param array $schedule The full schedules row
   * @return array A result with status 'started'
   */
  public function startDetached(array $schedule)
  {
    dfmLaunchScheduleRun((int) $schedule['id']);
    return [
      'success' => true,
      'schedule_id' => (int) $schedule['id'],
      'status' => 'started',
      'message' => 'Started in the background',
      'name' => $schedule['name'],
      'target_type' => $schedule['target_type'],
      'target_id' => $schedule['target_id'],
      'action' => $schedule['action'],
    ];
  }

  /**
   * Take this slot, or learn that another runner already took it.
   *
   * Moves next_run_at past the slot only if it still holds the value this
   * runner read. The Unraid API plugin runs schedules too, and around a
   * backend-mode switch or a restart both runners can find the same row due
   * in the same minute. The flock in run-schedules.php only keeps PHP from
   * racing itself, so without this compare-and-set both run the action.
   * executeSchedule() sets next_run_at again when the run finishes.
   *
   * This makes a slot run at most once. If the run fails after the claim and
   * before its history row, the slot is lost with no record, where before the
   * claim it was retried on the next tick. For a backup or a restart, a lost
   * run is the better failure than a doubled one.
   *
   * @param array $schedule The full schedules row, as read by the runner
   * @param int $now The runner's clock for this pass
   * @return bool True if this runner owns the slot
   */
  private function claimSlot(array $schedule, $now)
  {
    return $this->db->update(
      'schedules',
      ['next_run_at' => self::computeNextRun($schedule['cron_expression'], $now)],
      'id = ? AND enabled = 1 AND next_run_at = ?',
      [(int) $schedule['id'], (int) $schedule['next_run_at']]
    ) === 1;
  }

  /**
   * Record an overdue run as skipped and move it to its next slot.
   *
   * Mirrors the bookkeeping tail of executeSchedule(), minus the action.
   *
   * @param array $schedule The full schedules row
   * @param int $lateBySeconds How far past next_run_at the runner found it
   * @return array Result shaped like executeSchedule()'s, with status 'skipped'
   */
  private function skipSchedule(array $schedule, $lateBySeconds)
  {
    $id = (int) $schedule['id'];
    $now = time();
    $message = 'Skipped: ' . formatRunLateness($lateBySeconds) . ' past scheduled time';

    $this->db->insert('schedule_history', [
      'schedule_id' => $id,
      'started_at' => $now,
      'finished_at' => $now,
      'status' => 'skipped',
      'message' => $message,
    ]);

    $this->recordSkip($schedule, $id, $message, $now, $now);

    return [
      'success' => true,
      'schedule_id' => $id,
      'status' => 'skipped',
      'message' => $message,
      'late_by' => $lateBySeconds,
      'name' => $schedule['name'],
      'target_type' => $schedule['target_type'],
      'target_id' => $schedule['target_id'],
      'action' => $schedule['action'],
    ];
  }

  /**
   * The schedule row's side of a skipped run, shared by a late slot and a
   * missing container. Computed from now, never from the stale next_run_at.
   * Advancing from the missed slot would land on another past time, which
   * would be skipped again on the next tick, writing a history row every
   * minute forever.
   */
  private function recordSkip(array $schedule, $id, $message, $lastRunAt, $now)
  {
    $this->db->update('schedules', [
      'last_run_at' => $lastRunAt,
      'last_run_status' => 'skipped',
      'last_run_message' => $message,
      'next_run_at' => self::computeNextRun($schedule['cron_expression'], $now),
      'updated_at' => $now,
    ], 'id = ?', [$id]);
    $this->pruneHistory($id);
  }

  public function executeSchedule($id)
  {
    $schedule = $this->db->fetchOne('SELECT * FROM schedules WHERE id = ?', [$id]);
    if (!$schedule) {
      return ['success' => false, 'message' => 'Schedule not found'];
    }

    // The runner names the schedule and its target in a failure notification.
    $about = [
      'name' => $schedule['name'],
      'target_type' => $schedule['target_type'],
      'target_id' => $schedule['target_id'],
      'action' => $schedule['action'],
    ];

    // One run of a schedule at a time. The cron runner claims its slot
    // first, but a manual "Run now" is not tied to a slot. A click in the
    // minute the runner picks the schedule up ran the action twice at once.
    $lock = @fopen(sprintf(self::RUN_LOCK_PATTERN, (int) $id), 'c');
    if (!$lock) {
      // Not "busy". run-schedules.php stays silent on busy, so reporting a
      // lock file that cannot be opened that way would stop every scheduled
      // run with no notice. A plain failure is notified.
      return [
        'success' => false,
        'schedule_id' => $id,
        'message' => 'Cannot open the schedule lock file in /tmp',
      ] + $about;
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
      fclose($lock);
      return [
        'success' => false,
        'schedule_id' => $id,
        'status' => 'busy',
        'message' => 'This schedule is already running',
      ] + $about;
    }

    try {
      return $this->runSchedule($schedule, $id, $about);
    } finally {
      flock($lock, LOCK_UN);
      fclose($lock);
    }
  }

  /**
   * The body of executeSchedule(), run while it holds the schedule's lock.
   */
  private function runSchedule(array $schedule, $id, array $about)
  {
    $startedAt = time();
    $historyId = $this->db->insert('schedule_history', [
      'schedule_id' => $id,
      'started_at' => $startedAt,
      'status' => 'running',
    ]);

    try {
      // A container that is not in a successful Docker list can only fail
      // the action, every slot, until the sweep switches the schedule off.
      // Record a quiet skip instead (#62). A failed list falls through to
      // the action, which reports its own error as before.
      if ($this->targetIsMissing($schedule)) {
        return $this->finishMissingSkip($schedule, $id, $historyId, $startedAt, $about);
      }

      $result = $this->dispatchAction($schedule);
      $status = $result['success'] ? 'success' : 'error';
      $message = $result['message'] ?? '';

      $historyUpdate = [
        'finished_at' => time(),
        'status' => $status,
        'message' => $message,
      ];
      if (!empty($result['backup_file'])) {
        $historyUpdate['backup_file'] = $result['backup_file'];
        $historyUpdate['backup_size'] = $result['backup_size'] ?? 0;
      }

      $this->db->update('schedule_history', $historyUpdate, 'id = ?', [$historyId]);
      $switchedOff = $this->recordRun($schedule, $id, $status, $message, $startedAt);
      $this->pruneHistory($id);

      return ['success' => $result['success'], 'schedule_id' => $id, 'status' => $status, 'message' => $message]
        + ($switchedOff ? ['switched_off' => true] : []) + $about;
    } catch (Exception $e) {
      $this->db->update('schedule_history', [
        'finished_at' => time(),
        'status' => 'error',
        'message' => $e->getMessage(),
      ], 'id = ?', [$historyId]);
      $switchedOff = $this->recordRun($schedule, $id, 'error', $e->getMessage(), $startedAt);

      return ['success' => false, 'schedule_id' => $id, 'status' => 'error', 'message' => $e->getMessage()]
        + ($switchedOff ? ['switched_off' => true] : []) + $about;
    }
  }

  /**
   * Write the outcome of a run on the schedule row, count it toward the
   * failure streak and switch the schedule off on the third failure in a
   * row. Success resets the streak. Never switches a schedule on, so a
   * manual run cannot undo a switch-off. A failure counts whatever its
   * cause, a Docker outage included.
   *
   * @return bool True when this run switched the schedule off. Its notice
   *              says so and carries the error, so the result is marked
   *              `switched_off` and gets no failure notice. The notice is
   *              sent here, or by notifyTick() for a run from the runner.
   */
  private function recordRun(array $schedule, $id, $status, $message, $startedAt)
  {
    $update = [
      'last_run_at' => $startedAt,
      'last_run_status' => $status,
      'last_run_message' => $message,
      'next_run_at' => self::computeNextRun($schedule['cron_expression'], time()),
      'updated_at' => time(),
    ];

    $row = $this->db->fetchOne('SELECT enabled, consecutive_failures FROM schedules WHERE id = ?', [$id]);
    $disabled = false;
    if ($row) {
      $streak = $status === 'error' ? (int) $row['consecutive_failures'] + 1 : 0;
      $update['consecutive_failures'] = $streak;
      if ($streak >= self::MAX_CONSECUTIVE_FAILURES && (int) $row['enabled'] === 1) {
        $update['enabled'] = 0;
        $update['disabled_reason'] = self::DISABLED_REPEATED_FAILURES;
        $disabled = true;
      }
    }

    $this->db->update('schedules', $update, 'id = ?', [$id]);

    if ($disabled) {
      CronManager::ensureSchedulerCron($this->db);
      if (!$this->deferSwitchOffNotice) {
        $n = self::switchOffNotice($schedule['name'], $message);
        (self::$notifier ?? 'sendUnraidNotification')($n['subject'], $n['description'], 'warning', $n['event']);
      }
    }
    return $disabled;
  }


  private static function switchOffNotice($name, $message)
  {
    return [
      'event' => self::EVENT_DISABLED,
      'subject' => 'Schedule disabled',
      'description' => "Schedule '{$name}' was disabled after " . self::MAX_CONSECUTIVE_FAILURES
        . " failed runs in a row. Last error: {$message}",
    ];
  }

  /**
   * The notices for one runner tick, one per kind. Unraid names a notice file
   * from the second and the event, so notices sent in the same second
   * overwrite each other and only one survives. A kind with one schedule
   * keeps its own text. The plugin's twin is buildTickNotices() in
   * schedule-notifications.ts.
   *
   * Kinds, by scheduleResultKind(): 'failed' and 'switched_off' (importance
   * warning), 'skipped' (normal). A silent, busy, started or successful
   * result adds nothing.
   *
   * @param array[] $results runDueSchedules() results
   * @return array[] subject, description and importance, in kind order
   */
  public static function tickNotices(array $results)
  {
    $groups = ['failed' => [], 'switched_off' => [], 'skipped' => []];
    foreach ($results as $r) {
      $kind = scheduleResultKind($r);
      if ($kind !== null) {
        $groups[$kind][] = $r;
      }
    }
    $short = static function ($text) {
      $text = trim((string) $text);
      if ($text === '') {
        return 'Unknown error';
      }
      // mbstring is optional, as in ReleaseNotes::truncate().
      $mb = function_exists('mb_strlen');
      if (($mb ? mb_strlen($text, 'UTF-8') : strlen($text)) <= self::TICK_ERROR_LENGTH) {
        return $text;
      }
      return ($mb ? mb_substr($text, 0, self::TICK_ERROR_LENGTH, 'UTF-8') : substr($text, 0, self::TICK_ERROR_LENGTH)) . '...';
    };
    $notices = [];
    if (count($groups['failed']) === 1) {
      $n = buildScheduleFailureNotification($groups['failed'][0], $groups['failed'][0]['message'] ?? '');
      $notices[] = $n + ['importance' => 'warning', 'event' => self::EVENT_FAILED];
    } elseif (count($groups['failed']) > 1) {
      $notices[] = [
        'subject' => count($groups['failed']) . ' schedules failed',
        'description' => implode('; ', array_map(static function ($r) use ($short) {
          return scheduleLabel($r) . ': ' . $short($r['message'] ?? '');
        }, $groups['failed'])),
        'importance' => 'warning',
        'event' => self::EVENT_FAILED,
      ];
    }
    if (count($groups['switched_off']) === 1) {
      $r = $groups['switched_off'][0];
      $notices[] = self::switchOffNotice($r['name'] ?? '', $r['message'] ?? '') + ['importance' => 'warning'];
    } elseif (count($groups['switched_off']) > 1) {
      $notices[] = [
        'subject' => 'Schedules disabled',
        'description' => count($groups['switched_off']) . ' schedules were disabled after ' . self::MAX_CONSECUTIVE_FAILURES
          . ' failed runs in a row: ' . implode('; ', array_map(static function ($r) use ($short) {
            return scheduleLabel($r) . ' (last error: ' . $short($r['message'] ?? '') . ')';
          }, $groups['switched_off'])),
        'importance' => 'warning',
        'event' => self::EVENT_DISABLED,
      ];
    }
    if (count($groups['skipped']) === 1) {
      $r = $groups['skipped'][0];
      $notices[] = buildScheduleSkipNotification($r, $r['late_by'] ?? 0) + ['importance' => 'normal', 'event' => self::EVENT_SKIPPED];
    } elseif (count($groups['skipped']) > 1) {
      $notices[] = [
        'subject' => count($groups['skipped']) . ' schedules skipped',
        'description' => 'The schedule runner was not active when these came due: '
          . implode(', ', array_map(static function ($r) {
            return scheduleLabel($r) . ' (' . formatRunLateness($r['late_by'] ?? 0) . ' past its time)';
          }, $groups['skipped'])),
        'importance' => 'normal',
        'event' => self::EVENT_SKIPPED,
      ];
    }
    return $notices;
  }

  /**
   * Send one tick's notices. Automatic runs happen with nobody watching.
   * A manual "Run now" shows its result in the UI, and a detached update
   * run sends its own notice, so neither comes here.
   *
   * @param array[] $results runDueSchedules() results
   */
  public static function notifyTick(array $results)
  {
    foreach (self::tickNotices($results) as $n) {
      (self::$notifier ?? 'sendUnraidNotification')($n['subject'], $n['description'], $n['importance'], $n['event']);
      error_log('Schedule notice: ' . $n['subject'] . ' (' . $n['description'] . ')');
    }
  }

  /** True only when a successful Docker list shows a container schedule's target gone. */
  private function targetIsMissing(array $schedule)
  {
    if ($schedule['target_type'] !== 'container') {
      return false;
    }
    require_once __DIR__ . '/ScheduleOrphans.php';
    $names = ScheduleOrphans::liveNames($this->lister);
    return $names !== null && !in_array((string) $schedule['target_id'], $names, true);
  }

  /**
   * Record a run that found its container gone as 'skipped'. Quiet: the
   * result carries `silent`, which scheduleResultKind() honors. Neither
   * counts toward nor resets the failure streak.
   */
  private function finishMissingSkip(array $schedule, $id, $historyId, $startedAt, array $about)
  {
    $message = "Container '{$schedule['target_id']}' is missing";
    $now = time();
    $this->db->update('schedule_history', [
      'finished_at' => $now,
      'status' => 'skipped',
      'message' => $message,
    ], 'id = ?', [$historyId]);
    $this->recordSkip($schedule, $id, $message, $startedAt, $now);

    return ['success' => true, 'schedule_id' => $id, 'status' => 'skipped', 'message' => $message, 'silent' => true] + $about;
  }

  public function getHistory($scheduleId, $limit = 50)
  {
    return $this->db->fetchAll(
      'SELECT * FROM schedule_history WHERE schedule_id = ? ORDER BY started_at DESC LIMIT ?',
      [$scheduleId, $limit]
    );
  }

  private function pruneHistory($scheduleId, $keep = 200)
  {
    $cutoff = $this->db->fetchValue(
      'SELECT started_at FROM schedule_history WHERE schedule_id = ? ORDER BY started_at DESC LIMIT 1 OFFSET ?',
      [$scheduleId, $keep]
    );
    if ($cutoff) {
      $this->db->delete('schedule_history', 'schedule_id = ? AND started_at < ?', [$scheduleId, $cutoff]);
    }
  }

  protected function dispatchAction($schedule)
  {
    if ($schedule['action'] === 'backup') {
      return $this->executeBackup($schedule);
    }

    if ($schedule['target_type'] === 'container') {
      if ($schedule['action'] === 'update') {
        return $this->executeContainerUpdate($schedule['target_id']);
      }
      return $this->executeContainerAction($schedule['target_id'], $schedule['action']);
    }

    return $this->executeStackAction($schedule['target_id'], $schedule['action']);
  }

  /**
   * Maps a schedule action + current container state to the DockerClient
   * method that carries it out. Public static so it is unit-testable without
   * constructing ScheduleManager, which requires a live Database::getInstance().
   *
   * 'start' resumes a paused container instead of asking Docker to start an
   * already-running one (which is a no-op start would otherwise attempt).
   * 'resume' always unpauses, regardless of state — see executeContainerAction
   * for the no-op-when-not-paused special case.
   *
   * Returns the pre-existing DockerClient::unpauseContainer method name for
   * both 'start'-while-paused and 'resume' — that method itself is not
   * renamed, only the action identifiers that select it.
   */
  public static function resolveContainerMethod($action)
  {
    // 'start' needs no state: DockerClient::startContainer resumes a paused
    // container itself, so the rule lives in one place for every caller.
    switch ($action) {
      case 'start':
        return 'startContainer';
      case 'resume':
        return 'unpauseContainer';
      case 'stop':
        return 'stopContainer';
      case 'pause':
        return 'pauseContainer';
      case 'restart':
        return 'restartContainer';
      default:
        return null;
    }
  }

  private function executeContainerAction($containerName, $action)
  {
    $docker = new DockerClient();
    $containers = $docker->listContainers(true);

    $container = null;
    foreach ($containers as $c) {
      if ($c['name'] === $containerName) {
        $container = $c;
        break;
      }
    }

    if (!$container) {
      return ['success' => false, 'message' => "Container '{$containerName}' not found"];
    }

    $state = $container['state'] ?? '';
    $method = self::resolveContainerMethod($action);
    if ($method === null) {
      return ['success' => false, 'message' => "Unknown action: {$action}"];
    }

    // A resume schedule firing against an already-running container is not an
    // error; there's simply nothing to do.
    if ($action === 'resume' && $state !== 'paused') {
      return ['success' => true, 'message' => "{$containerName} is not paused; nothing to do"];
    }

    $id = $container['id'];
    $ok = $docker->$method($id);
    $verb = ucfirst($action);
    $msg = $ok ? "{$verb} succeeded for {$containerName}" : "{$verb} failed for {$containerName}: " . $docker->getLastError();
    return ['success' => $ok, 'message' => $msg];
  }

  /**
   * Update one container to the newest build of its image tag.
   *
   * Checks the tag against its registry, pulls it when the registry has a
   * newer build, then recreates the container when the tag now names a
   * different image than the one the container runs. The last test runs even
   * without a pull, because a manual pull or another container's update can
   * bring the tag up to date while this container still runs the old image.
   *
   * Recreates only this container, whatever post_pull_action says. The
   * GraphQL plugin's UpdatesService.updateContainer() is the same steps with
   * the same messages.
   */
  private function executeContainerUpdate($containerName)
  {
    $docker = new DockerClient();

    // Docker takes a name here. The name must match exactly, because Docker
    // also takes an ID prefix, and a name must never select another container.
    $inspect = $docker->inspectContainerRaw($containerName);
    if (!$inspect || ltrim((string) ($inspect['Name'] ?? ''), '/') !== $containerName) {
      return ['success' => false, 'message' => "Container '{$containerName}' not found"];
    }
    $containerId = (string) $inspect['Id'];

    // The tag the container was created from. The list's image is no good
    // here: once the tag moves to a newer build, Docker lists the container
    // under its image ID, and the name lookup falls back to any other tag.
    $image = (string) ($inspect['Config']['Image'] ?? '');
    if ($image === '' || strpos($image, 'sha256:') === 0) {
      return ['success' => false, 'message' => "Update check failed for {$containerName}: no image reference"];
    }

    logUpdate("SCHEDULE Update check for {$containerName} ({$image})");
    $check = checkAllImageUpdates($docker, $this->db, 'logUpdate', [$image], [$image => $image]);
    if (!isset($check['results'][$image])) {
      // Left out only when an exclude pattern matches. Success, so an hourly
      // schedule does not send a failure notice every hour.
      return ['success' => true, 'message' => "{$containerName} is excluded from update checks. Nothing to do"];
    }
    $result = $check['results'][$image];
    if (!empty($result['error'])) {
      return ['success' => false, 'message' => "Update check failed for {$containerName}: {$result['error']}"];
    }

    if (!empty($result['update_available'])) {
      if (!$docker->pullImage($image, function () {})) {
        $reason = $docker->getLastError();
        logUpdate("PULL FAIL {$image}" . ($reason !== '' ? ": {$reason}" : ''));
        $shown = $reason !== '' ? $reason : 'Pull failed';
        return ['success' => false, 'message' => "Pull failed for {$containerName}: {$shown}"];
      }
      logUpdate("PULL OK {$image}");
      try {
        recordImagePulled($docker, $this->db, $image, $docker->getLastPullDigest());
      } catch (\Throwable $e) {
        logUpdate("PULL WARN {$image}: DB update failed: " . $e->getMessage());
      }
      WebSocketPublisher::publish('updates', 'pulled', ['image' => $image]);
    }

    $latest = $docker->getImageInfo($image);
    $latestId = is_array($latest) ? ($latest['Id'] ?? '') : '';
    if ($latestId === '' || $latestId === ($inspect['Image'] ?? '')) {
      return ['success' => true, 'message' => "{$containerName} is up to date"];
    }

    $recreated = recreateOneContainer($docker, $containerName, $containerId);
    WebSocketPublisher::publish('container', 'updated');
    if (!$recreated['success']) {
      return ['success' => false, 'message' => "Update failed for {$containerName}: {$recreated['error']}"];
    }
    syncUnraidStatusAfterRecreateWithDependents($docker, $this->db, $image, $recreated['dependents']);
    $message = "Updated {$containerName} to the latest {$image}";
    foreach ($recreated['dependents'] as $dep) {
      $message .= $dep['success']
        ? ". Recreated {$dep['name']}, which joins it" . dependentImageNote($dep)
        : ($dep['id'] === '' ? '. ' . dependentFailureMessage($dep) : ". {$dep['name']}, which joins it, was not recreated: {$dep['error']}");
    }
    return ['success' => true, 'message' => $message];
  }

  private function executeStackAction($projectName, $action)
  {
    require_once __DIR__ . '/ComposeManager.php';
    $compose = new ComposeManager();

    switch ($action) {
      case 'start':
        $result = $compose->stackUp($projectName);
        break;
      case 'stop':
        $result = $compose->stackStop($projectName);
        break;
      case 'pause':
        return ['success' => false, 'message' => 'Pause is not supported for compose stacks'];
      case 'resume':
        return ['success' => false, 'message' => 'Resume is not supported for compose stacks'];
      case 'update':
        return ['success' => false, 'message' => 'Update is not supported for compose stacks'];
      case 'restart':
        $result = $compose->stackRestart($projectName);
        break;
      default:
        return ['success' => false, 'message' => "Unknown action: {$action}"];
    }

    $msg = $result['success']
      ? ucfirst($action) . " succeeded for stack {$projectName}"
      : ucfirst($action) . " failed for stack {$projectName}: " . ($result['output'] ?? '');
    return ['success' => $result['success'], 'message' => $msg];
  }

  private function executeBackup($schedule)
  {
    $config = json_decode($schedule['backup_config'], true);
    $backup = new BackupManager();
    $destination = is_array($config) && !empty($config['destination']) ? $config['destination'] : null;
    $retention = is_array($config) && !empty($config['retention_count']) ? (int) $config['retention_count'] : null;

    if (PostgresBackup::modeOf($config) === PostgresBackup::MODE_POSTGRES) {
      if (PostgresBackup::validateConfig($config, $schedule['target_type'], false) !== null) {
        return ['success' => false, 'message' => 'Invalid Postgres backup configuration'];
      }
      return $backup->backupPostgres(
        $schedule['target_type'],
        $schedule['target_id'],
        $config['postgres'],
        $destination,
        $retention
      );
    }

    if (!$config || empty($config['paths'])) {
      return ['success' => false, 'message' => 'Invalid backup configuration'];
    }

    // Coerced to one of three known strings. It never reaches a shell, but an
    // unknown value must mean "leave the container alone", not a fatal error
    // in the middle of a scheduled run.
    $quiesce = BackupManager::quiesceModeFor(isset($config['quiesce']) ? $config['quiesce'] : null);

    if ($schedule['target_type'] === 'container') {
      return $backup->backupContainer($schedule['target_id'], $config['paths'], $destination, $retention, $quiesce);
    }

    return $backup->backupStack($schedule['target_id'], $config['paths'], $destination, $retention, $quiesce);
  }

  private function formatSchedule($row)
  {
    $row['enabled'] = (bool) $row['enabled'];
    if ($row['backup_config']) {
      // The password is write-only. Every schedule the API returns comes
      // through here, so this is the one place it is removed.
      $row['backup_config'] = PostgresBackup::redactConfig(json_decode($row['backup_config'], true));
    }
    return $row;
  }

  // --- Cron Expression Parser ---

  public static function validateCronExpression($expr)
  {
    $parts = preg_split('/\s+/', trim($expr));
    if (count($parts) !== 5) {
      return false;
    }

    $ranges = [
      [0, 59],  // minute
      [0, 23],  // hour
      [1, 31],  // day of month
      [1, 12],  // month
      [0, 7],   // day of week (0 and 7 = Sunday)
    ];

    for ($i = 0; $i < 5; $i++) {
      if (!self::validateCronField($parts[$i], $ranges[$i][0], $ranges[$i][1])) {
        return false;
      }
    }

    return true;
  }

  private static function validateCronField($field, $min, $max)
  {
    $segments = explode(',', $field);
    foreach ($segments as $segment) {
      if (!self::validateCronSegment($segment, $min, $max)) {
        return false;
      }
    }
    return true;
  }

  private static function validateCronSegment($segment, $min, $max)
  {
    // step: */N or range/N
    if (strpos($segment, '/') !== false) {
      $parts = explode('/', $segment, 2);
      if (!is_numeric($parts[1]) || (int) $parts[1] < 1) {
        return false;
      }
      $segment = $parts[0];
      if ($segment === '*') {
        return true;
      }
    }

    // wildcard
    if ($segment === '*') {
      return true;
    }

    // range: N-M
    if (strpos($segment, '-') !== false) {
      $parts = explode('-', $segment, 2);
      if (!is_numeric($parts[0]) || !is_numeric($parts[1])) {
        return false;
      }
      $lo = (int) $parts[0];
      $hi = (int) $parts[1];
      return $lo >= $min && $hi <= $max && $lo <= $hi;
    }

    // single number
    if (is_numeric($segment)) {
      $val = (int) $segment;
      return $val >= $min && $val <= $max;
    }

    return false;
  }

  public static function computeNextRun($cronExpr, $afterTimestamp = null)
  {
    if ($afterTimestamp === null) {
      $afterTimestamp = time();
    }

    $parts = preg_split('/\s+/', trim($cronExpr));
    if (count($parts) !== 5) {
      return null;
    }

    // Start from the next minute
    $t = $afterTimestamp - ($afterTimestamp % 60) + 60;

    // Search up to 366 days
    $limit = $t + 366 * 86400;

    while ($t < $limit) {
      $mon = (int) date('n', $t);
      if (!self::cronFieldMatches($parts[3], $mon)) {
        // Skip to 1st of next month at 00:00
        $t = mktime(0, 0, 0, $mon + 1, 1, (int) date('Y', $t));
        continue;
      }

      $dom = (int) date('j', $t);
      $dow = (int) date('w', $t);
      if (!self::cronFieldMatches($parts[2], $dom) || !self::cronFieldMatches($parts[4], $dow, true)) {
        // Skip to next day at 00:00
        $t = mktime(0, 0, 0, $mon, $dom + 1, (int) date('Y', $t));
        continue;
      }

      $h = (int) date('G', $t);
      if (!self::cronFieldMatches($parts[1], $h)) {
        // Skip to next hour
        $t = mktime($h + 1, 0, 0, $mon, $dom, (int) date('Y', $t));
        continue;
      }

      $m = (int) date('i', $t);
      if (self::cronFieldMatches($parts[0], $m)) {
        return $t;
      }

      $t += 60;
    }

    return null;
  }

  private static function cronFieldMatches($field, $value, $isDow = false)
  {
    $segments = explode(',', $field);
    foreach ($segments as $segment) {
      if (self::cronSegmentMatches($segment, $value, $isDow)) {
        return true;
      }
    }
    return false;
  }

  private static function cronSegmentMatches($segment, $value, $isDow = false)
  {
    $step = 1;
    if (strpos($segment, '/') !== false) {
      list($segment, $step) = explode('/', $segment, 2);
      $step = (int) $step;
    }

    if ($segment === '*') {
      return $step === 1 ? true : ($value % $step === 0);
    }

    if (strpos($segment, '-') !== false) {
      list($lo, $hi) = explode('-', $segment, 2);
      $lo = (int) $lo;
      $hi = (int) $hi;
      if ($value < $lo || $value > $hi) {
        return false;
      }
      return ($value - $lo) % $step === 0;
    }

    $target = (int) $segment;
    // 7 = Sunday in some cron implementations
    if ($isDow && $target === 7) {
      $target = 0;
    }
    // N/S is shorthand for N-<field max>/S: "0/3" in the minute field means
    // 0, 3, 6, ... 57, not minute 0 only. $value never exceeds the field max,
    // so the upper bound needs no check.
    if ($step !== 1) {
      return $value >= $target && ($value - $target) % $step === 0;
    }
    return $value === $target;
  }
}
