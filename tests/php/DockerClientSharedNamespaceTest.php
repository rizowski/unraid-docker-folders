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

/**
 * A child that joins a parent's namespaces (`container:<ref>`) must name a
 * parent that exists when it is recreated (issue #49).
 */
final class DockerClientSharedNamespaceTest extends TestCase
{
    private const OLD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    private const NEW = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    private static function child(array $host, array $labels = []): array
    {
        return ['Id' => 'cccc', 'Config' => ['Labels' => $labels], 'HostConfig' => $host];
    }

    private static function inspectOf(array $known): callable
    {
        return fn(string $ref) => $known[$ref] ?? null;
    }

    private static function noLabels(): callable
    {
        return function (array $labels): array {
            throw new LogicException('label lookup not expected');
        };
    }

    #[Test]
    public function existingParentByIdBecomesItsName(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::child(['NetworkMode' => 'container:' . self::NEW]),
            self::inspectOf([self::NEW => ['Id' => self::NEW, 'Name' => '/parent']]),
            self::noLabels()
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:parent'], $plan['modes']);
    }

    #[Test]
    public function ipcAndPidModesAreRewrittenToo(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::child(['NetworkMode' => 'container:parent', 'IpcMode' => 'container:' . self::NEW, 'PidMode' => 'container:' . self::NEW, 'UTSMode' => '']),
            self::inspectOf([
                'parent' => ['Id' => self::NEW, 'Name' => '/parent'],
                self::NEW => ['Id' => self::NEW, 'Name' => '/parent'],
            ]),
            self::noLabels()
        );
        $this->assertNull($plan['error']);
        $this->assertSame([
            'NetworkMode' => 'container:parent',
            'IpcMode' => 'container:parent',
            'PidMode' => 'container:parent',
        ], $plan['modes']);
    }

    #[Test]
    public function otherModesAreLeftAlone(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::child(['NetworkMode' => 'bridge', 'IpcMode' => 'shareable', 'PidMode' => 'host']),
            self::inspectOf([]),
            self::noLabels()
        );
        $this->assertSame([], $plan['modes']);
        $this->assertNull($plan['error']);
    }

    #[Test]
    public function staleIdResolvesThroughTheTemplateName(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::child(['NetworkMode' => 'container:' . self::OLD]),
            self::inspectOf(['vpn' => ['Id' => self::NEW, 'Name' => '/vpn']]),
            self::noLabels(),
            ['NetworkMode' => 'vpn']
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:vpn'], $plan['modes']);
    }

    #[Test]
    public function templateNamingAMissingContainerIsAnError(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::child(['NetworkMode' => 'container:' . self::OLD]),
            self::inspectOf([]),
            self::noLabels(),
            ['NetworkMode' => 'vpn']
        );
        $this->assertNotNull($plan['error']);
    }

    #[Test]
    public function parsesSharedModesFromExtraParams(): void
    {
        $this->assertSame(
            ['NetworkMode' => 'vpn', 'IpcMode' => 'a.b', 'PidMode' => 'c_d'],
            DockerClient::parseSharedModes('--restart=always --net=container:vpn --ipc container:a.b --pid=container:c_d')
        );
        $this->assertSame(['NetworkMode' => 'vpn'], DockerClient::parseSharedModes('--network=container:vpn'));
        $this->assertSame([], DockerClient::parseSharedModes('--net=host --memory=1g'));
    }

    #[Test]
    public function staleIdWithoutLabelsIsAnError(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::child(['NetworkMode' => 'container:' . self::OLD]),
            self::inspectOf([]),
            self::noLabels()
        );
        $this->assertSame([], $plan['modes']);
        $this->assertStringContainsString('NetworkMode joins container aaaaaaaaaaaa, which no longer exists', $plan['error']);
    }

    private string $dir = '';

    protected function setUp(): void
    {
        $this->dir = sys_get_temp_dir() . '/dfm-ns-' . bin2hex(random_bytes(6));
        mkdir($this->dir);
        file_put_contents($this->dir . '/compose.yaml', "services: {}\n");
        file_put_contents($this->dir . '/override.yaml', "services: {}\n");
    }

    protected function tearDown(): void
    {
        @unlink($this->dir . '/compose.yaml');
        @unlink($this->dir . '/override.yaml');
        @rmdir($this->dir);
    }

    /** A Compose child of service `app` in project `stack`, its parent id dead. */
    private function composeChild(string $field = 'NetworkMode', array $extra = []): array
    {
        return self::child([$field => 'container:' . self::OLD], $extra + [
            'com.docker.compose.project' => 'stack',
            'com.docker.compose.service' => 'app',
            'com.docker.compose.project.working_dir' => $this->dir,
            'com.docker.compose.project.config_files' => $this->dir . '/compose.yaml',
            'com.docker.compose.depends_on' => 'vpn:service_started:false',
        ]);
    }

    /** A compose runner stub that returns $config and records its calls in $calls. */
    private static function composeSays(?array $config, ?array &$calls = null): callable
    {
        return function (string $project, string $dir, array $files) use ($config, &$calls): ?array {
            $calls[] = [$project, $dir, $files];
            return $config;
        };
    }

    private static function finder(array $perService): callable
    {
        return fn(array $labels): array => $perService[$labels['com.docker.compose.service']] ?? [];
    }

    private function plan(array $child, ?array $config, array $perService = [], array $known = [], ?array &$calls = null): array
    {
        return DockerClient::planSharedNamespaces(
            $child,
            self::inspectOf($known),
            self::finder($perService),
            [],
            self::composeSays($config, $calls)
        );
    }

    #[Test]
    public function aFailedComposeConfigNamesTheProjectAndPointsAtComposeUp(): void
    {
        $plan = $this->plan($this->composeChild(), null);

        $this->assertStringContainsString('(docker compose config failed for project stack)', (string) $plan['error']);
        $this->assertStringContainsString('Run `docker compose up -d` for the stack stack', (string) $plan['error']);
        $this->assertStringNotContainsString('from its template', (string) $plan['error']);
    }

    #[Test]
    public function aServiceWithNoUsableModeGivesAReasonAndPointsAtComposeUp(): void
    {
        $plan = $this->plan($this->composeChild(), ['services' => ['app' => []]]);

        $this->assertStringContainsString('(docker compose config for project stack gives app no usable network_mode parent)', (string) $plan['error']);
        $this->assertStringContainsString('docker compose up -d', (string) $plan['error']);
    }

    #[Test]
    public function aChildThatIsNotFromComposeStillPointsAtItsTemplate(): void
    {
        $plan = $this->plan(self::child(['NetworkMode' => 'container:' . self::OLD]), null);

        $this->assertStringContainsString('Recreate this container from its template', (string) $plan['error']);
    }

    private static function svc(string $name): array
    {
        return [['id' => self::NEW, 'name' => $name]];
    }

    #[Test]
    public function networkModeServiceResolvesToTheProjectsContainerOfThatService(): void
    {
        $calls = [];
        $plan = $this->plan(
            $this->composeChild(),
            ['services' => ['app' => ['network_mode' => 'service:vpn']]],
            ['vpn' => self::svc('stack-vpn-1')],
            [],
            $calls
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:stack-vpn-1'], $plan['modes']);
        $this->assertSame([['stack', $this->dir, [$this->dir . '/compose.yaml']]], $calls);
    }

    #[Test]
    public function serviceModeIgnoresDependsOnAndCreationTimes(): void
    {
        // network_mode: service:vpn, depends_on: db, and db is the newer container.
        $plan = $this->plan(
            $this->composeChild('NetworkMode', ['com.docker.compose.depends_on' => 'db:service_started:false']),
            ['services' => ['app' => ['network_mode' => 'service:vpn']]],
            ['vpn' => self::svc('stack-vpn-1'), 'db' => self::svc('stack-db-1')]
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:stack-vpn-1'], $plan['modes']);
    }

    #[Test]
    public function externalContainerModeNeverMovesToADependsOnService(): void
    {
        // network_mode: container:ext, depends_on: db. The db service has a container, but it is not the one named.
        $plan = $this->plan(
            $this->composeChild('NetworkMode', ['com.docker.compose.depends_on' => 'db:service_started:false']),
            ['services' => ['app' => ['network_mode' => 'container:ext']]],
            ['db' => self::svc('stack-db-1')]
        );
        $this->assertSame([], $plan['modes']);
        $this->assertStringContainsString('NetworkMode joins container aaaaaaaaaaaa, which no longer exists', $plan['error']);
    }

    #[Test]
    public function externalContainerModeResolvesWhenThatContainerExists(): void
    {
        $plan = $this->plan(
            $this->composeChild(),
            ['services' => ['app' => ['network_mode' => 'container:ext']]],
            [],
            ['ext' => ['Id' => self::NEW, 'Name' => '/ext']]
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:ext'], $plan['modes']);
    }

    #[Test]
    public function ipcServiceModeResolves(): void
    {
        $plan = $this->plan(
            $this->composeChild('IpcMode'),
            ['services' => ['app' => ['ipc' => 'service:vpn']]],
            ['vpn' => self::svc('stack-vpn-1')]
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['IpcMode' => 'container:stack-vpn-1'], $plan['modes']);
    }

    #[Test]
    public function pidServiceModeResolves(): void
    {
        $plan = $this->plan(
            $this->composeChild('PidMode'),
            ['services' => ['app' => ['pid' => 'service:vpn']]],
            ['vpn' => self::svc('stack-vpn-1')]
        );
        $this->assertSame(['PidMode' => 'container:stack-vpn-1'], $plan['modes']);
    }

    #[Test]
    public function serviceWithNoOrSeveralContainersIsRefused(): void
    {
        $two = [['id' => 'x', 'name' => 'a'], ['id' => 'y', 'name' => 'b']];
        foreach ([[], $two] as $found) {
            $plan = $this->plan(
                $this->composeChild(),
                ['services' => ['app' => ['network_mode' => 'service:vpn']]],
                ['vpn' => $found]
            );
            $this->assertNotNull($plan['error']);
        }
    }

    #[Test]
    public function aFailedOrUselessComposeAnswerIsRefused(): void
    {
        foreach ([
            null,
            [],
            ['services' => []],
            ['services' => ['app' => []]],
            ['services' => ['app' => ['network_mode' => 'host']]],
            ['services' => ['app' => ['network_mode' => 'service:']]],
        ] as $config) {
            $plan = $this->plan($this->composeChild(), $config, ['vpn' => self::svc('stack-vpn-1')]);
            $this->assertNotNull($plan['error'], json_encode($config));
        }
    }

    #[Test]
    public function badLabelsNeverReachCompose(): void
    {
        $ok = ['services' => ['app' => ['network_mode' => 'service:vpn']]];
        $cases = [
            'relative file' => ['com.docker.compose.project.config_files' => 'compose.yaml'],
            'missing file' => ['com.docker.compose.project.config_files' => $this->dir . '/nope.yaml'],
            'a directory as file' => ['com.docker.compose.project.config_files' => $this->dir],
            'one bad of two' => ['com.docker.compose.project.config_files' => $this->dir . '/compose.yaml,rel.yaml'],
            'empty files' => ['com.docker.compose.project.config_files' => ''],
            'relative dir' => ['com.docker.compose.project.working_dir' => 'stack'],
            'missing dir' => ['com.docker.compose.project.working_dir' => $this->dir . '/gone'],
            'bad project' => ['com.docker.compose.project' => 'a b; rm'],
            'no project' => ['com.docker.compose.project' => ''],
            'no service' => ['com.docker.compose.service' => ''],
        ];
        foreach ($cases as $name => $override) {
            $calls = [];
            $plan = $this->plan($this->composeChild('NetworkMode', $override), $ok, ['vpn' => self::svc('stack-vpn-1')], [], $calls);
            $this->assertNotNull($plan['error'], $name);
            $this->assertSame([], $calls, $name);
        }
    }

    #[Test]
    public function pathsAreNormalizedBeforeCompose(): void
    {
        $calls = [];
        $plan = $this->plan(
            $this->composeChild('NetworkMode', [
                'com.docker.compose.project.working_dir' => $this->dir . '/./x/..',
                'com.docker.compose.project.config_files' => $this->dir . '//compose.yaml,' . $this->dir . '/x/../override.yaml',
            ]),
            ['services' => ['app' => ['network_mode' => 'service:vpn']]],
            ['vpn' => self::svc('stack-vpn-1')],
            [],
            $calls
        );
        $this->assertNull($plan['error']);
        $this->assertSame([['stack', $this->dir, [$this->dir . '/compose.yaml', $this->dir . '/override.yaml']]], $calls);
    }

    #[Test]
    public function aMissingComposeBinaryOrBadFileRefuses(): void
    {
        // The real runner, with no usable compose answer for a file that is not a compose file.
        $this->assertNull(DockerClient::runComposeConfig('stack', $this->dir, [$this->dir . '/nope.yaml']));
    }

    #[Test]
    public function aOneOffLeftoverIsNeverTheParent(): void
    {
        $config = ['services' => ['app' => ['network_mode' => 'service:vpn']]];
        $oneoff = ['id' => self::NEW, 'name' => 'stack-vpn-run-1', 'oneoff' => true];
        $real = ['id' => 'dddd', 'name' => 'stack-vpn-1', 'oneoff' => false];

        $plan = $this->plan($this->composeChild(), $config, ['vpn' => [$oneoff]]);
        $this->assertNotNull($plan['error']);
        $this->assertSame([], $plan['modes']);

        $plan = $this->plan($this->composeChild(), $config, ['vpn' => [$oneoff, $real]]);
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:stack-vpn-1'], $plan['modes']);
    }

    /** A client whose list call answers $list, so the real findContainersByLabels runs over it. */
    private static function clientListing(array $list): DockerClient
    {
        return new class($list) extends DockerClient {
            public function __construct(private array $list)
            {
            }

            protected function request($method, $path, $data = null, $timeout = 5, $apiVersion = null)
            {
                return $this->list;
            }
        };
    }

    private static function listed(string $id, string $name, ?string $oneoff): array
    {
        return ['Id' => $id, 'Names' => ['/' . $name], 'Labels' => $oneoff === null ? [] : ['com.docker.compose.oneoff' => $oneoff]];
    }

    #[Test]
    public function theRealLabelLookupSkipsAOneOffWhenPickingAServiceParent(): void
    {
        $config = ['services' => ['app' => ['network_mode' => 'service:vpn']]];
        $find = fn(array $labels): array => self::clientListing([
            self::listed(self::NEW, 'stack-vpn-run-1', 'True'),
            self::listed('dddd', 'stack-vpn-1', 'False'),
        ])->findContainersByLabels($labels);

        $plan = DockerClient::planSharedNamespaces($this->composeChild(), self::inspectOf([]), $find, [], self::composeSays($config));
        $this->assertNull($plan['error']);
        $this->assertSame('container:stack-vpn-1', $plan['modes']['NetworkMode']);

        $onlyOneOff = fn(array $labels): array => self::clientListing([self::listed(self::NEW, 'stack-vpn-run-1', 'true')])->findContainersByLabels($labels);
        $plan = DockerClient::planSharedNamespaces($this->composeChild(), self::inspectOf([]), $onlyOneOff, [], self::composeSays($config));
        $this->assertNotNull($plan['error']);
    }

    #[Test]
    public function envFilesGoToComposeAndAMissingOneRefuses(): void
    {
        file_put_contents($this->dir . '/app.env', "K=1\n");
        $seen = null;
        $config = ['services' => ['app' => ['network_mode' => 'service:vpn']]];
        $run = function (string $labelValue) use (&$seen, $config): array {
            return DockerClient::planSharedNamespaces(
                $this->composeChild('NetworkMode', ['com.docker.compose.project.environment_file' => $labelValue]),
                self::inspectOf([]),
                self::finder(['vpn' => self::svc('stack-vpn-1')]),
                [],
                function (string $p, string $d, array $f, array $env) use (&$seen, $config): array {
                    $seen = $env;
                    return $config;
                }
            );
        };
        $plan = $run($this->dir . '/app.env,' . $this->dir . '//app.env');
        $this->assertNull($plan['error']);
        $this->assertSame([$this->dir . '/app.env', $this->dir . '/app.env'], $seen);

        $seen = null;
        foreach ([$this->dir . '/gone.env', 'relative.env', $this->dir . '/app.env,' . $this->dir . '/gone.env'] as $bad) {
            $plan = $run($bad);
            $this->assertStringContainsString('env file', (string) $plan['error'], $bad);
            $this->assertNull($seen, 'compose must not run');
        }
        @unlink($this->dir . '/app.env');
    }

    #[Test]
    public function composeFilesNotOnThisHostSayWhy(): void
    {
        $calls = [];
        $plan = $this->plan(
            $this->composeChild('NetworkMode', [
                'com.docker.compose.project.working_dir' => '/data/compose/3',
                'com.docker.compose.project.config_files' => '/data/compose/3/docker-compose.yml',
            ]),
            ['services' => ['app' => ['network_mode' => 'service:vpn']]],
            ['vpn' => self::svc('stack-vpn-1')],
            [],
            $calls
        );
        $this->assertSame([], $calls);
        $this->assertSame([], $plan['modes']);
        $this->assertStringContainsString('Compose files are not on this host', (string) $plan['error']);
        $this->assertStringContainsString('Recreate the stack stack from the tool that manages it', (string) $plan['error']);
        $this->assertStringNotContainsString('docker compose up -d', (string) $plan['error']);
    }

    /** @return array{0: ?string, 1: array} reason text and plan for a service:vpn child */
    private function refusedWithVpn(array $containers): array
    {
        $plan = $this->plan($this->composeChild(), ['services' => ['app' => ['network_mode' => 'service:vpn']]], ['vpn' => $containers]);
        return [(string) $plan['error'], $plan];
    }

    #[Test]
    public function aServiceWithNoContainerBlamesTheService(): void
    {
        [$error] = $this->refusedWithVpn([]);
        $this->assertStringContainsString('(service vpn has no container)', $error);
        $this->assertStringNotContainsString('no usable', $error);
        $this->assertStringContainsString('Run `docker compose up -d` for the stack stack', $error);
    }

    #[Test]
    public function aServiceWithSeveralContainersSaysHowMany(): void
    {
        [$error] = $this->refusedWithVpn([['id' => 'b1', 'name' => 'stack-vpn-1'], ['id' => 'b2', 'name' => 'stack-vpn-2']]);
        $this->assertStringContainsString('(service vpn has 2 containers)', $error);
    }

    #[Test]
    public function aServiceWithOnlyAOneOffContainerSaysSo(): void
    {
        [$error] = $this->refusedWithVpn([['id' => 'x1', 'name' => 'stack-vpn-run-1', 'oneoff' => true]]);
        $this->assertStringContainsString('(service vpn has only a one-off container)', $error);
    }

    #[Test]
    public function aContainerModeThatDoesNotExistNamesTheContainer(): void
    {
        $plan = $this->plan($this->composeChild(), ['services' => ['app' => ['network_mode' => 'container:ext']]]);
        $this->assertStringContainsString('(container ext does not exist)', (string) $plan['error']);
    }

    #[Test]
    public function theChosenParentIsLoggedWhenALoggerIsGiven(): void
    {
        $lines = [];
        $plan = DockerClient::planSharedNamespaces(
            $this->composeChild(),
            self::inspectOf([]),
            self::finder(['vpn' => self::svc('stack-vpn-1')]),
            [],
            self::composeSays(['services' => ['app' => ['network_mode' => 'service:vpn']]]),
            function (string $m) use (&$lines): void {
                $lines[] = $m;
            }
        );
        $this->assertNull($plan['error']);
        $this->assertCount(1, $lines);
        $this->assertStringContainsString('will join stack-vpn-1', $lines[0]);
    }

    #[Test]
    public function composeRunsOnceForAllThreeFields(): void
    {
        $calls = [];
        $child = self::child(
            ['NetworkMode' => 'container:' . self::OLD, 'IpcMode' => 'container:' . self::OLD, 'PidMode' => 'container:' . self::OLD],
            $this->composeChild()['Config']['Labels']
        );
        $plan = DockerClient::planSharedNamespaces(
            $child,
            self::inspectOf([]),
            self::finder(['vpn' => self::svc('stack-vpn-1')]),
            [],
            self::composeSays(['services' => ['app' => ['network_mode' => 'service:vpn', 'ipc' => 'service:vpn', 'pid' => 'service:vpn']]], $calls)
        );
        $this->assertNull($plan['error']);
        $this->assertCount(3, $plan['modes']);
        $this->assertCount(1, $calls);
    }

    #[Test]
    public function aChildWithoutAProjectLabelIsRefusedWithoutCompose(): void
    {
        $calls = [];
        $plan = $this->plan(self::child(['NetworkMode' => 'container:' . self::OLD]), ['services' => []], [], [], $calls);
        $this->assertNotNull($plan['error']);
        $this->assertSame([], $calls);
    }

    private static function recreateClient(array $inspect, array $images, array $others = []): object
    {
        return new class($inspect, $images, $others) extends DockerClient {
            public array $calls = [];
            public ?array $created = null;

            public function __construct(private array $inspect, private array $images, private array $others)
            {
            }

            public function inspectContainerRaw($id)
            {
                return $id === 'child' || $id === $this->inspect['Id'] ? $this->inspect : ($this->others[$id] ?? null);
            }

            public function getImageInfo($imageId)
            {
                return $this->images[$imageId] ?? null;
            }

            public function sweepProbes(?int $now = null): void
            {
                $this->calls[] = 'sweep';
            }

            public function getDaemonApiVersion(): ?string
            {
                return '1.44';
            }

            public function findContainersByLabels(array $labels)
            {
                return [];
            }

            public function stopContainer($id, $timeout = 10)
            {
                $this->calls[] = 'stop';
                return true;
            }

            public function renameContainer($id, $newName)
            {
                return true;
            }

            public function createContainer($name, $config, $apiVersion = null)
            {
                $this->created = $config;
                $this->calls[] = 'create';
                return 'newid';
            }

            public function startContainer($id)
            {
                return true;
            }

            public function removeContainer($id, $force = false, $volumes = false, $timeout = 5)
            {
                return true;
            }
        };
    }

    private static function runningChild(string $imageId, array $host = []): array
    {
        return [
            'Id' => 'cccc',
            'Name' => '/child',
            'Image' => $imageId,
            'State' => ['Running' => true],
            'Config' => ['Image' => 'repo/app:latest', 'Labels' => []],
            'HostConfig' => $host,
        ];
    }

    #[Test]
    public function a_container_that_cannot_be_recreated_gets_no_probe_sweep_and_is_not_stopped(): void
    {
        $images = ['sha256:old' => ['Id' => 'sha256:old', 'Config' => ['Env' => []]]];
        $client = self::recreateClient(self::runningChild('sha256:old', ['NetworkMode' => 'container:gone']), $images);
        $result = $client->recreateContainer('child');
        $this->assertFalse($result['success']);
        $this->assertStringContainsString('no longer exists', $result['error']);
        $this->assertSame([], $client->calls);
    }
}
