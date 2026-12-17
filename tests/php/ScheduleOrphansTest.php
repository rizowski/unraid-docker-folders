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

    private function schedule(string $type, string $target, int $enabled = 1): int
    {
        return (int) $this->db->insert('schedules', [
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

    // ---- automatic removal (#62) ----

    /** The cases shared with the plugin's orphan-sweep.spec.ts. */
    public static function sweepCases(): array
    {
        $path = __DIR__ . '/../../packages/unraid-api-plugin-docker-folders/src/schedules/__tests__/orphan-sweep.fixture.json';
        $fixture = json_decode((string) file_get_contents($path), true);
        $out = [];
        foreach ($fixture['cases'] as $case) {
            $out[$case['name']] = [$case];
        }
        return $out;
    }

    #[Test]
    public function theRemovalWindowMatchesTheFixture(): void
    {
        $path = __DIR__ . '/../../packages/unraid-api-plugin-docker-folders/src/schedules/__tests__/orphan-sweep.fixture.json';
        $fixture = json_decode((string) file_get_contents($path), true);
        $this->assertSame($fixture['removeAfterSeconds'], ScheduleOrphans::REMOVE_AFTER_SECONDS);
    }

    #[Test]
    #[\PHPUnit\Framework\Attributes\DataProvider('sweepCases')]
    public function planSweepMatchesTheSharedFixture(array $case): void
    {
        $plan = ScheduleOrphans::planSweep($case['now'], $case['rows'], $case['names']);
        $this->assertSame($case['updates'], $plan['updates']);
        $this->assertSame($case['delete'], $plan['delete']);
    }

    private function sweepAt(int $now, ?array $list): array
    {
        return ScheduleOrphans::sweep($now, fn() => $list);
    }

    private function state(int $id): array
    {
        return $this->db->fetchOne('SELECT missing_since, missing_sweeps FROM schedules WHERE id = ?', [$id]);
    }

    /** Mark a schedule as seen gone since $since on $sweeps sweeps. */
    private function missing(int $id, int $since, int $sweeps): void
    {
        $this->db->update('schedules', ['missing_since' => $since, 'missing_sweeps' => $sweeps], 'id = ?', [$id]);
    }

    #[Test]
    public function aContainerGoneForADayOverEnoughSweepsIsDeletedAndReported(): void
    {
        $id = $this->schedule('container', 'test-app');
        $other = $this->schedule('container', 'nginx');
        $stack = $this->schedule('stack', 'test-app');

        $this->assertSame([], $this->sweepAt(1000000, self::listed('nginx')));
        $this->assertSame([], $this->sweepAt(1050000, self::listed('nginx')));
        $this->assertSame(1000000, (int) $this->state($id)['missing_since']);
        $this->assertSame(2, (int) $this->state($id)['missing_sweeps']);

        // Two sightings a day apart are not enough on their own.
        $this->assertSame([], $this->sweepAt(1086400, self::listed('nginx')));
        $this->assertSame(3, (int) $this->state($id)['missing_sweeps']);
        $this->missing($id, 1000000, ScheduleOrphans::MIN_SWEEPS - 1);

        $deleted = $this->sweepAt(1086400, self::listed('nginx'));

        $this->assertSame([$id], array_map(fn($r) => (int) $r['id'], $deleted));
        $notice = ScheduleOrphans::removalNotice($deleted[0]);
        $this->assertStringContainsString("'test-app' no longer exists", $notice['description']);
        $this->assertStringContainsString("test-app", $notice['description']);
        $left = array_map(fn($r) => (int) $r['id'], $this->db->fetchAll('SELECT id FROM schedules ORDER BY id'));
        $this->assertSame([$other, $stack], $left);
    }

    #[Test]
    public function aFailedListDoesNotMoveTheWindow(): void
    {
        $id = $this->schedule('container', 'test-app');
        $this->sweepAt(1000000, []);
        $before = $this->state($id);

        $this->assertSame([], $this->sweepAt(2000000, null));

        $this->assertSame($before, $this->state($id));
    }

    #[Test]
    public function aNameThatReturnsResetsTheWindow(): void
    {
        $id = $this->schedule('container', 'test-app');
        $this->sweepAt(1000000, []);
        $this->sweepAt(1050000, self::listed('test-app'));

        $s = $this->state($id);
        $this->assertNull($s['missing_since']);
        $this->assertSame(0, (int) $s['missing_sweeps']);
    }

    #[Test]
    public function aNameThatReturnsBeforeTheDeleteIsKept(): void
    {
        $id = $this->schedule('container', 'test-app');
        $this->missing($id, 1000000, ScheduleOrphans::MIN_SWEEPS - 1);
        $calls = 0;
        // Gone on the first read, back on the re-check right before deleting.
        $deleted = ScheduleOrphans::sweep(1086400, function () use (&$calls) {
            return ++$calls === 1 ? [] : self::listed('test-app');
        });

        $this->assertSame(2, $calls, 'the re-check must run');
        $this->assertSame([], $deleted);
        $this->assertSame(1, (int) $this->db->fetchValue('SELECT COUNT(*) FROM schedules WHERE id = ?', [$id]));
    }

    #[Test]
    public function aScheduleRetargetedDuringTheSweepIsNotDeleted(): void
    {
        $id = $this->schedule('container', 'test-app');
        $this->missing($id, 1000000, ScheduleOrphans::MIN_SWEEPS - 1);
        $calls = 0;
        // The user points the schedule at nginx between the two reads.
        $deleted = ScheduleOrphans::sweep(1086400, function () use (&$calls, $id) {
            if (++$calls === 2) {
                $this->db->update('schedules', ['target_id' => 'nginx'], 'id = ?', [$id]);
            }
            return self::listed('nginx');
        });

        $this->assertSame(2, $calls);
        $this->assertSame([], $deleted);
        $this->assertSame('nginx', $this->db->fetchValue('SELECT target_id FROM schedules WHERE id = ?', [$id]));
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
    public function retargetingAScheduleStartsTheWindowOver(): void
    {
        // Disabled, so the cron rebuild in updateSchedule has nothing to write.
        $id = $this->schedule('container', 'test-app', 0);
        $this->missing($id, 1000000, ScheduleOrphans::MIN_SWEEPS - 1);

        (new ScheduleManager())->updateSchedule($id, ['name' => 'renamed']);
        $this->assertSame(1000000, (int) $this->state($id)['missing_since'], 'an edit that keeps the target keeps the window');

        (new ScheduleManager())->updateSchedule($id, ['target_id' => 'new-app']);
        $s = $this->state($id);
        $this->assertNull($s['missing_since']);
        $this->assertSame(0, (int) $s['missing_sweeps']);
        $this->assertSame([], $this->sweepAt(1086400, []), 'the next sweep only starts a new window');
    }

    #[Test]
    public function aStoppedContainerIsNeverTracked(): void
    {
        $id = $this->schedule('container', 'test-app');
        $this->sweepAt(1000000, self::listed('test-app'));
        $this->assertNull($this->state($id)['missing_since']);
    }

    #[Test]
    public function theOrphanListShowsWhenARemovalIsDue(): void
    {
        $this->schedule('container', 'test-app');
        $this->sweepAt(1000000, []);
        $r = ScheduleOrphans::listOrphans(fn() => []);
        $this->assertSame(1000000 + ScheduleOrphans::REMOVE_AFTER_SECONDS, $r['orphans'][0]['remove_at']);
    }
}
