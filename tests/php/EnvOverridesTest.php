<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/env.php';

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/** Environment overrides for the e2e suite: defaults stay, overrides apply. */
final class EnvOverridesTest extends TestCase
{
    private const CONFIG = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php';
    private const NAMES = [
        'PLUGIN_DIR', 'CONFIG_DIR', 'DATA_DIR', 'BACKUP_DIR', 'COMPOSE_STACKS_DIR', 'DB_PATH',
        'SCHEDULER_TICK_FILE', 'SCHEDULER_REPAIR_FILE', 'UPDATE_LOG_PATH', 'DOCKER_SOCKET',
        'NCHAN_SOCKET_PATH', 'UNRAID_API_DIR', 'UNRAID_API_SOCKET', 'DFM_API_PLUGIN_SCRIPT',
        'DFM_API_PLUGIN_STATE_FILE', 'DFM_BACKEND_ROLLBACK_MARKER', 'DFM_RUNNER_ALIVE_FILE',
        'DFM_RUN_DIR', 'COMPOSE_ALLOWED_ROOTS', 'EXPORT_ALLOWED_ROOTS', 'BACKUP_ALLOWED_ROOTS',
    ];

    /** Load config.php in a fresh process with $env and return the constants. */
    private function constants(array $env): array
    {
        $code = 'require ' . var_export(self::CONFIG, true) . ';'
            . '$o = []; foreach (' . var_export(self::NAMES, true) . ' as $n) { $o[$n] = constant($n); }'
            . 'echo json_encode($o);';
        $base = ['PATH' => (string) getenv('PATH')];
        $proc = proc_open([PHP_BINARY, '-r', $code], [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, $base + $env);
        $out = stream_get_contents($pipes[1]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        proc_close($proc);
        $decoded = json_decode($out, true);
        $this->assertIsArray($decoded, 'config.php did not load: ' . $out);
        return $decoded;
    }

    #[Test]
    public function defaultsAreTheProductionPaths(): void
    {
        $c = $this->constants([]);
        $this->assertSame('/usr/local/emhttp/plugins/unraid-docker-folders-modern', $c['PLUGIN_DIR']);
        $this->assertSame('/boot/config/plugins/unraid-docker-folders-modern', $c['CONFIG_DIR']);
        $this->assertSame('/boot/config/plugins/unraid-docker-folders-modern/data.db', $c['DB_PATH']);
        $this->assertSame('/boot/config/plugins/unraid-docker-folders-modern/backups', $c['BACKUP_DIR']);
        $this->assertSame('/var/run/unraid-docker-folders-modern.tick', $c['SCHEDULER_TICK_FILE']);
        $this->assertSame('/var/run/unraid-docker-folders-modern.repair', $c['SCHEDULER_REPAIR_FILE']);
        $this->assertSame('/var/run/unraid-docker-folders-modern.api-plugin.state', $c['DFM_API_PLUGIN_STATE_FILE']);
        $this->assertSame('/var/run/unraid-docker-folders-modern.graphql-runner', $c['DFM_RUNNER_ALIVE_FILE']);
        $this->assertSame('/var/run/nginx.socket', $c['NCHAN_SOCKET_PATH']);
        $this->assertSame('/var/run/unraid-api.sock', $c['UNRAID_API_SOCKET']);
        $this->assertSame('/usr/local/unraid-api', $c['UNRAID_API_DIR']);
        $this->assertSame('/var/run/docker.sock', $c['DOCKER_SOCKET']);
        $this->assertSame('/var/run', $c['DFM_RUN_DIR']);
        $this->assertSame(['/mnt', '/boot/config/plugins/unraid-docker-folders-modern/compose-stacks'], $c['COMPOSE_ALLOWED_ROOTS']);
        $this->assertSame(['/mnt', '/boot/config/plugins'], $c['BACKUP_ALLOWED_ROOTS']);
    }

    #[Test]
    public function dfmRootMovesEveryPath(): void
    {
        $c = $this->constants(['DFM_ROOT' => '/scratch/root/']);
        foreach (self::NAMES as $name) {
            if ($name === 'DOCKER_SOCKET') continue;
            foreach ((array) $c[$name] as $value) {
                $this->assertStringStartsWith('/scratch/root/', $value, $name);
            }
        }
        $this->assertSame('/scratch/root/boot/config/plugins/unraid-docker-folders-modern/data.db', $c['DB_PATH']);
        $this->assertSame('/scratch/root/var/run/unraid-docker-folders-modern.tick', $c['SCHEDULER_TICK_FILE']);
        $this->assertSame('/var/run/docker.sock', $c['DOCKER_SOCKET']);
    }

    #[Test]
    public function aRelativeOrTraversingRootIsIgnored(): void
    {
        foreach (['relative/dir', '/a/../etc', ''] as $bad) {
            $c = $this->constants(['DFM_ROOT' => $bad]);
            $this->assertSame('/boot/config/plugins/unraid-docker-folders-modern', $c['CONFIG_DIR'], "root '$bad'");
        }
    }

    #[Test]
    public function dockerSocketComesFromTheEnvironment(): void
    {
        $this->assertSame('/tmp/a.sock', $this->constants(['DFM_DOCKER_SOCKET' => '/tmp/a.sock'])['DOCKER_SOCKET']);
        $this->assertSame('/tmp/b.sock', $this->constants(['DOCKER_SOCKET' => '/tmp/b.sock', 'DFM_DOCKER_SOCKET' => '/tmp/a.sock'])['DOCKER_SOCKET']);
    }

    #[Test]
    public function sleepScalesWithRetryScale(): void
    {
        putenv('DFM_RETRY_SCALE');
        $this->assertSame(1.0, dfmRetryScale());
        $this->assertSame(250000, dfmScaledSleepMicros(250));
        putenv('DFM_RETRY_SCALE=0.01');
        $this->assertSame(2500, dfmScaledSleepMicros(250));
        putenv('DFM_RETRY_SCALE=0');
        $start = microtime(true);
        dfmSleepMs(5000);
        $this->assertLessThan(0.5, microtime(true) - $start);
        putenv('DFM_RETRY_SCALE=junk');
        $this->assertSame(1.0, dfmRetryScale());
        putenv('DFM_RETRY_SCALE=-3');
        $this->assertSame(1.0, dfmRetryScale());
        putenv('DFM_RETRY_SCALE');
    }

    #[Test]
    public function registryBaseDefaultsAndOverrides(): void
    {
        putenv('DFM_REGISTRY_BASE');
        $this->assertSame('https://registry-1.docker.io', dfmRegistryBase());
        putenv('DFM_REGISTRY_BASE=http://127.0.0.1:5000/');
        $this->assertSame('http://127.0.0.1:5000', dfmRegistryBase());
        putenv('DFM_REGISTRY_BASE');
    }
}
