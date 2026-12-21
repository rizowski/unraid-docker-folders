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
 * Pulls and update checks send the docker CLI login as X-Registry-Auth, because
 * the daemon does not read ~/.docker/config.json itself (issue #69).
 */
final class RegistryAuthTest extends TestCase
{
    private string $config;

    protected function setUp(): void
    {
        $this->config = tempnam(sys_get_temp_dir(), 'dfm-docker-config-');
    }

    protected function tearDown(): void
    {
        @unlink($this->config);
    }

    private function writeConfig(array $auths, array $extra = []): void
    {
        file_put_contents($this->config, json_encode(['auths' => $auths] + $extra));
    }

    /** Decode the header the way the daemon does: base64url JSON. */
    private function decodeHeader(?string $header): array
    {
        $this->assertNotNull($header);
        $this->assertStringStartsWith('X-Registry-Auth: ', $header);
        $value = substr($header, strlen('X-Registry-Auth: '));
        $this->assertDoesNotMatchRegularExpression('/[+\/]/', $value, 'must be base64url, not standard base64');
        return json_decode(base64_decode(strtr($value, '-_', '+/'), true), true);
    }

    #[Test]
    public function usesTheGhcrLoginForAGhcrImage(): void
    {
        $this->writeConfig(['ghcr.io' => ['auth' => base64_encode('someone:ghp_secret')]]);
        $auth = $this->decodeHeader(dfmRegistryAuthHeader('ghcr.io/someone/private-app:latest', $this->config));
        $this->assertSame(['username' => 'someone', 'password' => 'ghp_secret', 'serveraddress' => 'ghcr.io'], $auth);
    }

    #[Test]
    public function matchesTheRegistryHostCaseInsensitivelyAndWithAPort(): void
    {
        $this->writeConfig(['registry.local:5000' => ['auth' => base64_encode('u:p')]]);
        $auth = dfmRegistryAuthConfig('Registry.Local:5000/team/app:1.2', $this->config);
        $this->assertSame('registry.local:5000', $auth['serveraddress']);
        $this->assertSame('u', $auth['username']);
    }

    #[Test]
    public function acceptsAnHttpsPrefixedKey(): void
    {
        $this->writeConfig(['https://ghcr.io' => ['auth' => base64_encode('u:p')]]);
        $this->assertSame('p', dfmRegistryAuthConfig('ghcr.io/u/app', $this->config)['password']);
    }

    #[Test]
    public function mapsDockerHubImagesToTheIndexKey(): void
    {
        $this->writeConfig(['https://index.docker.io/v1/' => ['auth' => base64_encode('hubuser:hubtoken')]]);
        foreach (['linuxserver/plex:latest', 'nginx', 'docker.io/library/nginx:1'] as $image) {
            $auth = dfmRegistryAuthConfig($image, $this->config);
            $this->assertSame('hubuser', $auth['username'], $image);
            $this->assertSame('https://index.docker.io/v1/', $auth['serveraddress'], $image);
        }
    }

    #[Test]
    public function passesAnIdentityTokenThrough(): void
    {
        $this->writeConfig(['ghcr.io' => ['auth' => base64_encode('u:p'), 'identitytoken' => 'tok']]);
        $this->assertSame(['identitytoken' => 'tok', 'serveraddress' => 'ghcr.io'], dfmRegistryAuthConfig('ghcr.io/u/app', $this->config));
    }

    #[Test]
    public function keepsAColonInThePassword(): void
    {
        $this->writeConfig(['ghcr.io' => ['auth' => base64_encode('u:pa:ss')]]);
        $this->assertSame('pa:ss', dfmRegistryAuthConfig('ghcr.io/u/app', $this->config)['password']);
    }

    #[Test]
    public function sendsNothingForAnotherRegistrysLogin(): void
    {
        $this->writeConfig(['ghcr.io' => ['auth' => base64_encode('u:p')]]);
        $this->assertNull(dfmRegistryAuthHeader('lscr.io/linuxserver/plex:latest', $this->config));
        $this->assertNull(dfmRegistryAuthHeader('linuxserver/plex:latest', $this->config));
    }

    #[Test]
    public function sendsNothingWithoutAUsableConfig(): void
    {
        $this->assertNull(dfmRegistryAuthHeader('ghcr.io/u/app', '/nonexistent/config.json'));
        file_put_contents($this->config, 'not json');
        $this->assertNull(dfmRegistryAuthHeader('ghcr.io/u/app', $this->config));
        // A credential helper is not run; the image is pulled anonymously as before.
        $this->writeConfig([], ['credsStore' => 'desktop']);
        $this->assertNull(dfmRegistryAuthHeader('ghcr.io/u/app', $this->config));
        $this->writeConfig(['ghcr.io' => ['auth' => '!!not base64!!']]);
        $this->assertNull(dfmRegistryAuthHeader('ghcr.io/u/app', $this->config));
        $this->writeConfig(['ghcr.io' => ['auth' => base64_encode('no-colon')]]);
        $this->assertNull(dfmRegistryAuthHeader('ghcr.io/u/app', $this->config));
    }

    #[Test]
    public function theUpdateCheckSendsTheHeaderWithItsDistributionRequestOnly(): void
    {
        $this->writeConfig(['ghcr.io' => ['auth' => base64_encode('u:p')]]);
        $client = new class('/nonexistent.sock') extends DockerClient {
            public array $seen = [];
            public function useConfig(string $path): void { $this->dockerConfigPath = $path; }
            protected function request($method, $path, $data = null, $timeout = 5, $apiVersion = null)
            {
                $this->seen[] = [$path, $this->nextRequestHeaders];
                $this->nextRequestHeaders = [];
                return ['Descriptor' => ['digest' => 'sha256:abc']];
            }
        };
        $client->useConfig($this->config);

        $this->assertSame('sha256:abc', $client->getRemoteImageDigest('ghcr.io/u/app:latest'));
        [$path, $headers] = $client->seen[0];
        $this->assertSame('/distribution/ghcr.io/u/app:latest/json', $path);
        $this->assertCount(1, $headers);
        $this->assertSame('u', $this->decodeHeader($headers[0])['username']);

        $client->getRemoteImageDigest('lscr.io/linuxserver/plex:latest');
        $this->assertSame([], $client->seen[1][1]);
    }

    #[Test]
    public function aFailedRequestDoesNotCarryTheHeaderToTheNextOne(): void
    {
        $this->writeConfig(['ghcr.io' => ['auth' => base64_encode('u:p')]]);
        $client = new DockerClient('/nonexistent.sock');
        (new ReflectionProperty(DockerClient::class, 'dockerConfigPath'))->setValue($client, $this->config);
        // The socket does not exist, so request() fails before any HTTP.
        $this->assertNull($client->getRemoteImageDigest('ghcr.io/u/app:latest'));
        $this->assertSame([], (new ReflectionProperty(DockerClient::class, 'nextRequestHeaders'))->getValue($client));
    }
}
