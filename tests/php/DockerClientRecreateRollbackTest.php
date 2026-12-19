<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/DockerClient.php';

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/**
 * Issue #57: a recreate must not fail on the 5 second client timeout, and a
 * failed recreate must not leave the original renamed without saying so.
 * These tests talk to a fake Docker daemon on a unix socket.
 */
final class DockerClientRecreateRollbackTest extends TestCase
{
    private string $dir;
    /** @var resource|null */
    private $server = null;

    protected function setUp(): void
    {
        $this->dir = sys_get_temp_dir() . '/dfm-rollback-test-' . bin2hex(random_bytes(4));
        mkdir($this->dir);
    }

    protected function tearDown(): void
    {
        if (is_resource($this->server)) {
            proc_terminate($this->server);
            proc_close($this->server);
        }
        foreach (glob($this->dir . '/*') ?: [] as $f) {
            unlink($f);
        }
        rmdir($this->dir);
    }

    /** Start the fake daemon with these rules and return a client on it. */
    private function clientFor(array $rules): DockerClient
    {
        $socket = $this->dir . '/docker.sock';
        file_put_contents($this->dir . '/rules.json', json_encode($rules));
        $this->server = proc_open(
            [PHP_BINARY, __DIR__ . '/support/fake-docker-socket.php', $socket, $this->dir . '/rules.json', $this->dir . '/log'],
            [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']],
            $pipes
        );
        for ($i = 0; $i < 100 && !file_exists($socket); $i++) {
            usleep(50000);
        }
        $this->assertFileExists($socket);
        return new DockerClient($socket, 'v1.41');
    }

    /** @return string[] the requests the fake daemon saw */
    private function requests(): array
    {
        return array_values(array_filter(explode("\n", (string) @file_get_contents($this->dir . '/log'))));
    }

    private function rollback(DockerClient $client, ?string $newId, bool $restart): string
    {
        $m = new ReflectionMethod(DockerClient::class, 'rollbackRecreate');
        $m->setAccessible(true);
        return $m->invoke($client, $newId, 'oldid', 'app', 'app-recreating-1', $restart);
    }

    #[Test]
    public function a_start_that_takes_longer_than_five_seconds_succeeds(): void
    {
        $client = $this->clientFor([
            ['method' => 'GET', 'match' => '/json', 'status' => 200, 'body' => '{"State":{}}'],
            ['method' => 'POST', 'match' => '/start', 'status' => 204, 'delay' => 6.5],
        ]);

        $this->assertTrue($client->startContainer('newid'), $client->getLastError());
    }

    #[Test]
    public function rollback_removes_the_new_container_then_renames_and_restarts_the_original(): void
    {
        $client = $this->clientFor([
            ['method' => 'DELETE', 'match' => '/containers/newid', 'status' => 204],
            ['method' => 'POST', 'match' => '/containers/oldid/rename', 'status' => 204],
            ['method' => 'POST', 'match' => '/containers/oldid/start', 'status' => 204],
        ]);

        $this->assertSame('', $this->rollback($client, 'newid', true));
        $this->assertSame([
            'DELETE /containers/newid?force=1',
            'POST /containers/oldid/rename?name=app',
            'GET /containers/oldid/json', // start checks for a paused container first
            'POST /containers/oldid/start',
        ], $this->requests());
    }

    #[Test]
    public function rollback_repeats_a_remove_that_did_not_take_effect(): void
    {
        $client = $this->clientFor([
            // The remove times out on the daemon side first: it answers 500, and the container is still there.
            ['method' => 'DELETE', 'match' => '/containers/newid', 'status' => 500, 'body' => '{"message":"busy"}', 'times' => 1],
            ['method' => 'GET', 'match' => '/containers/newid/json', 'status' => 200, 'body' => '{"Id":"newid"}', 'times' => 1],
            ['method' => 'DELETE', 'match' => '/containers/newid', 'status' => 204],
            ['method' => 'POST', 'match' => '/containers/oldid/rename', 'status' => 204],
        ]);

        $this->assertSame('', $this->rollback($client, 'newid', false));
        $requests = $this->requests();
        $this->assertSame(2, count(array_filter($requests, fn($r) => str_starts_with($r, 'DELETE'))));
    }

    #[Test]
    public function a_rename_that_keeps_failing_names_the_temporary_name_in_the_error(): void
    {
        $client = $this->clientFor([
            ['method' => 'GET', 'match' => '/containers/oldid/json', 'status' => 200, 'body' => '{"Name":"/app-recreating-1","State":{}}'],
            ['method' => 'POST', 'match' => '/rename', 'status' => 409, 'body' => '{"message":"name in use"}'],
            ['method' => 'POST', 'match' => '/containers/oldid/start', 'status' => 204],
        ]);

        $text = $this->rollback($client, null, true);

        $this->assertStringContainsString('app-recreating-1', $text);
        $this->assertStringContainsString('name in use', $text);
        $this->assertStringContainsString('by hand', $text);
        $this->assertStringStartsWith('. Rollback: ', $text);
        $renames = array_filter($this->requests(), fn($r) => str_contains($r, '/rename'));
        $this->assertCount(DockerClient::ROLLBACK_ATTEMPTS, $renames);
        // The original still starts, so the service is not left down.
        $this->assertContains('POST /containers/oldid/start', $this->requests());
    }

    #[Test]
    public function a_new_container_that_cannot_be_removed_is_reported(): void
    {
        $client = $this->clientFor([
            ['method' => 'DELETE', 'match' => '/containers/newid', 'status' => 500, 'body' => '{"message":"stuck"}'],
            ['method' => 'GET', 'match' => '/containers/newid/json', 'status' => 200, 'body' => '{"Id":"newid"}'],
            ['method' => 'GET', 'match' => '/containers/oldid/json', 'status' => 200, 'body' => '{"Name":"/app-recreating-1","State":{}}'],
            ['method' => 'POST', 'match' => '/rename', 'status' => 409, 'body' => '{"message":"name in use"}'],
        ]);

        $text = $this->rollback($client, 'newid', false);

        $this->assertStringContainsString('could not be removed', $text);
        $this->assertStringContainsString('app-recreating-1', $text);
    }

    #[Test]
    public function an_original_that_already_has_its_name_is_not_a_failure(): void
    {
        $client = $this->clientFor([
            ['method' => 'POST', 'match' => '/rename', 'status' => 409, 'body' => '{"message":"same name"}'],
            ['method' => 'GET', 'match' => '/containers/oldid/json', 'status' => 200, 'body' => '{"Name":"/app","State":{}}'],
        ]);

        $this->assertSame('', $this->rollback($client, null, false));
        $this->assertCount(1, array_filter($this->requests(), fn($r) => str_contains($r, '/rename')));
    }

    /** Rules for a recreate of a stopped container named app that fails at the rename to the temporary name. */
    private function renameFailureRules(array $renameBack): array
    {
        $inspect = '{"Id":"oldid","Name":"/app","State":{"Running":false},"Config":{"Image":"img:1"},"HostConfig":{}}';
        return array_merge([
            ['method' => 'GET', 'match' => '/containers/app/json', 'status' => 200, 'body' => $inspect],
            // An image with no volumes needs no probe container.
            ['method' => 'GET', 'match' => '/images/', 'status' => 200, 'body' => '{"Config":{}}'],
            // The rename to the temporary name times out on the client, but the daemon finishes it.
            ['method' => 'POST', 'match' => 'rename?name=app-recreating-', 'status' => 500, 'body' => '{"message":"timed out"}'],
        ], $renameBack);
    }

    #[Test]
    public function a_rename_to_the_temporary_name_that_failed_is_renamed_back(): void
    {
        $client = $this->clientFor($this->renameFailureRules([
            ['method' => 'POST', 'match' => '/containers/oldid/rename?name=app', 'status' => 204],
        ]));

        $result = $client->recreateContainer('app');

        $this->assertFalse($result['success']);
        $this->assertStringStartsWith('Failed to rename container app:', $result['error']);
        $this->assertStringNotContainsString('Rollback', $result['error']);
        $this->assertContains('POST /containers/oldid/rename?name=app', $this->requests());
        $this->assertEmpty(array_filter($this->requests(), fn($r) => str_starts_with($r, 'POST /containers/create')));
    }

    #[Test]
    public function a_rename_to_the_temporary_name_that_leaves_the_original_under_it_says_so(): void
    {
        $client = $this->clientFor($this->renameFailureRules([
            ['method' => 'GET', 'match' => '/containers/oldid/json', 'status' => 200, 'body' => '{"Name":"/app-recreating-1","State":{}}'],
            ['method' => 'POST', 'match' => '/containers/oldid/rename?name=app', 'status' => 409, 'body' => '{"message":"name in use"}'],
        ]));
        $result = $client->recreateContainer('app');

        $this->assertStringContainsString('. Rollback: The original container is still named app-recreating-', $result['error']);
        $this->assertStringContainsString('by hand', $result['error']);
    }

    #[Test]
    public function the_rollback_stops_retrying_when_its_deadline_has_passed(): void
    {
        $client = $this->clientFor([
            ['method' => 'DELETE', 'match' => '/containers/newid', 'status' => 500, 'body' => '{"message":"stuck"}'],
            ['method' => 'GET', 'match' => '/containers/newid/json', 'status' => 200, 'body' => '{"Id":"newid"}'],
            ['method' => 'GET', 'match' => '/containers/oldid/json', 'status' => 200, 'body' => '{"Name":"/app-recreating-1","State":{}}'],
            ['method' => 'POST', 'match' => '/rename', 'status' => 409, 'body' => '{"message":"name in use"}'],
        ]);
        $client->setRollbackDeadline(0);

        $text = $this->rollback($client, 'newid', false);

        // One try for each step, then it gives up and still names the temporary name.
        $this->assertCount(1, array_filter($this->requests(), fn($r) => str_starts_with($r, 'DELETE')));
        $this->assertCount(1, array_filter($this->requests(), fn($r) => str_contains($r, '/rename')));
        $this->assertStringContainsString('could not be removed', $text);
        $this->assertStringContainsString('app-recreating-1', $text);
    }
}
