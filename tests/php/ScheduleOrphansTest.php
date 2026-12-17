<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ScheduleOrphans.php';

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

    private function schedule(string $type, string $target): int
    {
        return (int) $this->db->insert('schedules', [
            'name' => "$type:$target",
            'target_type' => $type,
            'target_id' => $target,
            'action' => 'restart',
            'cron_expression' => '0 3 * * *',
            'enabled' => 1,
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
}
