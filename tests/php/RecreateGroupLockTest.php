<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/DockerClient.php';

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/**
 * Two recreates of one namespace group (a parent and its dependents) must not
 * overlap (issue #49). Each group has its own flock file.
 */
final class RecreateGroupLockTest extends TestCase
{
    private string $dir;

    protected function setUp(): void
    {
        $this->dir = sys_get_temp_dir() . '/dfm-lock-test-' . bin2hex(random_bytes(4));
        mkdir($this->dir);
    }

    protected function tearDown(): void
    {
        foreach (glob($this->dir . '/*') ?: [] as $f) {
            unlink($f);
        }
        rmdir($this->dir);
    }

    /** A client whose group for each id comes from $groups; a list is consumed in turn. */
    private static function client(array $groups): object
    {
        return new class($groups) {
            public function __construct(private array $groups)
            {
            }

            public function namespaceGroupRoot($ref): string
            {
                $g = $this->groups[$ref];
                if (!is_array($g)) {
                    return $g;
                }
                return count($g) > 1 ? array_shift($this->groups[$ref]) : $g[0];
            }
        };
    }

    #[Test]
    public function a_busy_lock_reports_waiting_then_gives_up(): void
    {
        $path = $this->dir . '/x.lock';
        $held = acquireRecreateLock($path);
        $beats = [];
        try {
            acquireRecreateLock($path, function ($secs) use (&$beats) {
                $beats[] = $secs;
            }, 0.4, 0.1, 20000);
            $this->fail('expected a timeout');
        } catch (\RuntimeException $e) {
            $this->assertStringContainsString('waiting for another update', $e->getMessage());
        }
        // Told at once, then again on each heartbeat: the stream is never silent for long.
        $this->assertGreaterThanOrEqual(3, count($beats));
        fclose($held);
        fclose(acquireRecreateLock($path)); // free again after release
    }

    #[Test]
    public function the_same_group_waits_and_another_group_does_not(): void
    {
        $client = self::client(['parent' => 'web', 'child' => 'web', 'other' => 'db']);
        $outcome = [];
        withRecreateGroupLock($client, 'parent', function () use ($client, &$outcome) {
            // A dependent's own request, while the parent's group runs.
            try {
                withRecreateGroupLock($client, 'child', fn() => 'ran', null, $this->dir, 0.3);
                $outcome['same'] = 'ran';
            } catch (\RuntimeException $e) {
                $outcome['same'] = 'blocked';
            }
            $outcome['other'] = withRecreateGroupLock($client, 'other', fn() => 'ran', null, $this->dir, 0.3);
        }, null, $this->dir);
        $this->assertSame(['same' => 'blocked', 'other' => 'ran'], $outcome);
        // Released when the callback returned.
        $this->assertSame('ran', withRecreateGroupLock($client, 'child', fn() => 'ran', null, $this->dir, 0.3));
    }

    #[Test]
    public function releases_the_lock_when_the_callback_throws(): void
    {
        $client = self::client(['a' => 'g']);
        try {
            withRecreateGroupLock($client, 'a', function () {
                throw new \LogicException('boom');
            }, null, $this->dir);
        } catch (\LogicException $e) {
        }
        $this->assertSame('ran', withRecreateGroupLock($client, 'a', fn() => 'ran', null, $this->dir, 0.3));
    }

    #[Test]
    public function locks_the_new_group_when_it_moved_while_waiting(): void
    {
        // First lookup: the dead parent id, which later resolves to the name.
        $client = self::client(['c' => ['deadid', 'web']]);
        $seen = null;
        withRecreateGroupLock($client, 'c', function () use (&$seen) {
            $seen = 'ran';
        }, null, $this->dir);
        $this->assertSame('ran', $seen);
        $this->assertCount(2, glob($this->dir . '/*.lock'), 'both groups were locked in turn');
    }

    #[Test]
    public function a_queued_recreate_follows_its_container_by_name_when_the_id_died_while_waiting(): void
    {
        // Another update recreated the child as a dependent: its old id is gone.
        $client = new class {
            public array $recreated = [];

            public function namespaceGroupRoot($ref): string
            {
                return 'web';
            }

            public function inspectContainerRaw($id)
            {
                return $id === 'kid' ? ['Id' => 'newid', 'State' => ['Running' => true]] : null;
            }

            public function findDependents(array $parents): array
            {
                return [];
            }

            public function recreateContainer($id, array $renames = [])
            {
                $this->recreated[] = $id;
                return ['success' => true, 'newId' => 'x', 'error' => null];
            }
        };
        $result = recreateOneContainer($client, 'kid', 'oldid');
        $this->assertTrue($result['success']);
        $this->assertSame(['newid'], $client->recreated);
    }

    #[Test]
    public function the_group_root_is_the_topmost_parent_with_a_mid_recreate_name_cleaned(): void
    {
        $inspects = [
            'child' => ['Id' => 'c1', 'Name' => '/child', 'HostConfig' => ['NetworkMode' => 'container:mid']],
            'mid' => ['Id' => 'm1', 'Name' => '/mid-recreating-1700000000', 'HostConfig' => ['PidMode' => 'container:top']],
            'mid-recreating-1700000000' => ['Id' => 'm1', 'Name' => '/mid-recreating-1700000000', 'HostConfig' => ['PidMode' => 'container:top']],
            'top' => ['Id' => 't1', 'Name' => '/top', 'HostConfig' => ['NetworkMode' => 'bridge']],
            'solo' => ['Id' => 's1', 'Name' => '/solo', 'HostConfig' => []],
            'lost' => ['Id' => 'l1', 'Name' => '/lost', 'HostConfig' => ['NetworkMode' => 'container:gone']],
        ];
        $client = new class($inspects) extends DockerClient {
            public function __construct(private array $inspects)
            {
            }

            public function inspectContainerRaw($id)
            {
                return $this->inspects[$id] ?? null;
            }

            public function findContainersByLabels(array $labels)
            {
                return [];
            }
        };
        $this->assertSame('top', $client->namespaceGroupRoot('child'));
        $this->assertSame('top', $client->namespaceGroupRoot('mid'));
        $this->assertSame('solo', $client->namespaceGroupRoot('solo'));
        // A parent that cannot be found: its own recreate fails its preflight before anything stops.
        $this->assertSame('lost', $client->namespaceGroupRoot('lost'));
        $this->assertSame('unknown', $client->namespaceGroupRoot('unknown'));
    }

    #[Test]
    public function a_container_with_two_parents_holds_the_lock_of_each(): void
    {
        $client = new class {
            public function namespaceGroupRoot($ref): string
            {
                return ['x' => 'a', 'pa' => 'a', 'pb' => 'b'][$ref];
            }

            public function namespaceGroupRoots($ref): array
            {
                return $ref === 'x' ? ['b', 'a'] : [$this->namespaceGroupRoot($ref)];
            }
        };
        $outcome = [];
        withRecreateGroupLock($client, 'x', function () use ($client, &$outcome) {
            foreach (['pa', 'pb'] as $parent) {
                try {
                    withRecreateGroupLock($client, $parent, fn() => 'ran', null, $this->dir, 0.3);
                    $outcome[$parent] = 'ran';
                } catch (\RuntimeException $e) {
                    $outcome[$parent] = 'blocked';
                }
            }
        }, null, $this->dir);
        $this->assertSame(['pa' => 'blocked', 'pb' => 'blocked'], $outcome);
        $this->assertSame('ran', withRecreateGroupLock($client, 'pb', fn() => 'ran', null, $this->dir, 0.3));
    }

    #[Test]
    public function finds_every_root_of_a_container_that_joins_two_parents(): void
    {
        $inspects = [
            'x' => ['Id' => 'x1', 'Name' => '/x', 'HostConfig' => ['NetworkMode' => 'container:a', 'PidMode' => 'container:b']],
            'a' => ['Id' => 'a1', 'Name' => '/a', 'HostConfig' => ['NetworkMode' => 'bridge']],
            'b' => ['Id' => 'b1', 'Name' => '/b-recreating-1700000000', 'HostConfig' => ['IpcMode' => 'container:top']],
            'b-recreating-1700000000' => ['Id' => 'b1', 'Name' => '/b-recreating-1700000000', 'HostConfig' => ['IpcMode' => 'container:top']],
            'top' => ['Id' => 't1', 'Name' => '/top', 'HostConfig' => []],
            'solo' => ['Id' => 's1', 'Name' => '/solo', 'HostConfig' => []],
        ];
        $client = new class($inspects) extends DockerClient {
            public function __construct(private array $inspects)
            {
            }

            public function inspectContainerRaw($id)
            {
                return $this->inspects[$id] ?? null;
            }

            public function findContainersByLabels(array $labels)
            {
                return [];
            }
        };
        $this->assertSame(['a', 'top'], $client->namespaceGroupRoots('x'));
        $this->assertSame(['solo'], $client->namespaceGroupRoots('solo'));
        $this->assertSame(['unknown'], $client->namespaceGroupRoots('unknown'));
    }

    #[Test]
    public function a_diamond_has_one_root_and_not_the_container_in_the_middle(): void
    {
        $inspects = [
            'x' => ['Id' => 'x1', 'Name' => '/x', 'HostConfig' => ['NetworkMode' => 'container:b', 'PidMode' => 'container:c']],
            'b' => ['Id' => 'b1', 'Name' => '/b', 'HostConfig' => ['NetworkMode' => 'container:top']],
            'c' => ['Id' => 'c1', 'Name' => '/c', 'HostConfig' => ['NetworkMode' => 'container:top']],
            'top' => ['Id' => 't1', 'Name' => '/top', 'HostConfig' => []],
        ];
        $client = new class($inspects) extends DockerClient {
            public function __construct(private array $inspects)
            {
            }

            public function inspectContainerRaw($id)
            {
                return $this->inspects[$id] ?? null;
            }

            public function findContainersByLabels(array $labels)
            {
                return [];
            }
        };
        $this->assertSame(['top'], $client->namespaceGroupRoots('x'));
    }

    #[Test]
    public function the_timeout_is_one_for_all_the_locks_of_a_container(): void
    {
        $client = new class {
            public function namespaceGroupRoot($ref): string
            {
                return 'a';
            }

            public function namespaceGroupRoots($ref): array
            {
                return ['a', 'b'];
            }
        };
        $path = fn(string $group) => $this->dir . '/unraid-docker-folders-modern.recreate-' . substr(sha1($group), 0, 16) . '.lock';
        $heldA = acquireRecreateLock($path('a'));
        $heldB = acquireRecreateLock($path('b'));
        $start = microtime(true);
        try {
            // The first lock frees after 0.4s of a 0.6s timeout. The second never does.
            withRecreateGroupLock($client, 'x', fn() => 'ran', function ($group, $secs) use (&$heldA) {
                if ($group === 'a' && $heldA !== null) {
                    usleep(400000);
                    fclose($heldA);
                    $heldA = null;
                }
            }, $this->dir, 0.6);
            $this->fail('the second lock is held, so this must time out');
        } catch (\RuntimeException $e) {
            $this->assertStringContainsString('Gave up', $e->getMessage());
        } finally {
            fclose($heldB);
        }
        $this->assertLessThan(0.85, microtime(true) - $start, 'each lock waited the whole timeout again');
    }
}
