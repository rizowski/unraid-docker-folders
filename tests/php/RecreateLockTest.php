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

    /**
     * Fairness needs two real processes: one that holds the lock, releases and
     * retakes it at once (as pull.php does between two containers), and one
     * that queued while it was held. The holder is a child too, because a
     * child spawned while this process held the lock would inherit it.
     */
    #[Test]
    public function a_waiter_gets_the_lock_before_a_holder_that_retakes_it_at_once(): void
    {
        $path = $this->dir . '/x.lock';
        $config = realpath(__DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php');
        $holder = 'require_once $argv[1]; $h = acquireRecreateLock($argv[2], null, 20, 15, 20000);'
            . ' echo "held\n"; fgets(STDIN); fclose($h);'
            . ' $h = acquireRecreateLock($argv[2], null, 20, 15, 20000); echo microtime(true); fclose($h);';
        $waiter = 'require_once $argv[1]; $h = acquireRecreateLock($argv[2], null, 20, 15, 20000); echo microtime(true); fclose($h);';
        $spec = [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']];
        $h = proc_open([PHP_BINARY, '-r', $holder, $config, $path], $spec, $hp);
        $this->assertSame("held\n", fgets($hp[1]));
        $w = proc_open([PHP_BINARY, '-r', $waiter, $config, $path], $spec, $wp);
        try {
            $deadline = microtime(true) + 10;
            while (!glob($path . '.q.*') && microtime(true) < $deadline) {
                usleep(10000);
            }
            $this->assertNotEmpty(glob($path . '.q.*'), 'the waiter queued');
            fwrite($hp[0], "go\n");
            fflush($hp[0]);
            $retook = (float) stream_get_contents($hp[1]);
            $waiterGot = (float) stream_get_contents($wp[1]);
        } finally {
            proc_close($h);
            proc_close($w);
        }
        $this->assertGreaterThan(0.0, $waiterGot, 'the waiter got the lock');
        $this->assertGreaterThan(0.0, $retook, 'the holder got it again');
        $this->assertLessThan($retook, $waiterGot, 'the waiter took its turn before the retake');
    }
}
