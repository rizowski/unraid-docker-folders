<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ProcessRunner.php';

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/**
 * ProcessRunner, the shared run-with-a-deadline loop behind
 * ComposeManager::execCommand and DockerClient::runComposeConfig.
 */
final class ProcessRunnerTest extends TestCase
{
    #[Test]
    public function it_returns_stdout_stderr_and_the_exit_code(): void
    {
        $r = ProcessRunner::run('echo out; echo err >&2; exit 3', 10);
        $this->assertSame("out\n", $r['stdout']);
        $this->assertSame("err\n", $r['stderr']);
        $this->assertSame(3, $r['exit_code']);
        $this->assertFalse($r['timed_out']);
    }

    #[Test]
    public function it_takes_an_argv_array_without_a_shell(): void
    {
        $r = ProcessRunner::run(['echo', 'a;b'], 10);
        $this->assertSame("a;b\n", $r['stdout']);
        $this->assertSame(0, $r['exit_code']);
    }

    #[Test]
    public function it_does_not_hang_when_stderr_fills_its_pipe(): void
    {
        $r = ProcessRunner::run('head -c 300000 /dev/zero | tr "\0" x >&2; echo done', 20);
        $this->assertSame("done\n", $r['stdout']);
        $this->assertSame(300000, strlen($r['stderr']));
    }

    #[Test]
    public function it_discards_stderr_on_request(): void
    {
        $r = ProcessRunner::run('echo out; echo err >&2', 10, false);
        $this->assertSame("out\n", $r['stdout']);
        $this->assertSame('', $r['stderr']);
    }

    #[Test]
    public function it_reports_a_missing_binary_through_the_exit_code(): void
    {
        $r = ProcessRunner::run(['/nonexistent/binary-xyz'], 10);
        $this->assertTrue($r === null || $r['exit_code'] !== 0);
    }

    #[Test]
    public function it_stops_a_process_that_outlives_the_deadline(): void
    {
        $start = microtime(true);
        $r = ProcessRunner::run(['sleep', '30'], 1);
        $this->assertTrue($r['timed_out']);
        $this->assertSame(-1, $r['exit_code']);
        $this->assertLessThan(10, microtime(true) - $start);
    }

    #[Test]
    public function it_sends_sigkill_after_the_grace_to_a_process_that_ignores_sigterm(): void
    {
        $start = microtime(true);
        // exec keeps one process, so the kill reaches the one that ignores TERM.
        $r = ProcessRunner::run(['sh', '-c', 'trap "" TERM; exec sh -c "trap \"\" TERM; while :; do sleep 1; done"'], 1, false, 1);
        $this->assertTrue($r['timed_out']);
        $this->assertLessThan(10, microtime(true) - $start);
    }
}
