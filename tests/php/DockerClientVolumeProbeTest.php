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
    /** @var string[] scripted answers for inspect while waiting on a removal: 'gone' (404) or 'there'; an empty script means 'gone' */
    public array $inspectScript = [];
    /** @var string a lookup error: makes findContainersByLabels fail like a socket error would */
    public string $lookupError = '';
    /** @var int how many times findContainersByLabels is called */
    public int $lookupCalls = 0;
    /** True once a removal timed out or was refused: inspect then answers from inspectScript. */
    public bool $removeWaiting = false;

    public function __construct()
    {
        $this->probePollBudget = 0.05;
        $this->probePollInterval = 0.01;
        $this->probeLookupRetryDelay = 0.0;
    }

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
        if ($this->removeWaiting) {
            $this->lastErrorCode = (array_shift($this->inspectScript) ?? 'gone') === 'gone' ? 404 : 0;
            return $this->lastErrorCode === 404 ? null : ['Mounts' => []];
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
            $this->lastError = $answer === 'timeout' ? 'Docker API error: Operation timed out after 60001 milliseconds' : '';
            $this->removeWaiting = in_array($answer, ['timeout', 409], true);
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
        $this->lookupCalls++;
        $this->lastError = $this->lookupError;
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
        // a timeout is now followed by a check that the probe is gone, not by a second delete
        $this->assertSame(['create', 'inspect', 'remove force=1 v=1', 'inspect'], $c->log);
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
        $c->removeScript = [500, 500];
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
        $this->assertCount(2, $c->lookups, 'the by-name lookup is tried once more');
        $this->assertSame(1, preg_match('/^\{"net\.dfm\.probe":"1","net\.dfm\.probe\.run":"\d+"\}$/', $c->lookups[0]));
        $body = DockerClient::buildProbeBody(['Config' => [], 'HostConfig' => []], null, 'app:2');
        $this->assertSame(['net.dfm.probe' => '1'], $body['Labels']);
    }

    #[Test]
    public function aRetryAfterATimedOutDeleteWaitsForTheRemovalInsteadOfFailing(): void
    {
        $c = new ProbeFakeClient();
        $c->removeScript = ['timeout'];
        $c->inspectScript = ['there', 'there', 'gone'];
        $this->assertNull($c->probeOwnVolumePaths([], 'app-dfm-probe-1')['error']);
        $this->assertCount(1, array_filter($c->log, fn($l) => str_starts_with($l, 'remove')), 'no second delete was sent');
    }

    #[Test]
    public function aRemovalAlreadyInProgressIsWaitedForNotRetried(): void
    {
        $c = new ProbeFakeClient();
        $c->removeScript = [409];
        $c->inspectScript = ['there', 'gone'];
        $this->assertNull($c->probeOwnVolumePaths([], 'app-dfm-probe-1')['error']);
        $this->assertCount(1, array_filter($c->log, fn($l) => str_starts_with($l, 'remove')));
    }

    #[Test]
    public function aRemovalThatNeverFinishesFailsAfterTheBudget(): void
    {
        $c = new ProbeFakeClient();
        $c->removeScript = ['timeout', 409];
        $c->inspectScript = array_fill(0, 500, 'there');
        $this->assertStringContainsString('remove it by hand', $c->probeOwnVolumePaths([], 'app-dfm-probe-1')['error']);
    }

    #[Test]
    public function eachRunNamesAndLabelsItsOwnProbe(): void
    {
        $a = DockerClient::newProbeRunId();
        $b = DockerClient::newProbeRunId();
        $this->assertMatchesRegularExpression('/^\d{12}$/', $a);
        $this->assertNotSame($a, $b);
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $c->probeOwnVolumePaths([], 'app-dfm-probe-' . $a, $a);
        $this->assertSame(['{"net.dfm.probe":"1","net.dfm.probe.run":"' . $a . '"}'], array_unique($c->lookups));
    }

    #[Test]
    public function aNameClashNeverDeletesAnotherRunsProbe(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        // the lookup carries this run's label, so the daemon answers with this run's probe only; the name match is a second guard
        $c->found = [['id' => 'mine', 'name' => 'app-dfm-probe-1', 'created' => 0], ['id' => 'same-name-elsewhere', 'name' => 'app-dfm-probe-2', 'created' => 0]];
        $c->probeOwnVolumePaths([], 'app-dfm-probe-1', '111111111111');
        $this->assertSame(['mine'], $c->removedIds);
        $this->assertStringContainsString('"net.dfm.probe.run":"111111111111"', $c->lookups[0]);
    }

    #[Test]
    public function theByNameLookupIsRetriedOnceWhenTheProbeShowsLate(): void
    {
        $c = new ProbeFakeClient();
        $c->failCreate = true;
        $c->found = [];
        $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        $this->assertSame(2, $c->lookupCalls);
    }

    #[Test]
    public function theSweepRemovesEveryProbeOlderThanTheMinimumAgeWhateverItsName(): void
    {
        $c = new ProbeFakeClient();
        $now = 1700001000;
        $c->found = [
            ['id' => 'old-a', 'name' => 'app-dfm-probe-1', 'created' => $now - 601],
            ['id' => 'old-other', 'name' => 'renamed-by-hand', 'created' => $now - 100000],
            ['id' => 'fresh', 'name' => 'app-dfm-probe-3', 'created' => $now - 30],
            ['id' => 'no-age', 'name' => 'x', 'created' => 0],
        ];
        $c->sweepProbes($now);
        $this->assertSame(['old-a', 'old-other'], $c->removedIds);
        $this->assertSame(['{"net.dfm.probe":"1"}'], $c->lookups);
    }

    #[Test]
    public function aFailedLookupIsLoggedNotTreatedAsNone(): void
    {
        $c = new ProbeFakeClient();
        $c->lookupError = 'Docker API error: connection refused';
        $log = tempnam(sys_get_temp_dir(), 'dfm');
        $old = ini_set('error_log', $log);
        $c->sweepProbes();
        $c->failCreate = true;
        $c->probeOwnVolumePaths([], 'app-dfm-probe-1');
        ini_set('error_log', $old === false ? '' : $old);
        $text = (string) file_get_contents($log);
        unlink($log);
        $this->assertStringContainsString('Could not look up old volume probe containers', $text);
        $this->assertStringContainsString('Could not look up the volume probe container app-dfm-probe-1', $text);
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
