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
    /** @var int the HTTP code of a failed create; 0 is a transport error */
    public int $createCode = 0;
    public bool $failInspect = false;
    public bool $throwOnInspect = false;
    /** @var array[] Mounts of the probe's inspect */
    public array $mounts = [];
    /** @var array<string, array[]|null> Mounts of each volumes-from source; null: the source cannot be inspected */
    public array $sources = [];
    /** @var array scripted answers for removeContainer: 'ok', 'timeout', or an HTTP code; empty means ok */
    public array $removeScript = [];
    /** @var int[] the timeout argument of each removeContainer call */
    public array $removeTimeouts = [];
    /** @var string[] the id of each removeContainer call */
    public array $removedIds = [];
    /** @var array[] the raw container list the daemon answers the probe lookup with */
    public array $listing = [];
    /** @var string a lookup error: makes the lookup fail like a socket error would */
    public string $lookupError = '';
    public int $lookupCalls = 0;

    public function __construct()
    {
        $this->probeLookupRetryDelay = 0.0;
    }

    public function createContainer($name, $config, $apiVersion = null)
    {
        $this->log[] = 'create';
        $this->lastErrorCode = $this->createCode;
        $this->lastError = $this->failCreate ? 'Docker API error: create failed' : '';
        return $this->failCreate ? false : 'probe-id';
    }

    public function inspectContainerRaw($id)
    {
        if ($id !== 'probe-id') {
            $this->log[] = 'inspect ' . $id;
            $mounts = $this->sources[$id] ?? null;
            $this->lastError = $mounts === null ? 'Docker API HTTP 404' : '';
            return $mounts === null ? null : ['Mounts' => $mounts];
        }
        $this->log[] = 'inspect';
        if ($this->throwOnInspect) {
            throw new RuntimeException('boom');
        }
        $this->lastError = $this->failInspect ? 'Docker API HTTP 500' : '';
        return $this->failInspect ? null : ['Mounts' => $this->mounts];
    }

    public function removeContainer($id, $force = false, $volumes = false, $timeout = 5)
    {
        $this->log[] = 'remove force=' . (int) $force . ' v=' . (int) $volumes;
        $this->removeTimeouts[] = $timeout;
        $this->removedIds[] = $id;
        $answer = array_shift($this->removeScript) ?? 'ok';
        $this->lastErrorCode = is_int($answer) ? $answer : 0;
        $this->lastError = $answer === 'timeout' ? 'Docker API error: Operation timed out after 10001 milliseconds' : (is_int($answer) ? "Docker API HTTP {$answer}" : '');
        return $answer === 'ok';
    }

    public function listProbeNamed(): ?array
    {
        $this->lookupCalls++;
        if ($this->lookupError !== '') {
            error_log('Could not look up volume probe containers: ' . $this->lookupError);
            return null;
        }
        return $this->listing;
    }
}

final class DockerClientVolumeProbeTest extends TestCase
{
    private const HEX_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    private const HEX_D = 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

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
        if (!empty($case['expectedProbeError'])) {
            $this->assertTrue(DockerClient::probeNeeded($body, $case['newImageConfig']), 'a case that expects a probe error needs the probe');
        } elseif (!DockerClient::probeNeeded($body, $case['newImageConfig'])) {
            $this->assertSame([], DockerClient::probeOwnPaths($case['probeMounts'] ?? [], array_key_exists('sourceMounts', $case) ? $case['sourceMounts'] : [], DockerClient::explicitVolumeNames($body)));
        }
        $this->addToAssertionCount(1);
    }


    /** A raw entry of Docker's container list. */
    private static function entry(string $id, string $name, string $state, array $labels, int $created = 0): array
    {
        return ['Id' => $id, 'Names' => ['/' . $name], 'State' => $state, 'Labels' => $labels, 'Created' => $created];
    }

    private static function ownAndSourceMounts(): array
    {
        return [
            ['Type' => 'volume', 'Name' => self::HEX_D, 'Destination' => '/own'],
            ['Type' => 'volume', 'Name' => self::HEX_A, 'Destination' => '/shared'],
        ];
    }

    private function logOf(callable $run): string
    {
        $log = tempnam(sys_get_temp_dir(), 'dfm');
        $old = ini_set('error_log', $log);
        $run();
        ini_set('error_log', $old === false ? '' : $old);
        $text = (string) file_get_contents($log);
        unlink($log);
        return $text;
    }

    #[Test]
    public function ownPathsAreTheProbeVolumesNoSourceSuppliesAndNoNamedVolumeOwns(): void
    {
        $mounts = array_merge(self::ownAndSourceMounts(), [['Type' => 'volume', 'Name' => 'named', 'Destination' => '/n'], ['Type' => 'bind', 'Source' => '/x', 'Destination' => '/b']]);
        $this->assertSame(['/own'], DockerClient::probeOwnPaths($mounts, [self::HEX_A], ['named']));
        $this->expectException(\RuntimeException::class);
        DockerClient::probeOwnPaths($mounts, null, ['named']);
    }

    #[Test]
    public function theNamedVolumesAProbeBodyAsksForAreExplicit(): void
    {
        $body = ['HostConfig' => ['Binds' => ['named:/a', '/mnt/x:/b', 'other:/c:ro', '/anon'], 'Mounts' => [['Type' => 'volume', 'Source' => 'viaMount', 'Target' => '/d'], ['Type' => 'volume', 'Target' => '/e'], ['Type' => 'bind', 'Source' => '/h', 'Target' => '/f']]]];
        $this->assertSame(['named', 'other', 'viaMount'], DockerClient::explicitVolumeNames($body));
    }

    #[Test]
    public function theOwnPathsComeFromTheProbeMountsAndTheSourcesMounts(): void
    {
        $c = new ProbeFakeClient();
        $c->mounts = self::ownAndSourceMounts();
        $c->sources = ['src' => [['Type' => 'volume', 'Name' => self::HEX_A, 'Destination' => '/shared']]];
        $r = $c->probeOwnVolumePaths(['HostConfig' => ['VolumesFrom' => ['src:ro']]], 'app-dfm-probe-1');
        $this->assertSame(['paths' => ['/own'], 'error' => null], $r);
        $this->assertSame(['create', 'inspect', 'inspect src', 'remove force=1 v=1'], $c->log);
    }

    #[Test]
    public function aSlowRemovalWithTheVolumesStillPresentNoLongerDropsTheOwnPath(): void
    {
        $c = new ProbeFakeClient();
        $c->mounts = self::ownAndSourceMounts();
        $c->sources = ['src' => [['Type' => 'volume', 'Name' => self::HEX_A, 'Destination' => '/shared']]];
        $c->removeScript = ['timeout'];
        $text = $this->logOf(function () use ($c, &$r) {
            $r = $c->probeOwnVolumePaths(['HostConfig' => ['VolumesFrom' => ['src']]], 'app-dfm-probe-1');
        });
        $this->assertSame(['paths' => ['/own'], 'error' => null], $r);
        $this->assertSame(1, count(array_filter($c->log, fn($l) => str_starts_with($l, 'remove'))), 'one delete, no wait, no retry');
        $this->assertStringEndsWith('remove force=1 v=1', end($c->log), 'no polling after the delete');
        $this->assertStringContainsString('Operation timed out', $text);
    }

    #[Test]
    #[DataProvider('removalFailures')]
    public function aFailedRemovalIsLoggedWithItsTextAndNeverFailsTheUpdate(int|string $answer, string $text): void
    {
        $c = new ProbeFakeClient();
        $c->mounts = self::ownAndSourceMounts();
        $c->removeScript = [$answer];
        $logged = $this->logOf(function () use ($c, &$r) {
            $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        });
        $this->assertNull($r['error']);
        $this->assertSame(['/own', '/shared'], $r['paths']);
        $this->assertCount(1, $c->removedIds);
        $this->assertStringContainsString('Could not remove the volume probe container app-dfm-probe-1', $logged);
        $this->assertStringContainsString($text, $logged);
    }

    /** @return array<string, array{0: int|string, 1: string}> */
    public static function removalFailures(): array
    {
        return ['timeout' => ['timeout', 'Operation timed out'], 'in progress' => [409, 'HTTP 409'], 'server error' => [500, 'HTTP 500']];
    }

    #[Test]
    public function aProbeAlreadyGoneIsNotLogged(): void
    {
        $c = new ProbeFakeClient();
        $c->removeScript = [404];
        $this->assertSame('', $this->logOf(fn() => $c->probeOwnVolumePaths([], 'app-dfm-probe-1')));
    }

    #[Test]
    public function aSourceThatCannotBeInspectedFailsTheProbeAndNamesTheSource(): void
    {
        $c = new ProbeFakeClient();
        $c->mounts = self::ownAndSourceMounts();
        $c->sources = ['src' => null];
        $r = $c->probeOwnVolumePaths(['HostConfig' => ['VolumesFrom' => ['src']]], 'app-dfm-probe-1');
        $this->assertNull($r['paths']);
        $this->assertStringContainsString('volumes-from source src', (string) $r['error']);
        $this->assertContains('remove force=1 v=1', $c->log, 'the probe is still removed');
    }

    #[Test]
    public function aNamedVolumeThePluginPassedItselfIsNotOwn(): void
    {
        $c = new ProbeFakeClient();
        $c->mounts = [['Type' => 'volume', 'Name' => 'named', 'Destination' => '/n'], ['Type' => 'volume', 'Name' => self::HEX_D, 'Destination' => '/own']];
        $r = $c->probeOwnVolumePaths(['HostConfig' => ['Binds' => ['named:/n']]], 'app-dfm-probe-1');
        $this->assertSame(['/own'], $r['paths']);
    }

    #[Test]
    public function theProbeRemovalIsOneShortRequest(): void
    {
        $c = new ProbeFakeClient();
        $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertSame([DockerClient::PROBE_REMOVE_TIMEOUT], $c->removeTimeouts);
        $this->assertLessThanOrEqual(15, DockerClient::PROBE_REMOVE_TIMEOUT);
    }

    #[Test]
    public function anInspectFailureStillTriesToRemoveTheProbe(): void
    {
        $c = new ProbeFakeClient();
        $c->failInspect = true;
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertNull($r['paths']);
        $this->assertStringContainsString('Could not inspect the volume probe container', $r['error']);
        $this->assertSame(['create', 'inspect', 'remove force=1 v=1'], $c->log);
    }

    #[Test]
    public function anExceptionStillTriesToRemoveTheProbe(): void
    {
        $c = new ProbeFakeClient();
        $c->throwOnInspect = true;
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertStringContainsString('failed: boom', $r['error']);
        $this->assertSame(['create', 'inspect', 'remove force=1 v=1'], $c->log);
    }

    #[Test]
    public function aProbeThatCannotBeCreatedLeavesNothingToRemove(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $c->createCode = 400;
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertNull($r['paths']);
        $this->assertStringContainsString('Could not create the volume probe container app-dfm-probe-1', $r['error']);
        $this->assertSame(['create'], $c->log);
    }

    #[Test]
    public function aRefusedCreateIsNotLookedUpByName(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $c->createCode = 400;
        $c->listing = [self::entry('late', 'app-dfm-probe-000000000001', 'created', ['net.dfm.probe' => '1'])];
        $c->probeOwnVolumePaths([], 'app-dfm-probe-000000000001');
        $this->assertSame(0, $c->lookupCalls);
        $this->assertSame([], $c->removedIds);
    }

    #[Test]
    public function aCreateThatFailedOnTheTransportRemovesTheProbeTheDaemonMadeAnyway(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $c->listing = [
            self::entry('late', 'app-dfm-probe-000000000001', 'created', ['net.dfm.probe' => '1']),
            self::entry('other', 'app-dfm-probe-000000000002', 'created', ['net.dfm.probe' => '1']),
        ];
        $r = $c->probeOwnVolumePaths([], 'app-dfm-probe-000000000001');
        $this->assertStringContainsString('Could not create the volume probe container', $r['error']);
        $this->assertSame(['late'], $c->removedIds);
    }

    #[Test]
    public function theByNameLookupIsRetriedOnceWhenTheProbeShowsLate(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertSame(2, $c->lookupCalls);
    }

    #[Test]
    public function eachRunNamesItsOwnProbe(): void
    {
        $a = DockerClient::newProbeRunId();
        $b = DockerClient::newProbeRunId();
        $this->assertMatchesRegularExpression('/^\d{12}$/', $a);
        $this->assertNotSame($a, $b);
    }

    #[Test]
    public function theSweepRemovesOnlyOldProbesByTheRule(): void
    {
        $c = new ProbeFakeClient();
        $now = 1700001000;
        $run = ['net.dfm.probe' => '1'];
        $c->listing = [
            self::entry('old-a', 'app-dfm-probe-000000000001', 'created', $run, $now - 601),
            self::entry('old-release', 'app-dfm-probe-1700000000', 'created', [], $now - 100000),
            self::entry('running', 'app-dfm-probe-000000000002', 'running', $run, $now - 100000),
            self::entry('no-label', 'app-dfm-probe-000000000003', 'created', [], $now - 100000),
            self::entry('old-form-running', 'app-dfm-probe-1700000002', 'running', [], $now - 100000),
            self::entry('fresh', 'app-dfm-probe-000000000004', 'created', $run, $now - 30),
            self::entry('no-age', 'app-dfm-probe-000000000005', 'created', $run, 0),
            self::entry('stuck-removing', 'app-dfm-probe-000000000006', 'removing', $run, $now - 601),
            self::entry('stuck-dead', 'app-dfm-probe-000000000007', 'dead', $run, $now - 601),
            self::entry('paused', 'app-dfm-probe-000000000008', 'paused', $run, $now - 601),
            self::entry('restarting', 'app-dfm-probe-000000000009', 'restarting', $run, $now - 601),
            self::entry('exited-probe', 'app-dfm-probe-000000000011', 'exited', $run, $now - 601),
            self::entry('exited-old-form', 'app-dfm-probe-1700000001', 'exited', [], $now - 601),
        ];
        $c->sweepProbes($now);
        $this->assertSame(['old-a', 'old-release', 'stuck-dead', 'exited-probe'], $c->removedIds);
        $this->assertSame([2, 2, 2, 2], $c->removeTimeouts);
    }

    #[Test]
    public function aRemovingProbeIsNotSwept(): void
    {
        $c = new ProbeFakeClient();
        $now = 1700001000;
        $c->listing = [self::entry('going', 'app-dfm-probe-000000000001', 'removing', ['net.dfm.probe' => '1'], $now - 700)];
        $c->sweepProbes($now);
        $this->assertSame([], $c->removedIds);
    }

    #[Test]
    public function aFailedSweepRemovalNeverThrowsAndTheNextSweepTriesAgain(): void
    {
        $c = new ProbeFakeClient();
        $now = 1700001000;
        $c->listing = [self::entry('stuck', 'app-dfm-probe-000000000001', 'dead', ['net.dfm.probe' => '1'], $now - 700)];
        $c->removeScript = [500, 'timeout'];
        $this->logOf(function () use ($c, $now) {
            $c->sweepProbes($now);
            $c->sweepProbes($now);
        });
        $this->assertSame(['stuck', 'stuck'], $c->removedIds);
    }

    #[Test]
    public function theProbeRuleIsSettled(): void
    {
        $run = ['net.dfm.probe' => '1'];
        foreach (['created', 'exited', 'removing', 'dead'] as $state) {
            $this->assertTrue(DockerClient::isProbeContainer(self::entry('x', 'app-dfm-probe-000000000001', $state, $run)), $state);
        }
        foreach (['running', 'paused', 'restarting'] as $state) {
            $this->assertFalse(DockerClient::isProbeContainer(self::entry('x', 'app-dfm-probe-000000000001', $state, $run)), $state);
        }
        $this->assertTrue(DockerClient::isProbeContainer(self::entry('x', 'app-dfm-probe-1700000000', 'created', [])));
        $this->assertFalse(DockerClient::isProbeContainer(self::entry('x', 'app-dfm-probe-000000000001', 'created', [])), 'an unlabelled 12-digit name is no probe');
        foreach (['exited', 'running', 'removing', 'dead'] as $state) {
            $this->assertFalse(DockerClient::isProbeContainer(self::entry('x', 'app-dfm-probe-1700000000', $state, [])), $state);
        }
        $list = [
            self::entry('exited-probe', 'app-dfm-probe-000000000001', 'exited', $run),
            self::entry('exited-old-form', 'app-dfm-probe-1700000001', 'exited', []),
            self::entry('running-probe', 'app-dfm-probe-000000000002', 'running', $run),
        ];
        $this->assertSame(['exited-old-form', 'running-probe'], array_column(DockerClient::withoutProbes($list), 'Id'));
    }

    #[Test]
    public function theSweepMakesOneAttemptPerProbeAndNeverWaits(): void
    {
        $c = new ProbeFakeClient();
        $now = 1700001000;
        $c->listing = [self::entry('old', 'app-dfm-probe-000000000001', 'created', ['net.dfm.probe' => '1'], $now - 700)];
        $c->removeScript = ['timeout'];
        $text = $this->logOf(fn() => $c->sweepProbes($now));
        $this->assertSame(['create' => 0, 'removes' => 1], ['create' => count(array_filter($c->log, fn($l) => $l === 'create')), 'removes' => count($c->removedIds)]);
        $this->assertSame(['remove force=1 v=1'], $c->log);
        $this->assertStringContainsString('Operation timed out', $text);
    }

    #[Test]
    public function aFailedLookupIsLoggedNotTreatedAsNone(): void
    {
        $c = new ProbeFakeClient();
        $c->lookupError = 'Docker API error: connection refused';
        $text = $this->logOf(function () use ($c) {
            $c->sweepProbes();
            $c->failCreate = true;
            $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        });
        $this->assertStringContainsString('Could not look up volume probe containers', $text);
        $this->assertSame([], $c->removedIds);
    }

    #[Test]
    public function aContainerListHidesOnlyTheProbesTheStrictRuleAccepts(): void
    {
        $run = ['net.dfm.probe' => '1'];
        $list = [
            self::entry('a', 'app', 'running', ['x' => 'y']),
            self::entry('probe', 'app-dfm-probe-000000000001', 'created', $run),
            self::entry('old-release', 'app-dfm-probe-1700000000', 'created', []),
            self::entry('labelled-real', 'real', 'running', $run),
            self::entry('running-probe-name', 'app-dfm-probe-000000000009', 'running', $run),
            self::entry('named-no-label', 'app-dfm-probe-000000000009', 'created', []),
            self::entry('old-form-running', 'app-dfm-probe-1700000003', 'running', []),
            self::entry('removing-probe', 'app-dfm-probe-000000000008', 'removing', $run),
            self::entry('dead-probe', 'app-dfm-probe-000000000007', 'dead', $run),
            ['Id' => 'bare'],
        ];
        $this->assertSame(['a', 'labelled-real', 'running-probe-name', 'named-no-label', 'old-form-running', 'bare'], array_column(DockerClient::withoutProbes($list), 'Id'));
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
