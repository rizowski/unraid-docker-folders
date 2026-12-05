<?php

declare(strict_types=1);

if (!defined('DOCKER_SOCKET')) {
    define('DOCKER_SOCKET', '/var/run/docker.sock');
}
if (!defined('DOCKER_API_VERSION')) {
    define('DOCKER_API_VERSION', 'v1.41');
}

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/DockerClient.php';

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/** A client whose Docker calls are scripted, so the probe's cleanup can be checked on every path. */
final class ProbeFakeClient extends DockerClient
{
    public array $log = [];
    public bool $failCreate = false;
    public bool $failInspect = false;
    public bool $throwOnInspect = false;
    public int $removeFailures = 0;
    public array $mounts = [];
    public array $gone = [];

    public function createContainer($name, $config, $apiVersion = null)
    {
        $this->log[] = 'create';
        return $this->failCreate ? false : 'probe-id';
    }

    public function inspectContainerRaw($id)
    {
        $this->log[] = 'inspect';
        if ($this->throwOnInspect) {
            throw new RuntimeException('boom');
        }
        return $this->failInspect ? null : ['Mounts' => $this->mounts];
    }

    public function removeContainer($id, $force = false, $volumes = false)
    {
        $this->log[] = 'remove force=' . (int) $force . ' v=' . (int) $volumes;
        if ($this->removeFailures > 0) {
            $this->removeFailures--;
            return false;
        }
        return true;
    }

    public function volumeExists(string $name): ?bool
    {
        return !in_array($name, $this->gone, true);
    }
}

final class DockerClientVolumeProbeTest extends TestCase
{
    private const HEX_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    private const HEX_D = 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

    #[Test]
    public function theProbeIsRemovedWithItsVolumesAndOwnPathsComeFromTheRemovedOnes(): void
    {
        $c = new ProbeFakeClient();
        $c->mounts = [
            ['Type' => 'volume', 'Name' => self::HEX_D, 'Destination' => '/own'],
            ['Type' => 'volume', 'Name' => self::HEX_A, 'Destination' => '/shared'],
        ];
        $c->gone = [self::HEX_D];
        $this->assertSame(['paths' => ['/own'], 'error' => null], $c->probeOwnVolumePaths([], 'app-dfm-probe-1'));
        $this->assertSame(['create', 'inspect', 'remove force=1 v=1'], $c->log);
    }

    #[Test]
    public function aProbeThatCannotBeCreatedLeavesNothingToRemove(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertNull($r['paths']);
        $this->assertStringContainsString('Could not create the volume probe container app-dfm-probe-1', $r['error']);
        $this->assertSame(['create'], $c->log);
    }

    #[Test]
    public function anInspectFailureStillRemovesTheProbe(): void
    {
        $c = new ProbeFakeClient();
        $c->failInspect = true;
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertStringContainsString('Could not inspect the volume probe container', $r['error']);
        $this->assertSame(['create', 'inspect', 'remove force=1 v=1'], $c->log);
    }

    #[Test]
    public function anExceptionStillRemovesTheProbe(): void
    {
        $c = new ProbeFakeClient();
        $c->throwOnInspect = true;
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertStringContainsString('failed: boom', $r['error']);
        $this->assertSame(['create', 'inspect', 'remove force=1 v=1'], $c->log);
    }

    #[Test]
    public function aFailedRemovalIsTriedOnceMore(): void
    {
        $c = new ProbeFakeClient();
        $c->removeFailures = 1;
        $this->assertNull($c->probeOwnVolumePaths([], 'app-dfm-probe-1')['error']);
        $this->assertCount(2, array_filter($c->log, fn($l) => str_starts_with($l, 'remove')));
    }

    #[Test]
    public function aProbeThatCannotBeRemovedFailsByName(): void
    {
        $c = new ProbeFakeClient();
        $c->removeFailures = 2;
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertNull($r['paths']);
        $this->assertStringContainsString('Could not remove the volume probe container app-dfm-probe-1, remove it by hand', $r['error']);
    }

    #[Test]
    public function theProbeBodyCarriesOnlyWhatDecidesTheVolumes(): void
    {
        $inspect = [
            'Id' => 'abcdef0123456789',
            'Config' => ['Image' => 'app:1', 'Env' => ['A=1'], 'Labels' => ['x' => 'y'], 'ExposedPorts' => ['80/tcp' => []], 'Volumes' => ['/mine' => []]],
            'HostConfig' => [
                'NetworkMode' => 'mynet',
                'Binds' => ['/mnt/x:/x'],
                'VolumesFrom' => ['src'],
                'RestartPolicy' => ['Name' => 'always'],
                'Mounts' => [
                    ['Type' => 'volume', 'Source' => self::HEX_A, 'Target' => '/pinned'],
                    ['Type' => 'volume', 'Source' => 'named', 'Target' => '/named'],
                ],
            ],
        ];
        $body = DockerClient::buildProbeBody($inspect, null, 'app:2');
        $this->assertEquals([
            'Image' => 'app:2',
            'HostConfig' => [
                'NetworkMode' => 'none',
                'Binds' => ['/mnt/x:/x'],
                'VolumesFrom' => ['src'],
                'Mounts' => [['Type' => 'volume', 'Source' => 'named', 'Target' => '/named']],
            ],
            'Volumes' => ['/mine' => []],
        ], json_decode((string) json_encode($body), true));
    }
}
