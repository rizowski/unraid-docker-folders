<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ComposeManager.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\Attributes\Test;
use PHPUnit\Framework\TestCase;

/**
 * The compose preflight: `docker compose config --quiet` runs first, with the
 * same arguments as the real command, and a failure stops the real command.
 * A fake `docker` on PATH records every call.
 */
final class ComposePreflightTest extends TestCase
{
    private const MIGRATIONS_DIR = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/migrations';

    private string $root;
    private string $oldPath;
    private ComposeManager $manager;

    protected function setUp(): void
    {
        $ref = new ReflectionClass(Database::class);
        $db = $ref->newInstanceWithoutConstructor();
        $prop = $ref->getProperty('db');
        $prop->setAccessible(true);
        $prop->setValue($db, new SQLite3(':memory:'));
        $files = glob(self::MIGRATIONS_DIR . '/*.sql');
        sort($files);
        foreach ($files as $file) {
            $db->exec((string) file_get_contents($file));
        }
        $instance = $ref->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, $db);

        $this->root = sys_get_temp_dir() . '/dfm-preflight-' . bin2hex(random_bytes(4));
        mkdir($this->root . '/bin', 0755, true);
        mkdir($this->root . '/stack', 0755, true);
        file_put_contents($this->root . '/stack/compose.yaml', "services: {}\n");
        file_put_contents($this->root . '/stack/.env', "A=1\n");

        // Records its argv; fails on `config` when the file FAIL_CONFIG exists.
        $fake = "#!/bin/sh\n"
            . "echo \"\$@\" >> " . escapeshellarg($this->root . '/calls.log') . "\n"
            . "case \"\$*\" in *' config '*)\n"
            . "  if [ -f " . escapeshellarg($this->root . '/FAIL_CONFIG') . " ]; then\n"
            . "    echo 'no port specified: 192.0.2.1:/x.sock:/x.sock<empty>'; exit 1; fi;;\n"
            . "esac\n"
            . "echo ok\n";
        file_put_contents($this->root . '/bin/docker', $fake);
        chmod($this->root . '/bin/docker', 0755);

        $this->oldPath = (string) getenv('PATH');
        putenv('PATH=' . $this->root . '/bin:' . $this->oldPath);

        $db->insert('compose_stacks', [
            'project_name' => 'web',
            'working_dir' => $this->root . '/stack',
            'compose_file' => $this->root . '/stack/compose.yaml',
            'env_file' => $this->root . '/stack/.env',
            'created_at' => date('c'),
            'updated_at' => date('c'),
        ]);
        $this->manager = new ComposeManager();
    }

    protected function tearDown(): void
    {
        putenv('PATH=' . $this->oldPath);
        $instance = (new ReflectionClass(Database::class))->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, null);
        exec('rm -rf ' . escapeshellarg($this->root));
    }

    private function calls(): array
    {
        $file = $this->root . '/calls.log';
        return is_file($file) ? array_values(array_filter(explode("\n", (string) file_get_contents($file)))) : [];
    }

    #[Test]
    public function aValidFileRunsTheCheckFirstWithTheSameArgumentsAsTheRealCommand(): void
    {
        $result = $this->manager->stackPull('web');

        $this->assertTrue($result['success']);
        $calls = $this->calls();
        $this->assertCount(2, $calls);
        $base = "compose -p web -f {$this->root}/stack/compose.yaml --env-file {$this->root}/stack/.env";
        $this->assertSame("$base config --quiet", $calls[0]);
        $this->assertSame("$base pull", $calls[1]);
    }

    #[Test]
    public function restartRunsTheCheckOnceBeforeDownAndUp(): void
    {
        $result = $this->manager->stackRestart('web');

        $this->assertTrue($result['success']);
        $base = "compose -p web -f {$this->root}/stack/compose.yaml --env-file {$this->root}/stack/.env";
        $this->assertSame(["$base config --quiet", "$base down", "$base up -d"], $this->calls());
    }

    #[Test]
    public function aFailedCheckStopsPullUpAndRestartBeforeTheRealCommandRuns(): void
    {
        touch($this->root . '/FAIL_CONFIG');

        foreach (['stackPull', 'stackUp', 'stackRestart'] as $method) {
            $result = $this->manager->$method('web');

            $this->assertFalse($result['success'], $method);
            $this->assertStringStartsWith('the compose file did not pass its check: no port specified', $result['error'], $method);
            $this->assertStringContainsString('no port specified', $result['output']);
        }
        foreach ($this->calls() as $call) {
            $this->assertStringEndsWith('config --quiet', $call, 'only the check may run');
        }
    }

    #[Test]
    public function aFailedCheckStopsTheStreamedActionsAndLogsTheOriginalText(): void
    {
        touch($this->root . '/FAIL_CONFIG');

        foreach (['stackPullStreaming' => [], 'stackUpStreaming' => [false]] as $method => $extra) {
            $lines = [];
            $phases = [];
            $args = array_merge(['web'], $extra, [
                function ($phase) use (&$phases) { $phases[] = $phase; },
                function ($line) use (&$lines) { $lines[] = $line; },
            ]);
            $result = $this->manager->$method(...$args);

            $this->assertFalse($result['success'], $method);
            $this->assertSame('invalid_port', $result['explanation']['code']);
            $this->assertSame(['checking'], $phases, 'no pulling or starting phase');
            $this->assertStringContainsString('no port specified', implode("\n", $lines));
        }
        foreach ($this->calls() as $call) {
            $this->assertStringEndsWith('config --quiet', $call);
        }
    }

    #[Test]
    public function aFailedStreamedPullIsExplainedFromItsOutput(): void
    {
        // The check passes, then the real command fails.
        file_put_contents(
            $this->root . '/bin/docker',
            "#!/bin/sh\ncase \"\$*\" in *' config '*) exit 0;; esac\n"
            . "echo 'pull access denied for acme/app, repository does not exist'; exit 1\n"
        );

        $result = $this->manager->stackPullStreaming('web', function () {}, function () {});

        $this->assertFalse($result['success']);
        $this->assertSame('image_access_denied', $result['explanation']['code']);
        $this->assertSame('acme/app', $result['explanation']['subject']);
    }

    #[Test]
    public function theVariableListReadsTheFileComposeFindsInTheWorkingDir(): void
    {
        // No compose_file: compose finds compose.yaml in working_dir, and so must the explainer.
        Database::getInstance()->update('compose_stacks', ['compose_file' => null], 'project_name = ?', ['web']);
        file_put_contents($this->root . '/stack/compose.yaml', "services:\n  a:\n    ports: ['\${PATH}']\n");
        touch($this->root . '/FAIL_CONFIG');

        $result = $this->manager->stackPullStreaming('web', function () {}, function () {});

        $this->assertSame('invalid_port', $result['explanation']['code']);
        $this->assertSame(['PATH'], $result['explanation']['env_vars']);
    }

    #[Test]
    public function aSilentFailedCheckStillWritesALineToTheLog(): void
    {
        file_put_contents($this->root . '/bin/docker', "#!/bin/sh\nexit 1\n");

        $lines = [];
        $result = $this->manager->stackPullStreaming('web', function () {}, function ($line) use (&$lines) {
            $lines[] = $line;
        });

        $this->assertFalse($result['success']);
        $this->assertSame(['The compose file could not be resolved.'], $lines);
    }

    /** Replace the fake docker with one whose `config` runs $onConfig. Calls are still recorded. */
    private function fakeConfig(string $onConfig): void
    {
        file_put_contents(
            $this->root . '/bin/docker',
            "#!/bin/sh\necho \"\$@\" >> " . escapeshellarg($this->root . '/calls.log') . "\n"
            . "case \"\$*\" in *' config '*) $onConfig;; esac\necho ok\n"
        );
    }

    #[Test]
    public function theShortErrorSkipsTheWarningsComposePrintsFirst(): void
    {
        $this->fakeConfig("echo 'time=\"2026-01-01T00:00:00Z\" level=warning msg=\"The X variable is not set.\"'; "
            . "echo 'WARN[0000] the attribute version is obsolete'; echo 'invalid hostPort: abc'; exit 1");

        $result = $this->manager->stackUp('web');

        $this->assertSame('the compose file did not pass its check: invalid hostPort: abc', $result['error']);
        $this->assertStringContainsString('level=warning', $result['output'], 'the log keeps the whole text');
    }

    #[Test]
    public function aMissingServiceEnvFileStopsUpButNotPull(): void
    {
        $this->fakeConfig("echo 'env file /srv/web/missing.env not found: stat /srv/web/missing.env: no such file or directory'; exit 1");

        $this->assertTrue($this->manager->stackPull('web')['success']);
        $this->assertTrue($this->manager->stackPullStreaming('web', function () {}, function () {})['success']);
        $this->assertFalse($this->manager->stackUp('web')['success']);
        $this->assertFalse($this->manager->stackRestart('web')['success']);
    }

    #[Test]
    public function aCheckThatTimesOutDoesNotStopTheAction(): void
    {
        $this->fakeConfig('exec sleep 5');
        $timeout = new ReflectionProperty(ComposeManager::class, 'preflightTimeout');
        $timeout->setAccessible(true);
        $timeout->setValue($this->manager, 1);

        $this->assertTrue($this->manager->stackUp('web')['success']);
        $this->assertStringEndsWith('up -d', $this->calls()[1]);
    }

    #[Test]
    public function aCheckThatTimesOutStopsARestartBeforeDown(): void
    {
        $this->fakeConfig('exec sleep 5');
        $timeout = new ReflectionProperty(ComposeManager::class, 'preflightTimeout');
        $timeout->setAccessible(true);
        $timeout->setValue($this->manager, 1);

        $result = $this->manager->stackRestart('web');

        $this->assertFalse($result['success']);
        $this->assertStringContainsString('timed out after 1 seconds', $result['error']);
        $this->assertCount(1, $this->calls(), 'only the check ran, so the stack is still up');
    }
}
