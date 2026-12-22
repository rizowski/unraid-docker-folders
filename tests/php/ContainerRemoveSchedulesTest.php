<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/FolderManager.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ScheduleManager.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/**
 * Issue #62: removing a container through the plugin must stop its schedules
 * from failing. api/containers.php's remove action calls
 * ScheduleManager::handleRemovedContainer: without `delete_schedules` the
 * enabled schedules are disabled (and come back with the container), with it
 * they are deleted.
 */
final class ContainerRemoveSchedulesTest extends TestCase
{
    private const MIGRATIONS_DIR = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/migrations';

    private Database $db;
    private FolderManager $folders;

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

        $this->folders = new FolderManager($this->db);
    }

    protected function tearDown(): void
    {
        $instance = (new ReflectionClass(Database::class))->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, null);
    }

    private function schedule(string $type, string $target, string $action = 'restart', int $enabled = 1): int
    {
        return (int) $this->db->insert('schedules', [
            'name' => "{$type}:{$target}:{$action}",
            'target_type' => $type,
            'target_id' => $target,
            'action' => $action,
            'cron_expression' => '0 3 * * *',
            'enabled' => $enabled,
            'next_run_at' => 1000,
            'created_at' => 0,
            'updated_at' => 0,
        ]);
    }

    private function targets(): array
    {
        return array_map(
            fn($r) => $r['target_type'] . ':' . $r['target_id'],
            $this->db->fetchAll('SELECT target_type, target_id FROM schedules ORDER BY id')
        );
    }

    private function remove(string $name, bool $delete): int
    {
        $this->folders->removeContainerByName($name);
        return (new ScheduleManager())->handleRemovedContainer($name, $delete);
    }

    private function state(int $id): array
    {
        return $this->db->fetchOne('SELECT enabled, disabled_reason FROM schedules WHERE id = ?', [$id]);
    }

    #[Test]
    public function removingWithoutTheFlagDisablesTheEnabledSchedulesAtOnce(): void
    {
        $a = $this->schedule('container', 'test-app', 'restart');
        $b = $this->schedule('container', 'test-app', 'backup');
        $userOff = $this->schedule('container', 'test-app', 'stop', 0);

        $this->assertSame(2, $this->remove('test-app', false));

        $this->assertSame(['enabled' => 0, 'disabled_reason' => 'container_missing'], $this->state($a));
        $this->assertSame(['enabled' => 0, 'disabled_reason' => 'container_missing'], $this->state($b));
        $this->assertSame(['enabled' => 0, 'disabled_reason' => null], $this->state($userOff), 'a schedule the user switched off is not touched');
    }

    #[Test]
    public function removingWithTheFlagDeletesEveryScheduleTargetingIt(): void
    {
        $this->schedule('container', 'test-app', 'restart');
        $this->schedule('container', 'test-app', 'backup');

        $this->assertSame(2, $this->remove('test-app', true));

        $left = (int) $this->db->fetchValue("SELECT COUNT(*) FROM schedules WHERE target_type = 'container' AND target_id = 'test-app'");
        $this->assertSame(0, $left);
    }

    #[Test]
    public function aRemovedContainersScheduleDoesNotErrorEverySlot(): void
    {
        // The #62 regression: the schedule used to stay enabled and fail on
        // every run for a container that no longer exists.
        $id = $this->schedule('container', 'test-app');
        $this->remove('test-app', false);
        $due = $this->db->fetchAll('SELECT id FROM schedules WHERE enabled = 1 AND next_run_at <= ?', [PHP_INT_MAX]);
        $this->assertSame([], $due);
    }

    #[Test]
    public function stackSchedulesAndOtherContainersAreKeptEitherWay(): void
    {
        $stack = $this->schedule('stack', 'test-app');
        $other = $this->schedule('container', 'nginx');

        $this->remove('test-app', false);
        $this->remove('test-app', true);

        $this->assertSame(['enabled' => 1, 'disabled_reason' => null], $this->state($stack));
        $this->assertSame(['enabled' => 1, 'disabled_reason' => null], $this->state($other));
    }

    #[Test]
    public function historyGoesWithADeletedScheduleAndNoBackupFileIsTouched(): void
    {
        $dir = sys_get_temp_dir() . '/dfm-remove-' . uniqid();
        mkdir($dir);
        $archive = $dir . '/test-app.2026.tar.gz';
        file_put_contents($archive, 'x');

        $keep = $this->schedule('container', 'nginx');
        $id = $this->schedule('container', 'test-app', 'backup');
        foreach ([$id, $keep] as $sid) {
            $this->db->insert('schedule_history', [
                'schedule_id' => $sid,
                'started_at' => 1,
                'status' => 'success',
                'backup_file' => $archive,
            ]);
        }

        $this->remove('test-app', true);

        $rows = $this->db->fetchAll('SELECT schedule_id FROM schedule_history');
        $this->assertSame([$keep], array_map(fn($r) => (int) $r['schedule_id'], $rows));
        $this->assertFileExists($archive);
        unlink($archive);
        rmdir($dir);
    }
}
