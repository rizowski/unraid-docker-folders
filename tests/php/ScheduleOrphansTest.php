<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ScheduleOrphans.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/CronManager.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/** ScheduleOrphans against an in-memory database and an injected Docker list. */
final class ScheduleOrphansTest extends TestCase
{
    private const MIGRATIONS_DIR = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/migrations';

    private Database $db;

    protected function setUp(): void
    {
        $ref = new ReflectionClass(Database::class);
        $this->db = $ref->newInstanceWithoutConstructor();
        $prop = $ref->getProperty('db');
        $prop->setAccessible(true);
        $sqlite = new SQLite3(':memory:');
        $sqlite->exec('PRAGMA foreign_keys = ON');
        $prop->setValue($this->db, $sqlite);
        $files = glob(self::MIGRATIONS_DIR . '/*.sql');
        sort($files);
        foreach ($files as $file) {
            $this->db->exec(file_get_contents($file));
        }
        $instance = $ref->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, $this->db);
    }

    protected function tearDown(): void
    {
        $instance = (new ReflectionClass(Database::class))->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, null);
    }

    private function schedule(string $type, string $target, int $enabled = 1, array $extra = []): int
    {
        return (int) $this->db->insert('schedules', $extra + [
            'name' => "$type:$target",
            'target_type' => $type,
            'target_id' => $target,
            'action' => 'restart',
            'cron_expression' => '0 3 * * *',
            'enabled' => $enabled,
            'next_run_at' => 1000,
            'created_at' => 0,
            'updated_at' => 0,
        ]);
    }

    /** A raw Docker list entry; state does not matter to the check. */
    private static function listed(string ...$names): array
    {
        return array_map(static fn($n) => ['Id' => md5($n), 'Names' => ['/' . $n], 'State' => 'exited'], $names);
    }

    private function ids(array $orphans): array
    {
        return array_map(static fn($o) => $o['target_id'], $orphans);
    }

    #[Test]
    public function aScheduleForAContainerDockerNoLongerListsIsAnOrphan(): void
    {
        $this->schedule('container', 'test-app');
        $this->schedule('container', 'nginx');

        $r = ScheduleOrphans::listOrphans(fn() => self::listed('nginx'));

        $this->assertTrue($r['docker_available']);
        $this->assertSame(['test-app'], $this->ids($r['orphans']));
    }

    #[Test]
    public function aStoppedContainerIsNotAnOrphan(): void
    {
        $this->schedule('container', 'test-app');
        $r = ScheduleOrphans::listOrphans(fn() => self::listed('test-app'));
        $this->assertSame([], $r['orphans']);
    }

    #[Test]
    public function aRecreatedContainerWithANewIdIsNotAnOrphan(): void
    {
        $this->schedule('container', 'test-app');
        $list = [['Id' => 'brand-new-id', 'Names' => ['/test-app'], 'State' => 'running']];
        $this->assertSame([], ScheduleOrphans::listOrphans(fn() => $list)['orphans']);
    }

    #[Test]
    public function aFailedDockerListReportsNothingAndDeletesNothing(): void
    {
        $id = $this->schedule('container', 'test-app');

        $r = ScheduleOrphans::listOrphans(fn() => null);
        $this->assertFalse($r['docker_available']);
        $this->assertSame([], $r['orphans']);

        $d = ScheduleOrphans::removeOrphans([$id], fn() => null);
        $this->assertSame(0, $d['deleted']);
        $this->assertSame(1, (int) $this->db->fetchValue('SELECT COUNT(*) FROM schedules'));
    }

    #[Test]
    public function anEmptyButSuccessfulListMakesEveryContainerScheduleAnOrphan(): void
    {
        $this->schedule('container', 'test-app');
        $r = ScheduleOrphans::listOrphans(fn() => []);
        $this->assertSame(['test-app'], $this->ids($r['orphans']));
    }

    #[Test]
    public function stackSchedulesAreNeverOrphans(): void
    {
        $this->schedule('stack', 'gone-stack');
        $this->assertSame([], ScheduleOrphans::listOrphans(fn() => [])['orphans']);
    }

    #[Test]
    public function removeDeletesOnlyThoseStillOrphanedAtDeleteTime(): void
    {
        $gone = $this->schedule('container', 'test-app');
        $back = $this->schedule('container', 'nginx');
        $stack = $this->schedule('stack', 'gone-stack');

        // The caller saw nginx as an orphan earlier, but it has come back.
        $r = ScheduleOrphans::removeOrphans([$gone, $back, $stack], fn() => self::listed('nginx'));

        $this->assertSame(1, $r['deleted']);
        $this->assertSame(2, $r['skipped']);
        $left = array_map(static fn($x) => (int) $x['id'], $this->db->fetchAll('SELECT id FROM schedules ORDER BY id'));
        $this->assertSame([$back, $stack], $left);
    }

    // ---- the sweep disables and re-enables (#62) ----

    private const FIXTURE = __DIR__ . '/../../packages/unraid-api-plugin-docker-folders/src/schedules/__tests__/orphan-sweep.fixture.json';

    /** The cases shared with the plugin's orphan-sweep.spec.ts. */
    public static function sweepCases(): array
    {
        $fixture = json_decode((string) file_get_contents(self::FIXTURE), true);
        $out = [];
        foreach ($fixture['cases'] as $case) {
            $out[$case['name']] = [$case];
        }
        return $out;
    }

    #[Test]
    public function theWindowMatchesTheFixture(): void
    {
        $fixture = json_decode((string) file_get_contents(self::FIXTURE), true);
        $this->assertSame($fixture['disableAfterSeconds'], ScheduleOrphans::DISABLE_AFTER_SECONDS);
        $this->assertSame($fixture['minSweeps'], ScheduleOrphans::MIN_SWEEPS);
    }

    #[Test]
    #[\PHPUnit\Framework\Attributes\DataProvider('sweepCases')]
    public function planSweepMatchesTheSharedFixture(array $case): void
    {
        $plan = ScheduleOrphans::planSweep($case['now'], $case['rows'], $case['names'], $case['reenable'] ?? false);
        $this->assertSame($case['updates'], $plan['updates']);
        $this->assertSame($case['disable'], $plan['disable']);
        $this->assertSame($case['enable'], $plan['enable']);
    }

    private function setReenable(bool $on): void
    {
        $this->db->exec("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('schedules_reenable_on_return', '" . ($on ? '1' : '0') . "', 0)");
    }

    private function sweepAt(int $now, ?array $list): array
    {
        return ScheduleOrphans::sweep($now, fn() => $list);
    }

    private function row(int $id): array
    {
        return $this->db->fetchOne('SELECT * FROM schedules WHERE id = ?', [$id]);
    }

    private function idList(array $rows): array
    {
        return array_map(fn($r) => (int) $r['id'], $rows);
    }

    #[Test]
    public function aContainerGoneTenMinutesOverTwoSweepsIsDisabledOnceAndNothingIsDeleted(): void
    {
        $id = $this->schedule('container', 'test-app');
        $other = $this->schedule('container', 'nginx');
        $stack = $this->schedule('stack', 'test-app');

        $r = $this->sweepAt(1000000, self::listed('nginx'));
        $this->assertSame([], $r['disabled']);
        $r = $this->sweepAt(1000300, self::listed('nginx'));
        $this->assertSame([], $r['disabled'], 'under ten minutes');
        $this->assertSame(1, (int) $this->row($id)['enabled']);

        $r = $this->sweepAt(1000600, self::listed('nginx'));
        $this->assertSame([$id], $this->idList($r['disabled']));
        $notice = ScheduleOrphans::disabledNotice($r['disabled'][0]);
        $this->assertSame(
            "Schedule 'container:test-app' was disabled because container 'test-app' no longer exists. It stays disabled until you turn it back on.",
            $notice['description']
        );
        $this->assertStringContainsString(
            'It turns back on if the container returns.',
            ScheduleOrphans::disabledNotice($r['disabled'][0], true)['description']
        );
        $s = $this->row($id);
        $this->assertSame(0, (int) $s['enabled']);
        $this->assertSame('container_missing', $s['disabled_reason']);

        // Not disabled, and so not announced, a second time.
        $r = $this->sweepAt(1000900, self::listed('nginx'));
        $this->assertSame([], $r['disabled']);
        $this->assertSame([$id, $other, $stack], $this->idList($this->db->fetchAll('SELECT id FROM schedules ORDER BY id')));
        $this->assertSame(1, (int) $this->row($other)['enabled']);
        $this->assertSame(1, (int) $this->row($stack)['enabled'], 'a stack schedule is never touched');
    }

    #[Test]
    public function oneSightingIsNeverEnough(): void
    {
        $id = $this->schedule('container', 'test-app', 1, ['missing_since' => 1000000, 'missing_sweeps' => 0]);
        $r = $this->sweepAt(1090000, []);
        $this->assertSame([], $r['disabled']);
        $this->assertSame(1, (int) $this->row($id)['enabled']);
    }

    #[Test]
    public function aScheduleTheUserSwitchedOffIsNeverTouchedOrTurnedOn(): void
    {
        $id = $this->schedule('container', 'test-app', 0, ['missing_since' => 1000000, 'missing_sweeps' => 5]);

        $r = $this->sweepAt(1090000, []);
        $this->assertSame([], $r['disabled']);
        $this->assertNull($this->row($id)['disabled_reason']);

        $r = $this->sweepAt(1090600, self::listed('test-app'));
        $this->assertSame([], $r['enabled']);
        $this->assertSame(0, (int) $this->row($id)['enabled']);
    }

    #[Test]
    public function aNameThatReturnsTurnsTheScheduleBackOnFromNowWhenTheSettingIsOn(): void
    {
        $this->setReenable(true);
        $id = $this->schedule('container', 'test-app', 1, ['next_run_at' => 1000]);
        $this->sweepAt(1000000, []);
        $this->sweepAt(1000600, []);
        $this->assertSame('container_missing', $this->row($id)['disabled_reason']);

        $now = 1700000000;
        $r = $this->sweepAt($now, self::listed('test-app'));

        $this->assertSame([$id], $this->idList($r['enabled']));
        $s = $this->row($id);
        $this->assertSame(1, (int) $s['enabled']);
        $this->assertNull($s['disabled_reason']);
        $this->assertNull($s['missing_since']);
        $this->assertSame(0, (int) $s['missing_sweeps']);
        $this->assertSame(ScheduleManager::computeNextRun('0 3 * * *', $now), (int) $s['next_run_at']);
        $this->assertGreaterThan($now, (int) $s['next_run_at'], 'no catch-up run');

        // Once only.
        $this->assertSame([], $this->sweepAt($now + 300, self::listed('test-app'))['enabled']);
    }

    #[Test]
    public function aScheduleDisabledForFailuresIsNeverTurnedBackOn(): void
    {
        $id = $this->schedule('container', 'test-app', 0, ['disabled_reason' => 'repeated_failures']);
        $r = $this->sweepAt(1000000, self::listed('test-app'));
        $this->assertSame([], $r['enabled']);
        $s = $this->row($id);
        $this->assertSame(0, (int) $s['enabled']);
        $this->assertSame('repeated_failures', $s['disabled_reason']);
    }

    #[Test]
    public function aFailedListChangesNothing(): void
    {
        $gone = $this->schedule('container', 'test-app', 1, ['missing_since' => 1000000, 'missing_sweeps' => 11]);
        $off = $this->schedule('container', 'nginx', 0, ['disabled_reason' => 'container_missing']);
        $before = [$this->row($gone), $this->row($off)];

        $r = $this->sweepAt(2000000, null);

        $this->assertSame(['disabled' => [], 'enabled' => [], 'reenable' => false], $r);
        $this->assertSame($before, [$this->row($gone), $this->row($off)]);
    }

    #[Test]
    public function aStoppedContainerIsNeverDisabled(): void
    {
        $id = $this->schedule('container', 'test-app');
        $this->sweepAt(1000000, self::listed('test-app'));
        $this->sweepAt(1001000, self::listed('test-app'));
        $s = $this->row($id);
        $this->assertSame(1, (int) $s['enabled']);
        $this->assertNull($s['missing_since']);
    }

    #[Test]
    public function aNameThatReturnsBeforeTheDisableIsKept(): void
    {
        $id = $this->schedule('container', 'test-app', 1, ['missing_since' => 1000000, 'missing_sweeps' => 1]);
        $calls = 0;
        // Gone on the first read, back on the re-check right before disabling.
        $r = ScheduleOrphans::sweep(1000600, function () use (&$calls) {
            return ++$calls === 1 ? [] : self::listed('test-app');
        });

        $this->assertSame(2, $calls, 'the re-check must run');
        $this->assertSame([], $r['disabled']);
        $this->assertSame(1, (int) $this->row($id)['enabled']);
    }

    #[Test]
    public function aScheduleRetargetedDuringTheSweepIsNotDisabled(): void
    {
        $id = $this->schedule('container', 'test-app', 1, ['missing_since' => 1000000, 'missing_sweeps' => 1]);
        $calls = 0;
        // The user points the schedule at nginx between the two reads.
        $r = ScheduleOrphans::sweep(1000600, function () use (&$calls, $id) {
            if (++$calls === 2) {
                $this->db->update('schedules', ['target_id' => 'nginx'], 'id = ?', [$id]);
            }
            return self::listed('nginx');
        });

        $this->assertSame(2, $calls);
        $this->assertSame([], $r['disabled']);
        $this->assertSame(1, (int) $this->row($id)['enabled']);
    }

    #[Test]
    public function aContainerLeftAtItsRecreatingNameIsNotAnOrphan(): void
    {
        $this->schedule('container', 'test-app');
        $list = [['Id' => 'old', 'Names' => ['/test-app-recreating-1700000000'], 'State' => 'exited']];
        $this->assertSame([], ScheduleOrphans::listOrphans(fn() => $list)['orphans']);
        $this->assertContains('test-app', ScheduleOrphans::namesFrom($list));
    }

    #[Test]
    public function aRecreateSeenOnceNeverDisablesAnything(): void
    {
        $id = $this->schedule('container', 'test-app', 1, ['missing_since' => 1000000, 'missing_sweeps' => 1]);
        // New id, same name: one sighting resets the window.
        $this->sweepAt(1090000, [['Id' => 'new-id', 'Names' => ['/test-app'], 'State' => 'running']]);
        $s = $this->row($id);
        $this->assertSame(1, (int) $s['enabled']);
        $this->assertNull($s['missing_since']);
    }

    #[Test]
    public function retargetingAScheduleStartsTheWindowOverAndClearsTheReason(): void
    {
        $id = $this->schedule('container', 'test-app', 0, ['missing_since' => 1000000, 'missing_sweeps' => 1, 'disabled_reason' => 'container_missing']);

        (new ScheduleManager())->updateSchedule($id, ['name' => 'renamed']);
        $s = $this->row($id);
        $this->assertSame(1000000, (int) $s['missing_since'], 'an edit that keeps the target keeps the window');
        $this->assertSame('container_missing', $s['disabled_reason']);

        (new ScheduleManager())->updateSchedule($id, ['target_id' => 'new-app']);
        $s = $this->row($id);
        $this->assertNull($s['missing_since']);
        $this->assertSame(0, (int) $s['missing_sweeps']);
        $this->assertNull($s['disabled_reason']);
    }

    #[Test]
    public function anEditThatKeepsEnabledOffKeepsTheReasonSoTheScheduleStillComesBack(): void
    {
        $id = $this->schedule('container', 'test-app', 0, ['disabled_reason' => 'container_missing']);

        // The edit form always sends enabled, here unchanged.
        (new ScheduleManager())->updateSchedule($id, ['name' => 'renamed', 'enabled' => false]);

        $this->assertSame('container_missing', $this->row($id)['disabled_reason']);
        $this->setReenable(true);
        $this->assertSame([$id], array_map(
            static fn($r) => (int) $r['id'],
            $this->sweepAt(1000000, self::listed('test-app'))['enabled']
        ), 'turned back on when the container returns');
    }

    #[Test]
    public function aUserEditThatSwitchesItOnClearsTheReason(): void
    {
        $id = $this->schedule('container', 'test-app', 0, ['disabled_reason' => 'container_missing', 'consecutive_failures' => 2]);

        (new ScheduleManager())->updateSchedule($id, ['enabled' => true]);

        $s = $this->row($id);
        $this->assertNull($s['disabled_reason']);
        $this->assertSame(0, (int) $s['consecutive_failures']);
        $this->assertSame(1, (int) $s['enabled']);
    }

    #[Test]
    public function toggleAndBulkClearTheReasonOnlyOnARealChange(): void
    {
        $a = $this->schedule('container', 'test-app', 0, ['disabled_reason' => 'container_missing']);
        $b = $this->schedule('container', 'nginx', 0, ['disabled_reason' => 'repeated_failures', 'consecutive_failures' => 3]);
        (new ScheduleManager())->toggleSchedule($a, false);
        (new ScheduleManager())->bulkSetEnabled([['id' => $b, 'enabled' => false]]);
        $this->assertSame('container_missing', $this->row($a)['disabled_reason']);
        $this->assertSame('repeated_failures', $this->row($b)['disabled_reason']);
        $this->assertSame(0, (int) $this->row($b)['consecutive_failures'], 'every edit resets the streak');

        (new ScheduleManager())->toggleSchedule($a, true);
        (new ScheduleManager())->bulkSetEnabled([['id' => $b, 'enabled' => true]]);
        $this->assertNull($this->row($a)['disabled_reason']);
        $this->assertNull($this->row($b)['disabled_reason']);
        $this->assertSame(0, (int) $this->row($b)['consecutive_failures']);
    }

    #[Test]
    public function theOrphanListReportsTheReason(): void
    {
        $this->schedule('container', 'test-app', 0, ['disabled_reason' => 'container_missing']);
        $r = ScheduleOrphans::listOrphans(fn() => []);
        $this->assertSame('container_missing', $r['orphans'][0]['disabled_reason']);
    }

    #[Test]
    public function aReturnedContainerKeepsItsScheduleOffByDefaultAndTurnsItOnWithTheSetting(): void
    {
        $id = $this->schedule('container', 'test-app', 0, ['disabled_reason' => 'container_missing']);
        $r = $this->sweepAt(1000000, self::listed('test-app'));
        $this->assertSame([], $r['enabled']);
        $s = $this->row($id);
        $this->assertSame(0, (int) $s['enabled']);
        $this->assertSame('container_missing', $s['disabled_reason']);

        $this->setReenable(true);
        $r = $this->sweepAt(1000300, self::listed('test-app'));
        $this->assertSame([$id], $this->idList($r['enabled']));
        $s = $this->row($id);
        $this->assertSame(1, (int) $s['enabled']);
        $this->assertNull($s['disabled_reason']);
    }

    #[Test]
    public function severalSchedulesInOneSweepMakeOneNoticePerKindNamingAllOfThem(): void
    {
        $rows = [
            ['name' => 'a', 'target_id' => 'x'],
            ['name' => 'b', 'target_id' => 'y'],
            ['name' => 'c', 'target_id' => 'z'],
        ];
        $notices = ScheduleOrphans::sweepNotices($rows, [], false);
        $this->assertCount(1, $notices);
        $this->assertStringContainsString('3 schedules were disabled', $notices[0]['description']);
        foreach (['a (x)', 'b (y)', 'c (z)'] as $part) {
            $this->assertStringContainsString($part, $notices[0]['description']);
        }
        $this->assertStringContainsString('stay disabled until you turn them back on', $notices[0]['description']);

        $back = ScheduleOrphans::sweepNotices([], $rows, true);
        $this->assertCount(1, $back);
        $this->assertStringContainsString('3 schedules were turned back on', $back[0]['description']);
        $this->assertStringContainsString('c (z)', $back[0]['description']);

        $one = ScheduleOrphans::sweepNotices([$rows[0]], [], true);
        $this->assertSame('Schedule disabled', $one[0]['subject']);
        $this->assertSame([], ScheduleOrphans::sweepNotices([], [], true));
    }

    #[Test]
    public function theRunnerCronStaysForMissingSchedulesOnlyWhenTheySwitchBackOn(): void
    {
        $source = file_get_contents(__DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/CronManager.php');
        $this->assertStringContainsString("'schedules_reenable_on_return'", $source);
    }

    #[Test]
    public function settingsEndpointAndPageKnowTheReenableSetting(): void
    {
        $dir = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern';
        $api = file_get_contents($dir . '/api/settings.php');
        $this->assertStringContainsString("'schedules_reenable_on_return',\n    'memory_percent_basis'", $api);
        $this->assertMatchesRegularExpression("/\\\$checkboxKeys = \\[[^\\]]*'schedules_reenable_on_return'/", $api);
        $page = file_get_contents($dir . '/DockerFolders.page');
        $this->assertStringContainsString("(\$settings['schedules_reenable_on_return'] ?? '0') === '1'", $page);
        $this->assertStringContainsString("saveSetting('schedules_reenable_on_return'", $page);
    }

    #[Test]
    public function turningTheSettingOnLaterTurnsBackOnSchedulesWhoseContainerIsAlreadyBack(): void
    {
        $gone = $this->schedule('container', 'test-app');
        $stopped = $this->schedule('container', 'stopped-app');
        $recreating = $this->schedule('container', 'swapped');
        $user = $this->schedule('container', 'user-off');
        $failing = $this->schedule('container', 'flaky');
        $stack = $this->schedule('stack', 'some-stack');
        $this->db->update('schedules', ['enabled' => 0, 'disabled_reason' => 'container_missing'], 'id IN (?, ?, ?)', [$gone, $stopped, $recreating]);
        $this->db->update('schedules', ['enabled' => 0, 'disabled_reason' => null], 'id = ?', [$user]);
        $this->db->update('schedules', ['enabled' => 0, 'disabled_reason' => 'repeated_failures'], 'id = ?', [$failing]);
        // Every container is already back, with the setting still off.
        $list = [
            ['Names' => ['/test-app'], 'State' => 'running'],
            ['Names' => ['/stopped-app'], 'State' => 'exited'],
            ['Names' => ['/swapped-recreating-1700000000'], 'State' => 'running'],
            ['Names' => ['/user-off'], 'State' => 'running'],
            ['Names' => ['/flaky'], 'State' => 'running'],
        ];

        $this->setReenable(false);
        $off = $this->sweepAt(1_700_000_000, $list);
        $this->assertSame([], $off['enabled']);
        $this->assertSame(0, (int) $this->row($gone)['enabled']);

        // The user turns the setting on later. The next sweep turns them on.
        $this->setReenable(true);
        $on = $this->sweepAt(1_700_000_300, $list);
        $this->assertEqualsCanonicalizing([$gone, $stopped, $recreating], $this->idList($on['enabled']));
        foreach ([$gone, $stopped, $recreating] as $id) {
            $r = $this->row($id);
            $this->assertSame(1, (int) $r['enabled']);
            $this->assertNull($r['disabled_reason']);
        }
        $this->assertSame(0, (int) $this->row($user)['enabled']);
        $this->assertNull($this->row($user)['disabled_reason']);
        $this->assertSame('repeated_failures', $this->row($failing)['disabled_reason']);
        $this->assertSame(0, (int) $this->row($failing)['enabled']);
        $this->assertSame(1, (int) $this->row($stack)['enabled']);
    }

    #[Test]
    public function theDisabledAndEnabledSweepNoticesHaveDifferentEvents(): void
    {
        $rows = [['name' => 'a', 'target_id' => 'a']];
        $events = array_column(ScheduleOrphans::sweepNotices($rows, $rows, true), 'event');
        $this->assertSame(['Docker Folders schedule container missing', 'Docker Folders schedule enabled'], $events);
    }
}
