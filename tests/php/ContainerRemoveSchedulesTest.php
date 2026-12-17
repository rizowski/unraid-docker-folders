<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/FolderManager.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ScheduleManager.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/**
 * Issue #62: removing a container through the plugin must also remove the
 * schedules that target it. api/containers.php's remove action calls
 * FolderManager::removeContainerByName, so that is the seam.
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

    private function schedule(string $type, string $target, string $action = 'restart'): int
    {
        return (int) $this->db->insert('schedules', [
            'name' => "{$type}:{$target}:{$action}",
            'target_type' => $type,
            'target_id' => $target,
            'action' => $action,
            'cron_expression' => '0 3 * * *',
            'enabled' => 1,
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

    #[Test]
    public function removingAContainerRemovesEveryScheduleTargetingIt(): void
    {
        $this->schedule('container', 'test-app', 'restart');
        $this->schedule('container', 'test-app', 'backup');

        $this->folders->removeContainerByName('test-app');

        $left = (int) $this->db->fetchValue("SELECT COUNT(*) FROM schedules WHERE target_type = 'container' AND target_id = 'test-app'");
        $this->assertSame(0, $left, "expected 0 schedules, got $left");
    }

    #[Test]
    public function aStackScheduleWithTheSameNameIsKept(): void
    {
        $this->schedule('stack', 'test-app');

        $this->folders->removeContainerByName('test-app');

        $this->assertSame(['stack:test-app'], $this->targets());
    }

    #[Test]
    public function anotherContainersSchedulesAreKept(): void
    {
        $this->schedule('container', 'nginx');
        $this->schedule('container', 'test-app');

        $this->folders->removeContainerByName('test-app');

        $this->assertContains('container:nginx', $this->targets());
    }

    #[Test]
    public function historyGoesWithTheScheduleAndNoBackupFileIsTouched(): void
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

        $this->folders->removeContainerByName('test-app');

        $rows = $this->db->fetchAll('SELECT schedule_id FROM schedule_history');
        $this->assertContains($keep, array_map(fn($r) => (int) $r['schedule_id'], $rows));
        $this->assertFileExists($archive);
        unlink($archive);
        rmdir($dir);
    }
}
