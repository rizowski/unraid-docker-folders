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
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Test;

/** A client whose Docker calls are scripted, so the probe's cleanup can be checked on every path. */
final class ProbeFakeClient extends DockerClient
{
    public array $log = [];
    public bool $failCreate = false;
    public bool $failInspect = false;
    public bool $throwOnInspect = false;
    public int $removeFailures = 0;
    /** @var array scripted answers for removeContainer, used before removeFailures: 'ok', 'timeout', or an HTTP code */
    public array $removeScript = [];
    /** @var int[] the timeout argument of each removeContainer call */
    public array $removeTimeouts = [];
    /** @var string[] the id of each removeContainer call */
    public array $removedIds = [];
    /** @var string[] the labels of each findContainersByLabels call, as JSON */
    public array $lookups = [];
    /** @var array[] what findContainersByLabels answers: ['id' => , 'name' => ] */
    public array $found = [];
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

    public function removeContainer($id, $force = false, $volumes = false, $timeout = 5)
    {
        $this->log[] = 'remove force=' . (int) $force . ' v=' . (int) $volumes;
        $this->removeTimeouts[] = $timeout;
        $this->removedIds[] = $id;
        if ($this->removeScript) {
            $answer = array_shift($this->removeScript);
            $this->lastErrorCode = is_int($answer) ? $answer : 0;
            return $answer === 'ok';
        }
        $this->lastErrorCode = 0;
        if ($this->removeFailures > 0) {
            $this->removeFailures--;
            return false;
        }
        return true;
    }

    public function findContainersByLabels(array $labels)
    {
        $this->lookups[] = json_encode($labels);
        return $this->found;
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
            'Cmd' => ['true'],
            'Labels' => ['net.dfm.probe' => '1'],
            'HostConfig' => [
                'NetworkMode' => 'none',
                'Binds' => ['/mnt/x:/x'],
                'VolumesFrom' => ['src'],
                'Mounts' => [['Type' => 'volume', 'Source' => 'named', 'Target' => '/named']],
            ],
            'Volumes' => ['/mine' => []],
        ], json_decode((string) json_encode($body), true));
    }

    /** @return array<string, array{0: array}> */
    public static function probeCases(): array
    {
        $out = [];
        foreach (json_decode((string) file_get_contents(__DIR__ . '/../fixtures/recreate/probe.json'), true) as $case) {
            $out[$case['name']] = [$case];
        }
        return $out;
    }

    #[Test]
    #[DataProvider('probeCases')]
    public function theProbeBodyAndTheNeedForAProbeMatchTheSharedFixture(array $case): void
    {
        $body = DockerClient::buildProbeBody($case['inspect'], $case['oldImageConfig'], $case['image']);
        $this->assertEquals($case['expectedBody'], json_decode((string) json_encode($body), true));
        $this->assertSame($case['needed'], DockerClient::probeNeeded($body, $case['newImageConfig']));
    }

    /** @return array<string, array{0: array}> */
    public static function recreateCases(): array
    {
        $out = [];
        foreach (json_decode((string) file_get_contents(__DIR__ . '/../fixtures/recreate/cases.json'), true) as $case) {
            $out[$case['name']] = [$case];
        }
        return $out;
    }

    /** Skipping the probe must never change the answer: where it is skipped, the daemon had no own path to report. */
    #[Test]
    #[DataProvider('recreateCases')]
    public function skippingTheProbeLosesNoOwnPath(array $case): void
    {
        $body = DockerClient::buildProbeBody($case['inspect'], $case['oldImageConfig'], $case['image']);
        if (!DockerClient::probeNeeded($body, $case['newImageConfig'])) {
            $this->assertSame([], DockerClient::probeOwnPaths($case['probeMounts'] ?? [], $case['probeRemoved'] ?? []));
        }
        $this->addToAssertionCount(1);
    }

    #[Test]
    public function aRemovalThatFinishedAfterTheClientGaveUpCountsAsRemoved(): void
    {
        $c = new ProbeFakeClient();
        $c->removeScript = ['timeout', 404];
        $this->assertNull($c->probeOwnVolumePaths([], 'app-dfm-probe-1')['error']);
        $this->assertSame(['create', 'inspect', 'remove force=1 v=1', 'remove force=1 v=1'], $c->log);
    }

    #[Test]
    public function aProbeThatIsAlreadyGoneOnTheFirstTryCountsAsRemoved(): void
    {
        $c = new ProbeFakeClient();
        $c->removeScript = [404];
        $this->assertNull($c->probeOwnVolumePaths([], 'app-dfm-probe-1')['error']);
    }

    #[Test]
    public function otherRemovalFailuresStillFail(): void
    {
        $c = new ProbeFakeClient();
        $c->removeScript = [409, 'timeout'];
        $this->assertStringContainsString('remove it by hand', $c->probeOwnVolumePaths([], 'app-dfm-probe-1')['error']);
    }

    #[Test]
    public function theProbeRemovalGetsMoreThanTheDefaultTimeout(): void
    {
        $c = new ProbeFakeClient();
        $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertSame([DockerClient::PROBE_REMOVE_TIMEOUT], $c->removeTimeouts);
        $this->assertGreaterThan(5, DockerClient::PROBE_REMOVE_TIMEOUT);
    }

    #[Test]
    public function aCreateThatFailedClientSideRemovesTheProbeTheDaemonMadeAnyway(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $c->found = [['id' => 'late-probe', 'name' => 'app-dfm-probe-1'], ['id' => 'other', 'name' => 'app-dfm-probe-2']];
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertStringContainsString('Could not create the volume probe container', $r['error']);
        $this->assertSame(['late-probe'], $c->removedIds);
    }

    #[Test]
    public function theProbeCarriesTheLabelTheLookupsUse(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertSame(['{"net.dfm.probe":"1"}'], $c->lookups);
        $body = DockerClient::buildProbeBody(['Config' => [], 'HostConfig' => []], null, 'app:2');
        $this->assertSame(['net.dfm.probe' => '1'], $body['Labels']);
    }

    #[Test]
    public function theSweepRemovesOnlyThisContainersOwnProbes(): void
    {
        $c = new ProbeFakeClient();
        $c->found = [
            ['id' => 'mine-old', 'name' => 'app-dfm-probe-1700000000'],
            ['id' => 'other-app', 'name' => 'app2-dfm-probe-1700000000'],
            ['id' => 'longer-name', 'name' => 'myapp-dfm-probe-1700000000'],
            ['id' => 'not-a-stamp', 'name' => 'app-dfm-probe-x'],
            ['id' => 'nested', 'name' => 'app-dfm-probe-1-dfm-probe-2'],
            ['id' => 'mine-newer', 'name' => 'app-dfm-probe-1700000099'],
        ];
        $c->sweepProbes('app');
        $this->assertSame(['mine-old', 'mine-newer'], $c->removedIds);
        $this->assertSame([DockerClient::PROBE_REMOVE_TIMEOUT, DockerClient::PROBE_REMOVE_TIMEOUT], $c->removeTimeouts);
    }

    #[Test]
    public function theSweepNamesTheContainerLiterally(): void
    {
        $c = new ProbeFakeClient();
        $c->found = [['id' => 'x', 'name' => 'appXdfm-probe-1']];
        $c->sweepProbes('app.');
        $this->assertSame([], $c->removedIds);
    }

    #[Test]
    public function probesAreLeftOutOfAContainerList(): void
    {
        $list = [
            ['Id' => 'a', 'Labels' => ['x' => 'y']],
            ['Id' => 'p', 'Labels' => ['net.dfm.probe' => '1']],
            ['Id' => 'n', 'Labels' => null],
            ['Id' => 'z'],
        ];
        $this->assertSame(['a', 'n', 'z'], array_column(DockerClient::withoutProbes($list), 'Id'));
    }

    #[Test]
    public function theCreateBodyBuilderTakesTheOwnPathsAsAnArgument(): void
    {
        $param = (new ReflectionMethod(DockerClient::class, 'buildRecreateBody'))->getParameters();
        $own = array_values(array_filter($param, fn($p) => $p->getName() === 'ownPaths'));
        $this->assertCount(1, $own);
        $this->assertFalse($own[0]->isOptional(), 'a default would drop every anonymous volume for a caller that forgot it');
    }
}
