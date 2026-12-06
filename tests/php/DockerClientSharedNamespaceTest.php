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

    // The child was created at 1767225610 (unix seconds).
    private const NEWER = 1767225710;
    private const OLDER = 1767225510;

    private static function child(array $host, array $labels = []): array
    {
        return ['Id' => 'cccc', 'Created' => '2026-01-01T00:00:10.123456789Z', 'Config' => ['Labels' => $labels], 'HostConfig' => $host];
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
    public function staleIdResolvesThroughTheComposeDependency(): void
    {
        $asked = null;
        $plan = DockerClient::planSharedNamespaces(
            self::child(
                ['NetworkMode' => 'container:' . self::OLD],
                ['com.docker.compose.project' => 'stack', 'com.docker.compose.depends_on' => 'vpn:service_started:true']
            ),
            self::inspectOf([]),
            function (array $labels) use (&$asked): array {
                $asked = $labels;
                return [['id' => self::NEW, 'name' => 'stack-vpn-1', 'created' => self::NEWER]];
            }
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:stack-vpn-1'], $plan['modes']);
        $this->assertSame(['com.docker.compose.project' => 'stack', 'com.docker.compose.service' => 'vpn'], $asked);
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

    /** A finder that answers per Compose service: service => list of ['id', 'name', 'created']. */
    private static function byService(array $perService, ?array &$asked = null): callable
    {
        return function (array $labels) use ($perService, &$asked): array {
            $asked[] = $labels['com.docker.compose.service'];
            return $perService[$labels['com.docker.compose.service']] ?? [];
        };
    }

    private static function composeChild(string $dependsOn): array
    {
        return self::child(
            ['NetworkMode' => 'container:' . self::OLD],
            ['com.docker.compose.project' => 'stack', 'com.docker.compose.depends_on' => $dependsOn]
        );
    }

    #[Test]
    public function serviceModeWithAnExplicitDependsOnOnTheSameServiceResolves(): void
    {
        // network_mode: service:vpn plus depends_on on vpn: Compose writes restart false.
        $plan = DockerClient::planSharedNamespaces(
            self::composeChild('vpn:service_healthy:false'),
            self::inspectOf([]),
            self::byService(['vpn' => [['id' => self::NEW, 'name' => 'stack-vpn-1', 'created' => self::NEWER]]])
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:stack-vpn-1'], $plan['modes']);
    }

    #[Test]
    public function externalParentWithDependsOnOnAnOlderServiceIsRefused(): void
    {
        // network_mode: container:<other> with depends_on: [db]. db was created before the child.
        $plan = DockerClient::planSharedNamespaces(
            self::composeChild('db:service_started:false'),
            self::inspectOf([]),
            self::byService(['db' => [['id' => self::NEW, 'name' => 'stack-db-1', 'created' => self::OLDER]]])
        );
        $this->assertSame([], $plan['modes']);
        $this->assertStringContainsString('NetworkMode joins container', $plan['error']);
    }

    #[Test]
    public function externalParentWithRestartTrueOnAnOlderServiceIsRefused(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::composeChild('db:service_started:true'),
            self::inspectOf([]),
            self::byService(['db' => [['id' => self::NEW, 'name' => 'stack-db-1', 'created' => self::OLDER]]])
        );
        $this->assertSame([], $plan['modes']);
        $this->assertNotNull($plan['error']);
    }

    #[Test]
    public function aCreationTimeEqualToTheChildsIsNotNewer(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::composeChild('db:service_started:false'),
            self::inspectOf([]),
            self::byService(['db' => [['id' => self::NEW, 'name' => 'stack-db-1', 'created' => 1767225610]]])
        );
        $this->assertNotNull($plan['error']);
    }

    #[Test]
    public function twoNewerCandidatesAreRefused(): void
    {
        $asked = [];
        $plan = DockerClient::planSharedNamespaces(
            self::composeChild('vpn:service_started:true,db:service_healthy:false'),
            self::inspectOf([]),
            self::byService([
                'vpn' => [['id' => self::NEW, 'name' => 'stack-vpn-1', 'created' => self::NEWER]],
                'db' => [['id' => self::OLD, 'name' => 'stack-db-1', 'created' => self::NEWER]],
            ], $asked)
        );
        $this->assertSame([], $plan['modes']);
        $this->assertStringContainsString('NetworkMode joins container', $plan['error']);
        $this->assertSame(['vpn', 'db'], $asked);
    }

    #[Test]
    public function oneNewerCandidateAmongSeveralServicesResolves(): void
    {
        $plan = DockerClient::planSharedNamespaces(
            self::composeChild('db:service_started:false,vpn:service_started:true'),
            self::inspectOf([]),
            self::byService([
                'db' => [['id' => self::OLD, 'name' => 'stack-db-1', 'created' => self::OLDER]],
                'vpn' => [['id' => self::NEW, 'name' => 'stack-vpn-1', 'created' => self::NEWER]],
            ])
        );
        $this->assertNull($plan['error']);
        $this->assertSame(['NetworkMode' => 'container:stack-vpn-1'], $plan['modes']);
    }

    #[Test]
    public function aChildWithoutACreatedTimeIsRefused(): void
    {
        $child = self::composeChild('vpn:service_started:true');
        unset($child['Created']);
        $plan = DockerClient::planSharedNamespaces(
            $child,
            self::inspectOf([]),
            self::byService(['vpn' => [['id' => self::NEW, 'name' => 'stack-vpn-1', 'created' => self::NEWER]]])
        );
        $this->assertNotNull($plan['error']);
    }

    #[Test]
    public function staleIdWithNoOrManyMatchingContainersIsAnError(): void
    {
        $labels = ['com.docker.compose.project' => 'stack', 'com.docker.compose.depends_on' => 'vpn:service_started:true'];
        $two = [['id' => 'x', 'name' => 'a', 'created' => self::NEWER], ['id' => 'y', 'name' => 'b', 'created' => self::NEWER]];
        foreach ([[], $two] as $found) {
            $plan = DockerClient::planSharedNamespaces(
                self::child(['PidMode' => 'container:' . self::OLD], $labels),
                self::inspectOf([]),
                fn(array $l): array => $found
            );
            $this->assertNotNull($plan['error']);
        }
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
