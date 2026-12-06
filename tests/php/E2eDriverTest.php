<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/DockerClient.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php';
require_once __DIR__ . '/../../scripts/e2e-driver.php';

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/** scripts/e2e-driver.php: refuses without DFM_E2E, answers from a stub client. */
final class E2eDriverTest extends TestCase
{
    private const DRIVER = __DIR__ . '/../../scripts/e2e-driver.php';

    private function runDriver(array $env, string $stdin): array
    {
        $proc = proc_open([PHP_BINARY, self::DRIVER], [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, ['PATH' => (string) getenv('PATH')] + $env);
        fwrite($pipes[0], $stdin);
        fclose($pipes[0]);
        $out = stream_get_contents($pipes[1]);
        $err = stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        return ['code' => proc_close($proc), 'out' => $out, 'err' => $err];
    }

    #[Test]
    public function refusesWithoutTheE2eFlag(): void
    {
        $r = $this->runDriver([], '{"action":"list"}');
        $this->assertSame(2, $r['code']);
        $this->assertSame('', $r['out']);
        $this->assertStringContainsString('DFM_E2E=1', $r['err']);

        $r = $this->runDriver(['DFM_E2E' => '0'], '{"action":"list"}');
        $this->assertSame(2, $r['code']);
    }

    #[Test]
    public function rejectsNonJsonInput(): void
    {
        $r = $this->runDriver(['DFM_E2E' => '1'], 'nope');
        $this->assertSame(1, $r['code']);
        $this->assertFalse(json_decode($r['out'], true)['ok']);
    }

    #[Test]
    public function unknownActionIsAnError(): void
    {
        $r = $this->runDriver(['DFM_E2E' => '1', 'DFM_ROOT' => sys_get_temp_dir() . '/dfm-e2e-none'], '{"action":"explode"}');
        $this->assertSame(['ok' => false, 'error' => 'Unknown action'], json_decode($r['out'], true));
    }

    #[Test]
    public function listRoundTripsThroughTheClient(): void
    {
        $client = new class extends DockerClient {
            public ?bool $asked = null;
            public function __construct() {}
            public function listContainers($all = true, $withOomCheck = false)
            {
                $this->asked = $all;
                return [['id' => 'abc', 'name' => 'web']];
            }
        };
        $result = dfmE2eHandle(['action' => 'list', 'args' => ['all' => false]], $client);
        $this->assertSame(['ok' => true, 'result' => [['id' => 'abc', 'name' => 'web']]], $result);
        $this->assertFalse($client->asked);
        $this->assertJson(json_encode($result));
    }

    #[Test]
    public function recreateAndPullNeedTheirArguments(): void
    {
        $client = new class extends DockerClient {
            public function __construct() {}
        };
        $this->assertFalse(dfmE2eHandle(['action' => 'recreate'], $client)['ok']);
        $this->assertFalse(dfmE2eHandle(['action' => 'pull', 'args' => []], $client)['ok']);
    }
}
