<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/DockerClient.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/TailscaleStatus.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

final class TailscaleStatusTest extends TestCase
{
    /** @var string[] */
    private array $cleanupPaths = [];

    protected function tearDown(): void
    {
        foreach (array_reverse($this->cleanupPaths) as $path) {
            if (is_file($path)) {
                @unlink($path);
            }
        }
        $this->cleanupPaths = [];
    }

    private function tempPath(string $suffix): string
    {
        $path = sys_get_temp_dir() . '/ts_test_' . bin2hex(random_bytes(6)) . $suffix;
        $this->cleanupPaths[] = $path;
        return $path;
    }

    #[Test]
    public function parsesRunningHostStatusJsonAndProtectsOnlinePeers(): void
    {
        $json = json_encode([
            'BackendState' => 'Running',
            'MagicDNSSuffix' => 'example.ts.net',
            'CurrentTailnet' => ['MagicDNSEnabled' => true],
            'Self' => [
                'DNSName' => 'tower.example.ts.net.',
                'TailscaleIPs' => ['fd7a:115c:a1e0::1', '100.64.0.10'],
            ],
            'Peer' => [
                'active' => [
                    'HostName' => 'Grafana',
                    'DNSName' => 'grafana.example.ts.net.',
                    'Online' => true,
                ],
                'stale' => [
                    'HostName' => 'grafana',
                    'DNSName' => 'grafana-old.example.ts.net.',
                    'Online' => false,
                ],
                'nullable' => [
                    'HostName' => 'nullonline',
                    'DNSName' => 'nullonline.example.ts.net.',
                    'Online' => null,
                ],
                'nameless' => [
                    'HostName' => '',
                    'DNSName' => 'ignored.example.ts.net.',
                    'Online' => true,
                ],
            ],
        ]);

        $parsed = TailscaleStatus::parseHostStatusJson((string) $json);

        $this->assertTrue($parsed['enabled']);
        $this->assertSame('tower.example.ts.net', $parsed['hostFqdn']);
        $this->assertSame('100.64.0.10', $parsed['hostIp']);
        $this->assertSame('example.ts.net', $parsed['magicDns']);
        $this->assertTrue($parsed['magicDnsEnabled']);
        $this->assertSame([
            'dnsName' => 'grafana.example.ts.net',
            'magicDnsEnabled' => true,
            'online' => true,
        ], $parsed['peers']['grafana']);
        $this->assertNull($parsed['peers']['nullonline']['online']);
        $this->assertCount(2, $parsed['peers']);
    }

    #[Test]
    public function respectsExplicitMagicDnsDisabledEvenWhenSuffixPresent(): void
    {
        $json = json_encode([
            'BackendState' => 'Running',
            'MagicDNSSuffix' => 'example.ts.net',
            'CurrentTailnet' => ['MagicDNSEnabled' => false],
            'Self' => [
                'DNSName' => 'tower.example.ts.net.',
                'TailscaleIPs' => ['100.64.0.10'],
            ],
            'Peer' => [
                'p1' => [
                    'HostName' => 'plex',
                    'DNSName' => 'plex.example.ts.net.',
                    'Online' => true,
                ],
            ],
        ]);

        $parsed = TailscaleStatus::parseHostStatusJson((string) $json);

        $this->assertTrue($parsed['enabled']);
        $this->assertFalse($parsed['magicDnsEnabled']);
        $this->assertSame('', $parsed['hostFqdn']);
        $this->assertSame('', $parsed['magicDns']);
        $this->assertSame('100.64.0.10', $parsed['hostIp']);
        $this->assertFalse($parsed['peers']['plex']['magicDnsEnabled']);
    }

    #[Test]
    public function treatsStoppedMalformedOrArrayHostStatusAsDisabled(): void
    {
        $stopped = TailscaleStatus::parseHostStatusJson((string) json_encode([
            'BackendState' => 'Stopped',
            'Self' => ['DNSName' => 'tower.example.ts.net.'],
        ]));
        $this->assertFalse($stopped['enabled']);
        $this->assertSame('', $stopped['hostFqdn']);

        $this->assertFalse(TailscaleStatus::parseHostStatusJson('{not-json')['enabled']);
        $this->assertFalse(TailscaleStatus::parseHostStatusJson('[]')['enabled']);
    }

    #[Test]
    public function parsesLanInterfaceStateAndIgnoresLinkLocal(): void
    {
        $up = TailscaleStatus::parseLanInterfaceFromIpBr("br0              UP             192.168.1.10/24 192.168.1.11/24 \n");
        $this->assertSame(['ip' => '192.168.1.10', 'up' => true], $up);

        $down = TailscaleStatus::parseLanInterfaceFromIpBr("eth0             DOWN           10.0.0.5/24\n");
        $this->assertSame(['ip' => '10.0.0.5', 'up' => false], $down);

        $apipa = TailscaleStatus::parseLanInterfaceFromIpBr("eth0             UP             169.254.12.34/16\n");
        $this->assertSame(['ip' => '', 'up' => false], $apipa);

        $this->assertSame('', TailscaleStatus::parseLanIpFromIpBr(''));
    }

    #[Test]
    public function parsesUnraidContainerCacheJsonIncludingNumericNamesAndNullOnline(): void
    {
        $json = json_encode([
            'containers' => [
                'grafana' => [
                    'data' => [
                        'CurrentTailnet' => ['MagicDNSEnabled' => true],
                        'Self' => [
                            'DNSName' => 'grafana.example.ts.net.',
                            'Online' => true,
                        ],
                    ],
                ],
                'booting' => [
                    'data' => [
                        'CurrentTailnet' => ['MagicDNSEnabled' => true],
                        'Self' => [
                            'DNSName' => '',
                            'Online' => null,
                        ],
                    ],
                ],
                '8080' => [
                    'data' => [
                        'CurrentTailnet' => ['MagicDNSEnabled' => true],
                        'Self' => [
                            'DNSName' => 'num8080.example.ts.net.',
                            'Online' => true,
                        ],
                    ],
                ],
            ],
        ]);

        $parsed = TailscaleStatus::parseContainerCacheJson((string) $json);
        $this->assertTrue($parsed['valid']);

        $this->assertSame([
            'dnsName' => 'grafana.example.ts.net',
            'magicDnsEnabled' => true,
            'online' => true,
        ], $parsed['map']['grafana']);

        $this->assertSame([
            'dnsName' => null,
            'magicDnsEnabled' => true,
            'online' => null,
        ], $parsed['map']['booting']);

        $this->assertSame('num8080.example.ts.net', $parsed['map']['8080']['dnsName']);

        $emptyContainers = TailscaleStatus::parseContainerCacheJson('{"containers":[]}');
        $this->assertTrue($emptyContainers['valid']);
        $this->assertSame([], $emptyContainers['map']);

        $this->assertFalse(TailscaleStatus::parseContainerCacheJson('{corrupt')['valid']);
        $this->assertFalse(TailscaleStatus::parseContainerCacheJson('[]')['valid']);
    }

    #[Test]
    public function readContainerTailscaleMapTreatsMissingEmptyAndCorruptAsInvalid(): void
    {
        $missing = TailscaleStatus::readContainerTailscaleMap('/nonexistent/unraid-tailscale-status.json');
        $this->assertFalse($missing['valid']);
        $this->assertSame([], $missing['map']);

        $emptyPath = $this->tempPath('_empty.json');
        file_put_contents($emptyPath, '');
        $this->assertFalse(TailscaleStatus::readContainerTailscaleMap($emptyPath)['valid']);

        $corruptPath = $this->tempPath('_corrupt.json');
        file_put_contents($corruptPath, '{"containers":');
        $this->assertFalse(TailscaleStatus::readContainerTailscaleMap($corruptPath)['valid']);

        $validPath = $this->tempPath('_valid.json');
        file_put_contents($validPath, (string) json_encode([
            'containers' => [
                'plex' => [
                    'data' => [
                        'CurrentTailnet' => ['MagicDNSEnabled' => true],
                        'Self' => ['DNSName' => 'plex.example.ts.net.', 'Online' => true],
                    ],
                ],
            ],
        ]));
        $loaded = TailscaleStatus::readContainerTailscaleMap($validPath);
        $this->assertTrue($loaded['valid']);
        $this->assertSame('plex.example.ts.net', $loaded['map']['plex']['dnsName']);
    }

    #[Test]
    public function resolveContainerTailscaleCoversCacheHitSuppressionFallbackAndShortCircuit(): void
    {
        $loaderCalls = 0;
        $peers = [
            'grafana' => ['dnsName' => 'grafana.example.ts.net', 'magicDnsEnabled' => true, 'online' => true],
            'sonarr' => ['dnsName' => 'sonarr.example.ts.net', 'magicDnsEnabled' => true, 'online' => true],
        ];
        $loader = static function () use (&$loaderCalls, $peers): array {
            $loaderCalls++;
            return $peers;
        };

        $validCache = [
            'valid' => true,
            'map' => [
                'grafana' => ['dnsName' => 'grafana-cache.example.ts.net', 'magicDnsEnabled' => true, 'online' => true],
            ],
        ];
        $invalidCache = ['valid' => false, 'map' => []];

        // 1. Cache hit never calls host peer loader
        $hit = TailscaleStatus::resolveContainerTailscale('grafana', [], $validCache, $loader);
        $this->assertSame('grafana-cache.example.ts.net', $hit['dnsName']);
        $this->assertSame(0, $loaderCalls);

        // 2. Valid cache + absent container suppresses fallback even with hostname label
        $absent = TailscaleStatus::resolveContainerTailscale(
            'sonarr',
            ['net.unraid.docker.tailscale.hostname' => 'sonarr'],
            $validCache,
            $loader
        );
        $this->assertNull($absent);
        $this->assertSame(0, $loaderCalls);

        // 3. Invalid cache + no Tailscale labels short-circuits without calling loader
        $noLabel = TailscaleStatus::resolveContainerTailscale('plain', [], $invalidCache, $loader);
        $this->assertNull($noLabel);
        $this->assertSame(0, $loaderCalls);

        // 4. Invalid cache + hostname label matches peer case-insensitively
        $byHost = TailscaleStatus::resolveContainerTailscale(
            'my-grafana',
            ['net.unraid.docker.tailscale.hostname' => 'Grafana'],
            $invalidCache,
            $loader
        );
        $this->assertSame('grafana.example.ts.net', $byHost['dnsName']);
        $this->assertSame(1, $loaderCalls);

        // 5. Invalid cache + webui label without hostname label falls back to container name
        $byName = TailscaleStatus::resolveContainerTailscale(
            'sonarr',
            ['net.unraid.docker.tailscale.webui' => 'https://[hostname][magicdns]/'],
            $invalidCache,
            $loader
        );
        $this->assertSame('sonarr.example.ts.net', $byName['dnsName']);
        $this->assertSame(2, $loaderCalls);
    }

    #[Test]
    public function getHostNetworkInfoCachesExpiresRefreshesOnCorruptAndPrefersUpInterface(): void
    {
        $cachePath = $this->tempPath('_host.json');
        $calls = 0;
        $runner = static function (array $cmd) use (&$calls): array {
            $calls++;
            if ($cmd[0] === 'tailscale') {
                return [
                    'exit_code' => 0,
                    'stdout' => (string) json_encode([
                        'BackendState' => 'Running',
                        'MagicDNSSuffix' => 'example.ts.net',
                        'CurrentTailnet' => ['MagicDNSEnabled' => true],
                        'Self' => [
                            'DNSName' => 'tower.example.ts.net.',
                            'TailscaleIPs' => ['100.64.0.10'],
                        ],
                        'Peer' => [
                            'p1' => ['HostName' => 'plex', 'DNSName' => 'plex.example.ts.net.', 'Online' => true],
                        ],
                    ]),
                    'stderr' => '',
                    'timed_out' => false,
                ];
            }
            // Wired eth0 is DOWN while wlan0 is UP — should pick wlan0!
            if ($cmd[0] === 'ip' && ($cmd[5] ?? '') === 'eth0') {
                return ['exit_code' => 0, 'stdout' => "eth0             DOWN           10.0.0.5/24\n", 'stderr' => '', 'timed_out' => false];
            }
            if ($cmd[0] === 'ip' && ($cmd[5] ?? '') === 'wlan0') {
                return ['exit_code' => 0, 'stdout' => "wlan0            UP             192.168.50.10/24\n", 'stderr' => '', 'timed_out' => false];
            }
            return ['exit_code' => 1, 'stdout' => '', 'stderr' => '', 'timed_out' => false];
        };

        $first = TailscaleStatus::getHostNetworkInfo($cachePath, $runner);
        $callsAfterFirst = $calls;
        $second = TailscaleStatus::getHostNetworkInfo($cachePath, $runner);
        $peers = TailscaleStatus::getHostPeers($cachePath, $runner);

        $this->assertSame('192.168.50.10', $first['server_lan_ip']);
        $this->assertSame($first, $second);
        $this->assertSame('plex.example.ts.net', $peers['plex']['dnsName']);
        $this->assertSame($callsAfterFirst, $calls);

        // Expire cache by backdating mtime > 30s
        touch($cachePath, time() - 35);
        TailscaleStatus::getHostNetworkInfo($cachePath, $runner);
        $this->assertGreaterThan($callsAfterFirst, $calls);

        // Future mtime (negative clock step) forces refresh
        $callsBeforeFuture = $calls;
        touch($cachePath, time() + 60);
        TailscaleStatus::getHostNetworkInfo($cachePath, $runner);
        $this->assertGreaterThan($callsBeforeFuture, $calls);

        // Incomplete/corrupt cached JSON forces refresh
        $callsBeforeCorrupt = $calls;
        file_put_contents($cachePath, '{"enabled":true,"lanIp":"1.2.3.4"}');
        TailscaleStatus::getHostNetworkInfo($cachePath, $runner);
        $this->assertGreaterThan($callsBeforeCorrupt, $calls);

        // Bypassing disk cache with null always runs
        $callsBeforeBypass = $calls;
        TailscaleStatus::getHostNetworkInfo(null, $runner);
        $this->assertGreaterThan($callsBeforeBypass, $calls);
    }

    #[Test]
    public function returnsLanIpEvenWhenTailscaleCommandFailsOrTimesOut(): void
    {
        $runner = static function (array $cmd): ?array {
            if ($cmd[0] === 'tailscale') {
                return ['exit_code' => -1, 'stdout' => '', 'stderr' => '', 'timed_out' => true];
            }
            if ($cmd[0] === 'ip' && ($cmd[5] ?? '') === 'br0') {
                return ['exit_code' => 0, 'stdout' => "br0 UP 192.168.1.20/24\n", 'stderr' => '', 'timed_out' => false];
            }
            return null;
        };

        $info = TailscaleStatus::getHostNetworkInfo(null, $runner);
        $this->assertSame([
            'tailscale_enabled' => '0',
            'tailscale_host_fqdn' => '',
            'tailscale_host_ip' => '',
            'tailscale_magicdns' => '',
            'server_lan_ip' => '192.168.1.20',
        ], $info);
    }

    #[Test]
    public function validatesNonTailscaleWebuiHostSetting(): void
    {
        $this->assertTrue(dfmIsValidNonTailscaleWebuiHost('auto'));
        $this->assertTrue(dfmIsValidNonTailscaleWebuiHost('tailscale'));
        $this->assertTrue(dfmIsValidNonTailscaleWebuiHost('lan'));
        $this->assertFalse(dfmIsValidNonTailscaleWebuiHost('invalid'));
        $this->assertFalse(dfmIsValidNonTailscaleWebuiHost(true));
        $this->assertFalse(dfmIsValidNonTailscaleWebuiHost(null));
    }

    #[Test]
    public function dockerClientMapsNetworkDriversAndAttachesTailscaleInListContainers(): void
    {
        $client = new class extends DockerClient {
            public $networksResponse = [];
            public array $containersResponse = [];
            public array $tsCache = ['valid' => false, 'map' => []];
            public array $hostPeers = [];
            public int $hostPeersCalls = 0;

            public function __construct() {}

            protected function request($method, $path, $data = null, $timeout = 5, $apiVersion = null)
            {
                if ($path === '/networks') {
                    return $this->networksResponse;
                }
                if (strpos($path, '/containers/json') === 0) {
                    return $this->containersResponse;
                }
                return false;
            }

            protected function getContainerFactsMap(array $ids)
            {
                return [];
            }

            protected function getAutostartMap()
            {
                return [];
            }

            protected function readContainerTailscaleCache(): array
            {
                return $this->tsCache;
            }

            protected function loadHostTailscalePeers(): array
            {
                $this->hostPeersCalls++;
                return $this->hostPeers;
            }
        };

        // 1. getNetworkDriverMap handles valid, malformed, and failed /networks responses
        $client->networksResponse = [
            ['Name' => 'bridge', 'Driver' => 'bridge'],
            ['Name' => 'br0', 'Driver' => 'macvlan'],
            ['Name' => '', 'Driver' => 'ipvlan'],
            'malformed',
        ];
        $this->assertSame(['bridge' => 'bridge', 'br0' => 'macvlan'], $client->getNetworkDriverMap());

        $client->networksResponse = false;
        $this->assertSame([], $client->getNetworkDriverMap());

        // 2. listContainers attaches networkDriver + tailscale via cache and lazy peer fallback
        $client->networksResponse = [
            ['Name' => 'br0', 'Driver' => 'macvlan'],
            ['Name' => 'proxynet', 'Driver' => 'bridge'],
        ];
        $client->containersResponse = [
            [
                'Id' => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                'Names' => ['/grafana'],
                'Image' => 'grafana/grafana:latest',
                'Command' => '/run.sh',
                'Created' => 1700000000,
                'State' => 'running',
                'Status' => 'Up 1 hour',
                'Ports' => [],
                'Labels' => ['net.unraid.docker.tailscale.hostname' => 'Grafana'],
                'HostConfig' => ['NetworkMode' => 'proxynet'],
                'Mounts' => [],
                'NetworkSettings' => ['Networks' => ['proxynet' => ['IPAddress' => '172.18.0.5']]],
            ],
            [
                'Id' => 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                'Names' => ['/pihole'],
                'Image' => 'pihole/pihole:latest',
                'Command' => '/s6-init',
                'Created' => 1700000000,
                'State' => 'running',
                'Status' => 'Up 1 hour',
                'Ports' => [],
                'Labels' => ['net.unraid.docker.tailscale.webui' => 'https://[hostname][magicdns]/'],
                'HostConfig' => ['NetworkMode' => 'br0'],
                'Mounts' => [],
                'NetworkSettings' => ['Networks' => ['br0' => ['IPAddress' => '192.168.1.53']]],
            ],
        ];
        $client->tsCache = ['valid' => false, 'map' => []];
        $client->hostPeers = [
            'grafana' => ['dnsName' => 'grafana.example.ts.net', 'magicDnsEnabled' => true, 'online' => true],
            'pihole' => ['dnsName' => 'pihole.example.ts.net', 'magicDnsEnabled' => true, 'online' => true],
        ];

        $listed = $client->listContainers();
        $this->assertCount(2, $listed);
        $this->assertSame('bridge', $listed[0]['networkDriver']);
        $this->assertSame('grafana.example.ts.net', $listed[0]['tailscale']['dnsName']);
        $this->assertSame('macvlan', $listed[1]['networkDriver']);
        $this->assertSame('pihole.example.ts.net', $listed[1]['tailscale']['dnsName']);
        // Peer loader is shared lazily across both containers (called once)
        $this->assertSame(1, $client->hostPeersCalls);

        // 3. Valid cache hits without invoking hostPeers again
        $client->tsCache = [
            'valid' => true,
            'map' => [
                'grafana' => ['dnsName' => 'cached.example.ts.net', 'magicDnsEnabled' => true, 'online' => true],
            ],
        ];
        $listedCached = $client->listContainers();
        $this->assertSame('cached.example.ts.net', $listedCached[0]['tailscale']['dnsName']);
        $this->assertNull($listedCached[1]['tailscale']);
        $this->assertSame(1, $client->hostPeersCalls);
    }

    #[Test]
    public function settingsEndpointAndPageWireTailscaleSettings(): void
    {
        $pluginDir = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern';
        $settingsApi = (string) file_get_contents($pluginDir . '/api/settings.php');
        $this->assertMatchesRegularExpression('/\$allowedKeys\s*=\s*\[[^\]]*\'use_tailscale_webui\'/s', $settingsApi);
        $this->assertMatchesRegularExpression('/\$allowedKeys\s*=\s*\[[^\]]*\'non_tailscale_webui_host\'/s', $settingsApi);
        $this->assertMatchesRegularExpression('/\$checkboxKeys\s*=\s*\[[^\]]*\'use_tailscale_webui\'/', $settingsApi);
        $this->assertStringContainsString('dfmIsValidNonTailscaleWebuiHost', $settingsApi);
        $this->assertStringContainsString('TailscaleStatus::getHostNetworkInfo()', $settingsApi);

        $page = (string) file_get_contents($pluginDir . '/DockerFolders.page');
        $this->assertStringContainsString("saveSetting('use_tailscale_webui'", $page);
        $this->assertStringContainsString("saveSetting('non_tailscale_webui_host'", $page);
        foreach (NON_TAILSCALE_WEBUI_HOSTS as $mode) {
            $this->assertStringContainsString("'{$mode}' =>", $page);
        }
    }
}
