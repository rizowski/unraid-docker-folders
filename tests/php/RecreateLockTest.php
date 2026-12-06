<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php';

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/**
 * Two recreates must not overlap (issue #49): one global flock file.
 */
final class RecreateLockTest extends TestCase
{
    private string $dir;

    protected function setUp(): void
    {
        $this->dir = sys_get_temp_dir() . '/dfm-lock-test-' . bin2hex(random_bytes(4));
        mkdir($this->dir);
    }

    protected function tearDown(): void
    {
        foreach (glob($this->dir . '/*') ?: [] as $f) {
            unlink($f);
        }
        rmdir($this->dir);
    }

    #[Test]
    public function acquires_and_releases(): void
    {
        $path = $this->dir . '/x.lock';
        $held = acquireRecreateLock($path);
        fclose($held);
        fclose(acquireRecreateLock($path, null, 0.2)); // free again after release
        $this->addToAssertionCount(1);
    }

    #[Test]
    public function a_busy_lock_reports_waiting_then_gives_up_in_whole_seconds(): void
    {
        $path = $this->dir . '/x.lock';
        $held = acquireRecreateLock($path);
        $beats = [];
        try {
            acquireRecreateLock($path, function ($secs) use (&$beats) {
                $beats[] = $secs;
            }, 0.4, 0.1, 20000);
            $this->fail('expected a timeout');
        } catch (\RuntimeException $e) {
            $this->assertSame('Gave up after 0s waiting for another update to finish', $e->getMessage());
        }
        // Told at once, then again on each heartbeat: the stream is never silent for long.
        $this->assertGreaterThanOrEqual(3, count($beats));
        fclose($held);
    }

    #[Test]
    public function a_second_holder_waits_until_the_first_returns(): void
    {
        $outcome = null;
        withRecreateLock(function () use (&$outcome) {
            try {
                withRecreateLock(fn() => 'ran', null, $this->dir, 0.3);
                $outcome = 'ran';
            } catch (\RuntimeException $e) {
                $outcome = 'blocked';
            }
        }, null, $this->dir);
        $this->assertSame('blocked', $outcome);
        $this->assertSame('ran', withRecreateLock(fn() => 'ran', null, $this->dir, 0.3));
    }

    #[Test]
    public function releases_the_lock_when_the_callback_throws(): void
    {
        try {
            withRecreateLock(function () {
                throw new \LogicException('boom');
            }, null, $this->dir);
        } catch (\LogicException $e) {
        }
        $this->assertSame('ran', withRecreateLock(fn() => 'ran', null, $this->dir, 0.3));
    }
}
