<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ScheduleManager.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/CronManager.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/** The run-time safety nets (#62): a quiet skip for a missing container and the failure streak. */
final class ScheduleRunSafetyTest extends TestCase
{
    private const MIGRATIONS_DIR = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/migrations';

    private Database $db;
    /** @var array[] */
    private array $notices = [];

    protected function setUp(): void
    {
        $ref = new ReflectionClass(Database::class);
        $this->db = $ref->newInstanceWithoutConstructor();
        $sqlite = new SQLite3(':memory:');
        $sqlite->exec('PRAGMA foreign_keys = ON');
        $prop = $ref->getProperty('db');
        $prop->setAccessible(true);
        $prop->setValue($this->db, $sqlite);
        $files = glob(self::MIGRATIONS_DIR . '/*.sql');
        sort($files);
        foreach ($files as $file) {
            $this->db->exec(file_get_contents($file));
        }
        $instance = $ref->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, $this->db);

        $this->notices = [];
        ScheduleManager::$notifier = function ($subject, $description) {
            $this->notices[] = [$subject, $description];
        };
    }

    protected function tearDown(): void
    {
        ScheduleManager::$notifier = null;
        $instance = (new ReflectionClass(Database::class))->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, null);
    }

    private function schedule(string $target = 'test-app', array $extra = []): int
    {
        return (int) $this->db->insert('schedules', $extra + [
            'name' => 'nightly',
            'target_type' => 'container',
            'target_id' => $target,
            'action' => 'restart',
            'cron_expression' => '0 3 * * *',
            'enabled' => 1,
            'next_run_at' => 1000,
            'created_at' => 0,
            'updated_at' => 0,
        ]);
    }

    private function row(int $id): array
    {
        return $this->db->fetchOne('SELECT * FROM schedules WHERE id = ?', [$id]);
    }

    /** A manager whose action returns the next scripted outcome and whose Docker lists $names. */
    private function manager(array $outcomes, ?array $names = ['test-app']): ScheduleManager
    {
        $lister = static fn() => $names === null ? null : array_map(static fn($n) => ['Id' => md5($n), 'Names' => ['/' . $n]], $names);
        return new class ($lister, $outcomes) extends ScheduleManager {
            public array $outcomes;
            public function __construct($lister, array $outcomes)
            {
                parent::__construct($lister);
                $this->outcomes = $outcomes;
            }
            protected function dispatchAction($schedule)
            {
                $next = array_shift($this->outcomes);
                if ($next instanceof Throwable) {
                    throw $next;
                }
                return ['success' => $next, 'message' => $next ? 'ok' : 'boom'];
            }
        };
    }

    #[Test]
    public function aRunForAMissingContainerIsSkippedQuietlyAndKeepsTheStreak(): void
    {
        $id = $this->schedule('test-app', ['consecutive_failures' => 2]);

        $result = $this->manager([true], ['nginx'])->executeSchedule($id);

        $this->assertSame('skipped', $result['status']);
        $this->assertTrue($result['silent']);
        $s = $this->row($id);
        $this->assertSame('skipped', $s['last_run_status']);
        $this->assertSame("Container 'test-app' is missing", $s['last_run_message']);
        $this->assertSame(2, (int) $s['consecutive_failures']);
        $this->assertSame(1, (int) $s['enabled']);
        $this->assertSame([], $this->notices);
        $h = $this->db->fetchOne('SELECT status, message FROM schedule_history WHERE schedule_id = ?', [$id]);
        $this->assertSame('skipped', $h['status']);
    }

    #[Test]
    public function aFailedDockerListStillRunsTheActionAndItsFailureCounts(): void
    {
        $id = $this->schedule();
        $this->manager([false])->executeSchedule($id);
        // A Docker outage is a failure like any other: the third in a row
        // switches the schedule off.
        $manager = $this->manager([false, false], null);
        $this->assertSame('error', $manager->executeSchedule($id)['status']);
        $s = $this->row($id);
        $this->assertSame(2, (int) $s['consecutive_failures']);
        $this->assertSame(1, (int) $s['enabled']);

        $this->assertSame('error', $manager->executeSchedule($id)['status']);
        $s = $this->row($id);
        $this->assertSame(3, (int) $s['consecutive_failures']);
        $this->assertSame(0, (int) $s['enabled']);
        $this->assertSame('repeated_failures', $s['disabled_reason']);
    }

    #[Test]
    public function aStackScheduleIsNotCheckedAgainstTheContainerList(): void
    {
        $id = $this->schedule('some-stack', ['target_type' => 'stack']);
        $result = $this->manager([true], [])->executeSchedule($id);
        $this->assertSame('success', $result['status']);
    }

    #[Test]
    public function theThirdFailureInARowDisablesTheScheduleAndNotifiesOnce(): void
    {
        $id = $this->schedule();
        $m = $this->manager([false, false, false, false]);

        $m->executeSchedule($id);
        $m->executeSchedule($id);
        $this->assertSame(1, (int) $this->row($id)['enabled'], 'two failures keep it on');
        $this->assertSame([], $this->notices);

        $third = $m->executeSchedule($id);
        $s = $this->row($id);
        $this->assertSame(0, (int) $s['enabled']);
        $this->assertSame('repeated_failures', $s['disabled_reason']);
        $this->assertSame(3, (int) $s['consecutive_failures']);
        // notifyScheduleResult() sends no failure notice for it, which would
        // overwrite this one in the same second.
        $this->assertTrue($third['switched_off']);
        $this->assertCount(1, $this->notices);
        $this->assertSame(
            "Schedule 'nightly' was disabled after 3 failed runs in a row. Last error: boom",
            $this->notices[0][1]
        );

        // A manual run that fails again does not announce a second time.
        $this->assertArrayNotHasKey('switched_off', $m->executeSchedule($id));
        $this->assertCount(1, $this->notices);
    }

    #[Test]
    public function aSuccessBetweenFailuresResetsTheStreak(): void
    {
        $id = $this->schedule();
        $m = $this->manager([false, false, true, false, false]);
        for ($i = 0; $i < 5; $i++) {
            $m->executeSchedule($id);
        }
        $s = $this->row($id);
        $this->assertSame(1, (int) $s['enabled']);
        $this->assertSame(2, (int) $s['consecutive_failures']);
        $this->assertSame([], $this->notices);
    }

    #[Test]
    public function aThrownActionCountsAsAFailure(): void
    {
        $id = $this->schedule();
        $this->manager([new Exception('crash')])->executeSchedule($id);
        $this->assertSame(1, (int) $this->row($id)['consecutive_failures']);
    }

    #[Test]
    public function aSkippedRunNeitherCountsNorResets(): void
    {
        $id = $this->schedule();
        $m = $this->manager([false, false, false]);
        $m->executeSchedule($id);
        $m->executeSchedule($id);
        $this->manager([true], ['nginx'])->executeSchedule($id); // skipped: container missing
        $this->assertSame(2, (int) $this->row($id)['consecutive_failures']);
        $m->executeSchedule($id);
        $this->assertSame(0, (int) $this->row($id)['enabled'], 'the streak survived the skip');
    }

    #[Test]
    public function aManualRunNeverTurnsADisabledScheduleBackOn(): void
    {
        $id = $this->schedule('test-app', ['enabled' => 0, 'disabled_reason' => 'repeated_failures', 'consecutive_failures' => 3]);
        $this->manager([true])->executeSchedule($id);
        $s = $this->row($id);
        $this->assertSame(0, (int) $s['enabled']);
        $this->assertSame('repeated_failures', $s['disabled_reason']);
        $this->assertSame(0, (int) $s['consecutive_failures']);
    }

    #[Test]
    public function turningItBackOnClearsTheReasonAndTheStreak(): void
    {
        $id = $this->schedule('test-app', ['enabled' => 0, 'disabled_reason' => 'repeated_failures', 'consecutive_failures' => 3]);
        (new ScheduleManager())->updateSchedule($id, ['enabled' => true]);
        $s = $this->row($id);
        $this->assertSame(1, (int) $s['enabled']);
        $this->assertNull($s['disabled_reason']);
        $this->assertSame(0, (int) $s['consecutive_failures']);
    }

    #[Test]
    public function aMissingContainerRunRecordsNoFailureForTheRunner(): void
    {
        $id = $this->schedule();
        $result = $this->manager([true], [])->executeSchedule($id);
        // notifyScheduleResult() returns early for a quiet skip.
        $this->assertNotEmpty($result['silent']);
    }

    #[Test]
    public function anyEditResetsTheStreakButOnlyARealSwitchOrRetargetClearsTheMissingMark(): void
    {
        $id = $this->schedule('test-app', ['enabled' => 0, 'disabled_reason' => 'container_missing', 'consecutive_failures' => 2]);
        $manager = new ScheduleManager();
        $manager->updateSchedule($id, ['name' => 'renamed', 'enabled' => false]);
        $s = $this->row($id);
        $this->assertSame(0, (int) $s['consecutive_failures']);
        $this->assertSame('container_missing', $s['disabled_reason']);

        $this->db->update('schedules', ['consecutive_failures' => 2], 'id = ?', [$id]);
        $manager->toggleSchedule($id, false);
        $s = $this->row($id);
        $this->assertSame(0, (int) $s['consecutive_failures']);
        $this->assertSame('container_missing', $s['disabled_reason']);

        $this->db->update('schedules', ['consecutive_failures' => 2], 'id = ?', [$id]);
        $manager->bulkSetEnabled([['id' => $id, 'enabled' => false]]);
        $this->assertSame(0, (int) $this->row($id)['consecutive_failures']);

        $manager->updateSchedule($id, ['target_id' => 'other']);
        $this->assertNull($this->row($id)['disabled_reason']);
    }

    #[Test]
    public function aPinnedBulkDisableClearsTheMissingMarkOfAScheduleAlreadyOff(): void
    {
        $id = $this->schedule('test-app', ['enabled' => 0, 'disabled_reason' => 'container_missing']);
        $other = $this->schedule('test-app', ['enabled' => 0, 'disabled_reason' => 'container_missing']);
        (new ScheduleManager())->bulkSetEnabled([
            ['id' => $id, 'enabled' => false, 'pin' => true],
            ['id' => $other, 'enabled' => false],
        ]);
        $this->assertSame(0, (int) $this->row($id)['enabled']);
        $this->assertNull($this->row($id)['disabled_reason']);
        $this->assertSame('container_missing', $this->row($other)['disabled_reason']);
    }

    // ---- one notice per kind per runner tick ----

    /** A due schedule: next_run_at just passed, so the runner runs it rather than skipping it as late. */
    private function dueSchedule(string $name, array $extra = []): int
    {
        return $this->schedule('test-app', $extra + ['name' => $name, 'next_run_at' => time() - 5]);
    }

    #[Test]
    public function twoFailuresInOneTickSendOneNoticeNamingBoth(): void
    {
        $this->dueSchedule('alpha');
        $this->dueSchedule('beta');
        $m = $this->manager([false, false]);

        $results = $m->runDueSchedules();
        $this->assertSame([], $this->notices, 'the run itself sends nothing');
        ScheduleManager::notifyTick($results);

        $this->assertCount(1, $this->notices);
        $this->assertSame('2 schedules failed', $this->notices[0][0]);
        $this->assertStringContainsString('alpha: boom', $this->notices[0][1]);
        $this->assertStringContainsString('beta: boom', $this->notices[0][1]);
    }

    #[Test]
    public function aSingleFailureKeepsItsOwnNotice(): void
    {
        $this->dueSchedule('alpha');
        ScheduleManager::notifyTick($this->manager([false])->runDueSchedules());
        $this->assertCount(1, $this->notices);
        $this->assertSame('Schedule failed: alpha', $this->notices[0][0]);
    }

    #[Test]
    public function schedulesSwitchedOffInOneTickJoinTheTickBatchAndAreNotAlsoReportedAsFailures(): void
    {
        $this->dueSchedule('alpha', ['consecutive_failures' => 2]);
        $this->dueSchedule('beta', ['consecutive_failures' => 2]);
        $this->dueSchedule('gamma');
        $results = $this->manager([false, false, false])->runDueSchedules();

        $this->assertSame([], $this->notices, 'a switch-off in the tick is not sent from the run');
        ScheduleManager::notifyTick($results);

        $subjects = array_column($this->notices, 0);
        $this->assertSame(['Schedule failed: gamma', 'Schedules disabled'], $subjects);
        $this->assertStringContainsString('2 schedules were disabled after 3 failed runs in a row', $this->notices[1][1]);
        $this->assertStringContainsString('alpha (last error: boom)', $this->notices[1][1]);
        $this->assertStringContainsString('beta (last error: boom)', $this->notices[1][1]);
    }

    #[Test]
    public function aSingleSwitchOffInATickReadsAsItDidBefore(): void
    {
        $this->dueSchedule('alpha', ['consecutive_failures' => 2]);
        ScheduleManager::notifyTick($this->manager([false])->runDueSchedules());
        $this->assertSame([['Schedule disabled', "Schedule 'alpha' was disabled after 3 failed runs in a row. Last error: boom"]], $this->notices);
    }

    #[Test]
    public function aSwitchOffIsStillSentWhenALaterScheduleInTheTickThrows(): void
    {
        $this->dueSchedule('alpha', ['consecutive_failures' => 2]);
        $this->dueSchedule('beta');
        $m = $this->manager([false, new Error('fatal')]);

        try {
            $m->runDueSchedules();
            $this->fail('the Error should reach the runner');
        } catch (Error $e) {
            $this->assertSame('fatal', $e->getMessage());
        }

        $this->assertSame([['Schedule disabled', "Schedule 'alpha' was disabled after 3 failed runs in a row. Last error: boom"]], $this->notices);
    }

    #[Test]
    public function aLongErrorIsCutByCharactersNotBytes(): void
    {
        $about = ['target_type' => 'container', 'target_id' => 'c', 'action' => 'restart', 'success' => false, 'status' => 'error'];
        $notices = ScheduleManager::tickNotices([
            ['message' => str_repeat('é', 150), 'name' => 'a'] + $about,
            ['message' => 'bad', 'name' => 'b'] + $about,
        ]);
        $this->assertStringContainsString('a: ' . str_repeat('é', ScheduleManager::TICK_ERROR_LENGTH) . '...;', $notices[0]['description']);
    }

    #[Test]
    public function aManualRunStillSendsItsOwnSwitchOffNotice(): void
    {
        $id = $this->schedule('test-app', ['consecutive_failures' => 2]);
        $this->manager([false])->executeSchedule($id);
        $this->assertCount(1, $this->notices);
        $this->assertSame('Schedule disabled', $this->notices[0][0]);
    }

    #[Test]
    public function silentBusyStartedAndSuccessfulResultsAddNothingToATick(): void
    {
        $about = ['name' => 'x', 'target_type' => 'container', 'target_id' => 'c', 'action' => 'restart'];
        $results = [
            ['success' => true, 'status' => 'skipped', 'silent' => true] + $about,
            ['success' => false, 'status' => 'busy'] + $about,
            ['success' => true, 'status' => 'started'] + $about,
            ['success' => true, 'status' => 'success'] + $about,
        ];
        $this->assertSame([], ScheduleManager::tickNotices($results));
    }

    #[Test]
    public function severalSkipsInOneTickSendOneNoticeAndLongErrorsAreCut(): void
    {
        $about = ['target_type' => 'container', 'target_id' => 'c', 'action' => 'restart'];
        $results = [
            ['success' => true, 'status' => 'skipped', 'late_by' => 400, 'name' => 'one'] + $about,
            ['success' => true, 'status' => 'skipped', 'late_by' => 4000, 'name' => 'two'] + $about,
            ['success' => false, 'status' => 'error', 'message' => str_repeat('e', 300), 'name' => 'three'] + $about,
            ['success' => false, 'status' => 'error', 'message' => 'bad', 'name' => 'four'] + $about,
        ];
        $notices = ScheduleManager::tickNotices($results);
        $this->assertSame(['2 schedules failed', '2 schedules skipped'], array_column($notices, 'subject'));
        $this->assertSame(['warning', 'normal'], array_column($notices, 'importance'));
        $this->assertStringContainsString('one (6m past its time), two (1h 6m past its time)', $notices[1]['description']);
        $this->assertStringContainsString(str_repeat('e', ScheduleManager::TICK_ERROR_LENGTH) . '...;', $notices[0]['description']);
        $this->assertStringNotContainsString(str_repeat('e', ScheduleManager::TICK_ERROR_LENGTH + 1), $notices[0]['description']);
    }

    #[Test]
    public function aFailedAndASwitchedOffResultSendTwoNoticesWithDifferentEvents(): void
    {
        $about = ['target_type' => 'container', 'target_id' => 'c', 'action' => 'restart'];
        $notices = ScheduleManager::tickNotices([
            ['success' => false, 'status' => 'error', 'message' => 'boom', 'name' => 'a'] + $about,
            ['success' => false, 'status' => 'error', 'message' => 'boom', 'name' => 'b', 'switched_off' => true] + $about,
            ['success' => true, 'status' => 'skipped', 'late_by' => 400, 'name' => 'c'] + $about,
        ]);
        $this->assertSame(
            ['Docker Folders schedule failed', 'Docker Folders schedule disabled', 'Docker Folders schedule skipped'],
            array_column($notices, 'event')
        );
        $this->assertCount(3, array_unique(array_column($notices, 'event')));
    }
}
