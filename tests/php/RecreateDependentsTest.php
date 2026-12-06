<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/DockerClient.php';

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/**
 * A recreated parent leaves each container that joins its namespaces with a
 * dead id. recreateOneContainer() recreates those dependents (issues #49, #43).
 */
final class RecreateDependentsTest extends TestCase
{
    private const P = 'pppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppp';
    private const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    private const B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    private static function inspect(string $id, string $name, array $host = [], bool $running = true): array
    {
        return ['Id' => $id, 'Name' => '/' . $name, 'HostConfig' => $host, 'State' => ['Running' => $running]];
    }

    private static function parents(): array
    {
        return [['id' => self::P, 'name' => 'parent']];
    }

    #[Test]
    public function finds_dependents_by_id_and_by_name_in_any_namespace_field(): void
    {
        $found = DockerClient::dependentsByParent(self::parents(), [
            self::inspect(self::P, 'parent'),
            self::inspect(self::A, 'by-id', ['NetworkMode' => 'container:' . self::P]),
            self::inspect(self::B, 'by-name', ['NetworkMode' => 'bridge', 'PidMode' => 'container:parent']),
            self::inspect('cc', 'ipc', ['IpcMode' => 'container:parent']),
            self::inspect('dd', 'other', ['NetworkMode' => 'container:someone-else']),
            self::inspect('ee', 'plain', ['NetworkMode' => 'bridge']),
        ]);
        $this->assertSame(['by-id', 'by-name', 'ipc'], array_column($found[self::P], 'name'));
    }

    #[Test]
    public function reports_running_and_stopped_dependents(): void
    {
        $found = DockerClient::dependentsByParent(self::parents(), [
            self::inspect(self::A, 'up', ['NetworkMode' => 'container:parent']),
            self::inspect(self::B, 'down', ['NetworkMode' => 'container:parent'], false),
        ]);
        $this->assertSame([true, false], array_column($found[self::P], 'running'));
    }

    /** A fake client: records recreate calls, fails the ids in $fail. */
    private static function client(array $dependents, array $fail = []): object
    {
        return new class($dependents, $fail) {
            public array $recreated = [];
            public array $renames = [];

            public function __construct(private array $dependents, private array $fail)
            {
            }

            public array $started = [];
            /** ids that report stopped after their recreate, as a PID child does */
            public array $dead = [];
            /** ids whose inspect fails (null), as when the daemon drops the call */
            public array $missing = [];

            public function inspectContainerRaw($id)
            {
                if (in_array($id, $this->missing, true)) {
                    return null;
                }
                return ['Id' => $id, 'State' => ['Running' => !in_array($id, $this->dead, true)]];
            }

            public ?string $lookupError = null;

            public function inspectAll(): array
            {
                if ($this->lookupError !== null) {
                    throw new \RuntimeException($this->lookupError);
                }
                $all = [];
                foreach ($this->dependents as $parent => $kids) {
                    $all[] = ['Id' => $parent, 'Name' => '/parent', 'State' => ['Running' => true]];
                    foreach ($kids as $kid) {
                        $all[] = ['Id' => $kid['id'], 'Name' => '/' . $kid['name'], 'HostConfig' => ['NetworkMode' => 'container:' . $parent], 'State' => ['Running' => $kid['running']]];
                    }
                }
                return $all;
            }

            public function startContainer($id)
            {
                $this->started[] = $id;
                return !in_array($id, $this->fail, true);
            }

            public function getLastError()
            {
                return 'cannot start';
            }

            public function recreateContainer($id, array $renames = [])
            {
                $this->recreated[] = $id;
                $this->renames[$id] = $renames;
                return in_array($id, $this->fail, true)
                    ? ['success' => false, 'newId' => null, 'error' => 'boom ' . $id]
                    : ['success' => true, 'newId' => 'new-' . $id, 'error' => null];
            }

            public function findDependents(array $parents): array
            {
                $out = [];
                foreach ($parents as $p) {
                    $out[$p['id']] = $this->dependents[$p['id']] ?? [];
                }
                return $out;
            }
        };
    }

    private static function dep(string $id, string $name, bool $running = true): array
    {
        return ['id' => $id, 'name' => $name, 'running' => $running];
    }

    #[Test]
    public function recreates_running_and_stopped_dependents_after_the_parent(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'a'), self::dep(self::B, 'b', false)]]);
        $result = recreateOneContainer($client, 'parent', self::P);
        $this->assertTrue($result['success']);
        $this->assertSame([self::P, self::A, self::B], $client->recreated);
        $this->assertSame([true, true], array_column($result['dependents'], 'success'));
        // The child is told the parent's old id now means the parent's name.
        $this->assertSame([], $client->renames[self::P]);
        $this->assertSame([self::P => 'parent'], $client->renames[self::A]);
    }

    #[Test]
    public function a_failed_dependent_does_not_fail_the_parent_or_stop_the_next(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'a'), self::dep(self::B, 'b')]], [self::A]);
        $result = recreateOneContainer($client, 'parent', self::P);
        $this->assertTrue($result['success']);
        $this->assertNull($result['error']);
        $this->assertSame([self::P, self::A, self::B], $client->recreated);
        $this->assertSame([false, true], array_column($result['dependents'], 'success'));
        $this->assertSame('boom ' . self::A, $result['dependents'][0]['error']);
        $this->assertSame('parent', $result['dependents'][0]['parent']);
    }

    #[Test]
    public function a_failed_parent_leaves_its_dependents_alone(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'a')]], [self::P]);
        $result = recreateOneContainer($client, 'parent', self::P);
        $this->assertFalse($result['success']);
        $this->assertSame([self::P], $client->recreated);
        $this->assertSame([], $result['dependents']);
    }

    #[Test]
    public function restarts_a_dependent_that_died_with_its_parent(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'pidchild'), self::dep(self::B, 'quiet', false)]]);
        $client->dead = ['new-' . self::A, 'new-' . self::B];
        $result = recreateOneContainer($client, 'parent', self::P);
        // The one that ran is started again. The one that was stopped stays stopped.
        $this->assertSame(['new-' . self::A], $client->started);
        $this->assertSame([true, true], array_column($result['dependents'], 'success'));
    }

    #[Test]
    public function starts_a_dependent_that_ran_when_the_inspect_after_its_recreate_fails(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'pidchild'), self::dep(self::B, 'quiet', false)]]);
        $client->missing = ['new-' . self::A, 'new-' . self::B];
        $result = recreateOneContainer($client, 'parent', self::P);
        // No inspect means no proof it runs: the one that ran is started, the stopped one is not.
        $this->assertSame(['new-' . self::A], $client->started);
        $this->assertSame([true, true], array_column($result['dependents'], 'success'));
    }

    #[Test]
    public function inspect_all_throws_when_the_container_list_cannot_be_read(): void
    {
        $client = new class extends DockerClient {
            public function listContainersRaw()
            {
                return null;
            }
        };
        $this->expectException(\RuntimeException::class);
        $client->inspectAll();
    }

    /** A DockerClient whose list holds a and b, and whose inspect of b answers with $statusOfB. */
    private static function listedClient(int $statusOfB): DockerClient
    {
        return new class($statusOfB) extends DockerClient {
            public function __construct(private int $statusOfB)
            {
            }

            public function listContainersRaw()
            {
                return [['Id' => 'a'], ['Id' => 'b']];
            }

            public function inspectMany(array $ids, &$status = [])
            {
                $status = ['a' => 200, 'b' => $this->statusOfB];
                return ['a' => ['Id' => 'a'], 'b' => null];
            }
        };
    }

    #[Test]
    public function inspect_all_leaves_out_a_container_removed_since_the_list(): void
    {
        $this->assertSame([['Id' => 'a']], self::listedClient(404)->inspectAll());
    }

    #[Test]
    public function inspect_all_throws_when_an_inspect_fails_any_other_way(): void
    {
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('HTTP 500');
        self::listedClient(500)->inspectAll();
    }

    #[Test]
    public function starts_a_dependent_that_ran_when_the_parent_recreate_fails_and_its_inspect_fails(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'pidchild'), self::dep(self::B, 'quiet', false)]], [self::P]);
        $client->missing = [self::A, self::B];
        $result = recreateOneContainer($client, 'parent', self::P);
        $this->assertFalse($result['success']);
        $this->assertSame([self::A], $client->started);
    }

    #[Test]
    public function a_failed_lookup_of_the_dependents_gets_its_own_message_not_a_blank_name(): void
    {
        $client = self::client([]);
        $client->lookupError = 'daemon busy';
        $result = recreateOneContainer($client, 'parent', self::P);
        $this->assertTrue($result['success']);
        $this->assertSame(
            ['parent was updated, but its dependents could not be looked up: daemon busy'],
            array_map('dependentFailureMessage', $result['dependents'])
        );
        $this->assertSame(
            'parent was updated, but child (it joins parent) was not recreated: boom',
            dependentFailureMessage(['id' => 'A', 'name' => 'child', 'parent' => 'parent', 'error' => 'boom'])
        );
    }

    #[Test]
    public function reports_a_dependent_that_recreated_but_did_not_start(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'pidchild')]], ['new-' . self::A]);
        $client->dead = ['new-' . self::A];
        $result = recreateOneContainer($client, 'parent', self::P);
        $this->assertTrue($result['success']);
        $this->assertFalse($result['dependents'][0]['success']);
        $this->assertStringContainsString('did not start', $result['dependents'][0]['error']);
    }

    #[Test]
    public function names_each_dependent_by_its_old_id_so_a_batch_can_skip_it(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'a')]]);
        $result = recreateOneContainer($client, 'parent', self::P);
        $this->assertSame([self::A], array_column($result['dependents'], 'id'));
    }

    #[Test]
    public function a_batch_puts_the_child_after_its_parent(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'child')]]);
        $targets = [
            ['id' => self::A, 'name' => 'child'],
            ['id' => self::P, 'name' => 'parent'],
            ['id' => self::B, 'name' => 'other'],
        ];
        $ordered = orderParentsFirst($client, $targets);
        $this->assertSame(['parent', 'other', 'child'], array_column($ordered, 'name'));
    }

    #[Test]
    public function a_batch_recreates_each_container_once(): void
    {
        $client = self::client([self::P => [self::dep(self::A, 'child')]]);
        $targets = orderParentsFirst($client, [
            ['id' => self::A, 'name' => 'child'],
            ['id' => self::P, 'name' => 'parent'],
        ]);
        $done = [];
        foreach ($targets as $t) {
            if (isset($done[$t['id']])) {
                continue; // pull.php skips a target a parent already recreated
            }
            $result = recreateOneContainer($client, $t['name'], $t['id']);
            foreach ($result['dependents'] as $dep) {
                $done[$dep['id']] = true;
            }
        }
        $this->assertSame([self::P, self::A], $client->recreated);
    }

    #[Test]
    public function a_single_target_batch_needs_no_lookup(): void
    {
        $client = self::client([]);
        $one = [['id' => self::A, 'name' => 'a']];
        $this->assertSame($one, orderParentsFirst($client, $one));
    }

    /**
     * A fake Docker that behaves like the real one where it matters: a container
     * stores its parent's id, a recreate gives a new id, the preflight fails on a
     * parent that is gone, a stop kills the containers in `dies`, and a failed
     * recreate rolls back. The plugin's recreate-dependents.spec.ts has the same.
     */
    private static function fakeDocker(array $s): object
    {
        return new class($s) {
            /** name => ['id', 'gen', 'running', 'modes' => field => id] */
            public array $boxes = [];

            public function __construct(private array $s)
            {
                foreach ($s['containers'] as $name => $c) {
                    $modes = [];
                    foreach (['NetworkMode', 'IpcMode', 'PidMode'] as $f) {
                        if (isset($c[$f])) {
                            $modes[$f] = $c[$f] . '-0';
                        }
                    }
                    $this->boxes[$name] = ['id' => $name . '-0', 'gen' => 0, 'running' => $c['running'] ?? true, 'modes' => $modes];
                }
            }

            public function find($ref): ?string
            {
                foreach ($this->boxes as $name => $b) {
                    if ($b['id'] === $ref || $name === $ref) {
                        return (string) $name;
                    }
                }
                return null;
            }

            private function inspect(string $name): array
            {
                $b = $this->boxes[$name];
                return [
                    'Id' => $b['id'],
                    'Name' => '/' . $name,
                    'Image' => 'sha256:' . $name,
                    'Config' => ['Image' => $name . ':latest'],
                    'HostConfig' => array_map(fn($id) => 'container:' . $id, $b['modes']),
                    'State' => ['Running' => $b['running']],
                ];
            }

            public function inspectContainerRaw($ref)
            {
                $name = $this->find($ref);
                return $name === null ? null : $this->inspect($name);
            }

            public function inspectAll(): array
            {
                return array_map(fn($name) => $this->inspect((string) $name), array_keys($this->boxes));
            }

            public function findDependents(array $parents): array
            {
                return DockerClient::dependentsByParent($parents, $this->inspectAll());
            }

            public function recreateContainer($id, array $renames = [])
            {
                $name = $this->find($id);
                if ($name === null) {
                    return ['success' => false, 'newId' => null, 'error' => "no such container {$id}"];
                }
                if (in_array($name, $this->s['throw'] ?? [], true)) {
                    throw new \RuntimeException("list failed {$name}");
                }
                $modes = [];
                foreach ($this->boxes[$name]['modes'] as $f => $ref) {
                    $parent = $this->find($renames[$ref] ?? $ref);
                    if ($parent === null) {
                        return ['success' => false, 'newId' => null, 'error' => "{$f} parent gone"];
                    }
                    $modes[$f] = $this->boxes[$parent]['id'];
                }
                $wasRunning = $this->boxes[$name]['running'];
                $this->boxes[$name]['running'] = false;
                foreach ($this->s['dies'][$name] ?? [] as $dead) {
                    $this->boxes[$dead]['running'] = false;
                }
                if (in_array($name, $this->s['fail'] ?? [], true)) {
                    $this->boxes[$name]['running'] = $wasRunning;
                    return ['success' => false, 'newId' => null, 'error' => "boom {$name}"];
                }
                $gen = $this->boxes[$name]['gen'] + 1;
                $this->boxes[$name] = ['id' => "{$name}-{$gen}", 'gen' => $gen, 'running' => $wasRunning, 'modes' => $modes];
                return ['success' => true, 'newId' => "{$name}-{$gen}", 'error' => null];
            }

            public function startContainer($id)
            {
                $this->boxes[$this->find($id)]['running'] = true;
                return true;
            }

            public function getLastError()
            {
                return 'cannot start';
            }
        };
    }

    /** The scenarios the plugin's specs run too (tests/fixtures/dependents-scenarios.json). */
    public static function scenarios(): array
    {
        $all = json_decode(file_get_contents(__DIR__ . '/../fixtures/dependents-scenarios.json'), true);
        return array_combine(array_column($all, 'name'), array_map(fn($s) => [$s], $all));
    }

    #[Test]
    #[\PHPUnit\Framework\Attributes\DataProvider('scenarios')]
    public function runs_the_shared_dependent_scenarios(array $scenario): void
    {
        $docker = self::fakeDocker($scenario);
        $targets = array_map(fn($name) => ['id' => $docker->boxes[$name]['id'], 'name' => $name], $scenario['batch'] ?? ['P']);
        $done = [];
        $recreatedTargets = [];
        $dependents = [];
        $success = true;
        foreach (orderParentsFirst($docker, $targets) as $t) {
            if (isset($done[$t['id']])) {
                continue; // the batch loop in pull.php
            }
            $recreatedTargets[] = $t['name'];
            $result = recreateOneContainer($docker, $t['name'], $t['id']);
            $success = $success && $result['success'];
            array_push($dependents, ...$result['dependents']);
            markDependentsDone($done, $result['dependents']);
        }

        $expect = $scenario['expect'];
        $this->assertSame($expect['success'], $success);
        if (isset($expect['targetsRecreated'])) {
            $this->assertSame($expect['targetsRecreated'], $recreatedTargets);
        }
        $state = [];
        foreach ($docker->boxes as $name => $b) {
            $state[$name] = ['generation' => $b['gen'], 'running' => $b['running']];
            foreach ($b['modes'] as $f => $id) {
                $state[$name][$f] = $docker->find($id) ?? '(gone)';
            }
        }
        $this->assertEquals($expect['containers'], $state);
        $got = array_map(fn($d) => array_filter(
            ['name' => $d['name'], 'parent' => $d['parent'], 'success' => $d['success'], 'error' => $d['error']],
            fn($v) => $v !== null
        ), $dependents);
        $this->assertSame($expect['dependents'], $got);
    }

    #[Test]
    public function syncs_unraid_status_for_each_changed_dependent_image_once(): void
    {
        $client = new class {
            public array $asked = [];

            public function getImageInfo($image)
            {
                $this->asked[] = $image;
                return null; // "image not found": the sync stops there, and writes nothing
            }
        };
        $dep = fn(string $image, bool $changed) => ['image' => $image, 'imageChanged' => $changed, 'success' => true];
        syncUnraidStatusForDependents($client, null, [
            $dep('moved:1', true),
            $dep('same:1', false),
            $dep('batch:1', true),
            $dep('moved:1', true),
            $dep('sha256:abc', true),
            ['id' => '', 'name' => '', 'parent' => 'p', 'success' => false, 'error' => 'lookup'],
        ], 'batch:1');
        $this->assertSame(['moved:1'], $client->asked);
    }

    #[Test]
    public function the_recreate_sync_covers_the_batch_image_then_each_moved_dependent(): void
    {
        $client = new class {
            public array $asked = [];

            public function getImageInfo($image)
            {
                $this->asked[] = $image;
                return null;
            }
        };
        syncUnraidStatusAfterRecreateWithDependents($client, null, 'batch:1', [
            ['image' => 'moved:1', 'imageChanged' => true, 'success' => true],
            ['image' => 'kept:1', 'imageChanged' => false, 'success' => true],
        ]);
        $this->assertSame(['batch:1', 'moved:1'], $client->asked);
    }

    #[Test]
    public function every_recreate_call_site_uses_the_dependent_aware_sync(): void
    {
        $root = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern';
        foreach (['/api/pull.php', '/classes/ScheduleManager.php'] as $file) {
            $source = file_get_contents($root . $file);
            $this->assertStringContainsString('syncUnraidStatusAfterRecreateWithDependents(', $source, $file);
            $this->assertStringNotContainsString("syncUnraidStatusAfterRecreate(\$", $source, "{$file} syncs the batch image alone");
        }
    }

    #[Test]
    public function a_batch_skips_every_dependent_the_recreate_tried_and_keeps_its_error(): void
    {
        $done = [];
        markDependentsDone($done, [
            ['id' => 'ok', 'recreated' => true, 'success' => true],
            ['id' => 'nostart', 'recreated' => true, 'success' => false],
            ['id' => 'failed', 'recreated' => false, 'success' => false],
            ['id' => '', 'recreated' => false, 'success' => false],
        ]);
        $this->assertSame(['ok', 'nostart', 'failed'], array_keys($done));
    }

    #[Test]
    public function a_recreated_dependent_that_moved_to_a_newer_build_says_so(): void
    {
        $this->assertSame('', dependentImageNote(['recreated' => true, 'imageChanged' => false]));
        $this->assertSame('', dependentImageNote(['recreated' => false, 'imageChanged' => true]));
        $this->assertStringContainsString('newer build', dependentImageNote(['recreated' => true, 'imageChanged' => true]));
    }

    #[Test]
    public function the_lock_timeout_message_names_whole_seconds(): void
    {
        $path = sys_get_temp_dir() . '/dfm-lock-msg-' . getmypid() . '.lock';
        $held = fopen($path, 'c');
        flock($held, LOCK_EX);
        try {
            acquireRecreateLock($path, null, 0.6, 15, 1000);
            $this->fail('the lock was free');
        } catch (\RuntimeException $e) {
            $this->assertSame('Gave up after 1s waiting for another update to finish', $e->getMessage());
        } finally {
            fclose($held);
            @unlink($path);
        }
    }

    #[Test]
    public function reports_the_image_a_dependent_moved_to(): void
    {
        $client = new class {
            public function inspectContainerRaw($id)
            {
                return match ($id) {
                    'P', 'new-P' => ['Id' => $id, 'Image' => 'sha256:p', 'Config' => ['Image' => 'p:1'], 'State' => ['Running' => true]],
                    'C' => ['Id' => 'C', 'Image' => 'sha256:old', 'Config' => ['Image' => 'c:1'], 'State' => ['Running' => true]],
                    'new-C' => ['Id' => 'new-C', 'Image' => 'sha256:new', 'Config' => ['Image' => 'c:1'], 'State' => ['Running' => true]],
                    default => null,
                };
            }

            public function inspectAll(): array
            {
                return [$this->inspectContainerRaw('P'), ['Name' => '/child', 'HostConfig' => ['NetworkMode' => 'container:P']] + $this->inspectContainerRaw('C')];
            }

            public function recreateContainer($id, array $renames = [])
            {
                return ['success' => true, 'newId' => 'new-' . $id, 'error' => null];
            }
        };
        $result = recreateOneContainer($client, 'parent', 'P');
        $this->assertSame('c:1', $result['dependents'][0]['image']);
        $this->assertTrue($result['dependents'][0]['imageChanged']);
    }
}
