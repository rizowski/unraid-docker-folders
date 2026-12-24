<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/config.php';
require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ComposeManager.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\Attributes\Test;
use PHPUnit\Framework\TestCase;

/**
 * Stack teardown (stop and delete containers and images before Remove). A fake
 * `docker` on PATH keeps its state in files, so the commands the manager runs
 * are checked in order, with no real Docker.
 */
final class ComposeStackTeardownTest extends TestCase
{
    private const MIGRATIONS_DIR = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/migrations';

    private const FAKE_DOCKER = <<<'SH'
#!/bin/sh
# State lives in $FAKE_DOCKER_DIR. containers (the stack's) and outside: "id name imageId imageName"
# per line. networks: "id project" per line. tags: "imageId tag" per line.
D="$FAKE_DOCKER_DIR"
echo "$*" >> "$D/log"
case "$1" in
  compose)
    case "$*" in *" config --images") [ -f "$D/down_fails" ] && exit 1; cat "$D/config_images" 2>/dev/null; exit 0 ;; esac
    [ -f "$D/profile_breaks" ] && case "$*" in *--profile*) echo "env file not found" >&2; exit 14 ;; esac
    if [ -f "$D/down_fails" ]; then echo "container will not stop" >&2; [ -f "$D/down_removes" ] && : > "$D/containers"; exit 1; fi
    [ -f "$D/stuck" ] || { : > "$D/containers"; awk '$2!="shop"' "$D/networks" > "$D/networks.new"; mv "$D/networks.new" "$D/networks"; }
    exit 0 ;;
  ps)
    awk '{print $1}' "$D/containers"
    case "$*" in *--filter*) exit 0 ;; esac
    [ -f "$D/ps_all_fails" ] && { echo "daemon not answering" >&2; exit 1; }
    awk '{print $1}' "$D/outside" 2>/dev/null; exit 0 ;;
  inspect)
    [ -f "$D/vanish_once" ] && [ $# -gt 5 ] && grep -q ' down ' "$D/log" && { rm "$D/vanish_once"; echo "No such container" >&2; exit 1; }
    [ -f "$D/inspect_fails" ] && grep -q ' down ' "$D/log" && { echo "daemon not answering" >&2; exit 1; }
    shift 5
    for id in "$@"; do cat "$D/containers" "$D/outside" 2>/dev/null | awk -v id="$id" '$1==id {print "/" $2 "|" $3 "|" $4}'; done; exit 0 ;;
  rm)
    if [ -f "$D/rm_fails" ]; then echo "cannot remove" >&2; exit 1; fi
    : > "$D/containers"; exit 0 ;;
  image)
    if [ "$4" = "{{.Id}}" ]; then
      ref=$(echo "$5" | sed 's#^docker.io/library/##'); case "$ref" in *:*) ;; *) ref="$ref:latest" ;; esac
      id=$(awk -v t="$ref" '$2==t {print $1; exit}' "$D/tags"); [ -n "$id" ] || exit 1; echo "$id"; exit 0
    fi
    [ -f "$D/image_inspect_fails" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
    grep -qx "$5" "$D/images" || { echo "Error: No such image: $5" >&2; exit 1; }
    awk -v id="$5" 'BEGIN {printf "["} $1==id {printf "%s\"%s\"", (n++ ? "," : ""), $2} END {print "]"}' "$D/tags"; exit 0 ;;
  network)
    case "$2" in
      ls) [ -f "$D/network_ls_fails" ] && { echo "daemon not answering" >&2; exit 1; }; p=$(echo "$*" | sed 's/.*label=com.docker.compose.project=\([^ ]*\).*/\1/'); awk -v p="$p" '$2==p {print $1}' "$D/networks"; exit 0 ;;
      rm) if [ -f "$D/network_rm_fails_$3" ]; then echo "error: network $3 has active endpoints" >&2; exit 1; fi
          awk -v id="$3" '$1!=id' "$D/networks" > "$D/networks.new"; mv "$D/networks.new" "$D/networks"; exit 0 ;;
    esac
    exit 1 ;;
  rmi)
    # By id: the image and all its tags go. By tag: only that tag goes (an untag).
    for img; do :; done
    if [ -f "$D/rmi_fails_$img" ]; then echo "conflict: image in use" >&2; exit 1; fi
    shift
    for a; do
      [ "$a" = "-f" ] && continue
      if grep -qx "$a" "$D/images"; then
        grep -vx "$a" "$D/images" > "$D/images.new"; mv "$D/images.new" "$D/images"
        awk -v i="$a" '$1!=i' "$D/tags" > "$D/tags.new"; mv "$D/tags.new" "$D/tags"
      else
        id=$(awk -v t="$a" '$2==t {print $1; exit}' "$D/tags")
        awk -v t="$a" '$2!=t' "$D/tags" > "$D/tags.new"; mv "$D/tags.new" "$D/tags"
        # The last tag takes the image with it.
        grep -q "^$id " "$D/tags" || { grep -vx "$id" "$D/images" > "$D/images.new"; mv "$D/images.new" "$D/images"; }
      fi
    done; exit 0 ;;
esac
exit 0
SH;

    private Database $db;
    private ComposeManager $manager;
    private string $root;
    private string $oldPath;

    protected function setUp(): void
    {
        $ref = new ReflectionClass(Database::class);
        $this->db = $ref->newInstanceWithoutConstructor();
        $sqlite = new SQLite3(':memory:');
        $sqlite->exec('PRAGMA foreign_keys = ON');
        $prop = $ref->getProperty('db');
        $prop->setAccessible(true);
        $prop->setValue($this->db, $sqlite);
        $files = glob(self::MIGRATIONS_DIR . '/*.sql');
        sort($files);
        foreach ($files as $file) {
            $this->db->exec((string) file_get_contents($file));
        }
        $instance = $ref->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, $this->db);
        $this->manager = new ComposeManager();

        $this->root = sys_get_temp_dir() . '/dfm-teardown-' . bin2hex(random_bytes(4));
        mkdir($this->root . '/bin', 0755, true);
        file_put_contents($this->root . '/bin/docker', self::FAKE_DOCKER);
        chmod($this->root . '/bin/docker', 0755);
        $this->oldPath = (string) getenv('PATH');
        putenv('PATH=' . $this->root . '/bin:' . $this->oldPath);
        putenv('FAKE_DOCKER_DIR=' . $this->root);

        $workdir = $this->root . '/stack';
        mkdir($workdir);
        $this->db->insert('compose_stacks', [
            'project_name' => 'shop', 'working_dir' => $workdir, 'compose_file' => $workdir . '/docker-compose.yml',
            'env_file' => $workdir . '/.env', 'autostart' => 0, 'autostart_force_recreate' => 0,
            'description' => null, 'imported_from' => null, 'created_at' => 1, 'updated_at' => 1,
        ]);
        file_put_contents($this->root . '/containers', "c1 shop-web-1 sha-web nginx:1\nc2 shop-db-1 sha-db postgres:16\n");
        file_put_contents($this->root . '/images', "sha-web\nsha-db\n");
        file_put_contents($this->root . '/tags', "sha-web nginx:1\nsha-db postgres:16\n");
        file_put_contents($this->root . '/networks', "net-shop-default shop\nnet-shop-back shop\nnet-other other\n");
        file_put_contents($this->root . '/log', '');
    }

    protected function tearDown(): void
    {
        putenv('PATH=' . $this->oldPath);
        putenv('FAKE_DOCKER_DIR');
        $instance = (new ReflectionClass(Database::class))->getProperty('instance');
        $instance->setAccessible(true);
        $instance->setValue(null, null);
        $items = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($this->root, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($items as $item) {
            ($item->isDir() && !$item->isLink()) ? rmdir($item->getPathname()) : unlink($item->getPathname());
        }
        rmdir($this->root);
    }

    /** @return string[] */
    private function log(): array
    {
        return array_values(array_filter(explode("\n", (string) file_get_contents($this->root . '/log'))));
    }

    /** The `rm` and `rmi` commands that ran, in order. @return string[] */
    private function removals(): array
    {
        return array_values(array_filter($this->log(), fn ($l) => str_starts_with($l, 'rm')));
    }

    private function flag(string $name, string $content = '1'): void
    {
        file_put_contents($this->root . '/' . $name, $content);
    }

    #[Test]
    public function softTeardownRunsComposeDownWithTheStacksUsualArguments(): void
    {
        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $down = array_values(array_filter($this->log(), fn ($l) => str_contains($l, ' down ')));
        $this->assertCount(1, $down);
        $wd = $this->root . '/stack';
        $this->assertSame("compose -p shop -f $wd/docker-compose.yml --env-file $wd/.env --profile * down --remove-orphans", $down[0]);
        $this->assertStringNotContainsString(' -v', $down[0]);
        $this->assertStringNotContainsString(' -t ', $down[0]);
        $this->assertSame(['shop-web-1', 'shop-db-1'], $result['containers_removed']);
        $this->assertSame(['nginx:1', 'postgres:16'], $result['images_removed']);
        $this->assertSame([], $result['images_kept']);
        $this->assertSame(['rmi nginx:1', 'rmi postgres:16'], $this->removals());
    }

    #[Test]
    public function softTeardownKeepsAnImageAnotherContainerUses(): void
    {
        $this->flag('outside', "o1 other-db sha-db postgres:16\n");

        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $this->assertSame(['nginx:1'], $result['images_removed']);
        $this->assertSame([['image' => 'postgres:16', 'reason' => 'Used by other-db']], $result['images_kept']);
    }

    /** A pull that was not applied: the tag moved to a newer image, the container still runs the old one. */
    private function pullWithoutApply(): void
    {
        $this->flag('images', "sha-web\nsha-web-new\nsha-db\n");
        $this->flag('tags', "sha-web-new nginx:1\nsha-db postgres:16\n");
    }

    #[Test]
    public function softTeardownRemovesBothTheOldAndThePulledImage(): void
    {
        $this->pullWithoutApply();

        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $this->assertSame(['rmi nginx:1', 'rmi postgres:16', 'rmi sha-web'], $this->removals());
        $this->assertSame(['nginx:1', 'postgres:16', 'nginx:1 (older build)'], $result['images_removed']);
        $this->assertSame('', file_get_contents($this->root . '/images'));
    }

    #[Test]
    public function forceTeardownRemovesBothTheOldAndThePulledImage(): void
    {
        $this->pullWithoutApply();

        $result = $this->manager->teardownStack('shop', true);

        $this->assertSame(['nginx:1', 'postgres:16', 'nginx:1 (older build)'], $result['images_removed']);
        $this->assertSame('', file_get_contents($this->root . '/images'));
    }

    #[Test]
    public function aPulledImageStaysWhenAContainerOutsideTheStackNeedsItsName(): void
    {
        // The outside container still runs the old build too, and needs the tag to apply its update.
        $this->pullWithoutApply();
        $this->flag('outside', "o1 other-web sha-web nginx:1\n");

        $result = $this->manager->teardownStack('shop', true);

        $this->assertSame(['rm' => [], 'kept' => ['nginx:1', 'nginx:1 (older build)']], [
            'rm' => array_values(array_filter($this->removals(), fn ($l) => str_contains($l, 'web') || str_contains($l, 'nginx'))),
            'kept' => array_column($result['images_kept'], 'image'),
        ]);
    }

    #[Test]
    public function softTeardownReportsAnImageDockerWouldNotRemoveWithoutForce(): void
    {
        $this->flag('rmi_fails_nginx:1');

        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $this->assertSame([['image' => 'nginx:1', 'reason' => 'conflict: image in use']], $result['images_kept']);
    }

    #[Test]
    public function softTeardownOnlyTakesTheStacksTagOffAnImageThatHasAnother(): void
    {
        $this->flag('tags', "sha-web nginx:1\nsha-web nginx:latest\nsha-db postgres:16\n");

        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $this->assertSame(['rmi nginx:1', 'rmi postgres:16'], $this->removals());
        $this->assertSame([['image' => 'nginx:1', 'reason' => 'Other tags remain: nginx:latest']], $result['images_kept']);
        $this->assertSame("sha-web nginx:latest\n", file_get_contents($this->root . '/tags'));
    }

    #[Test]
    public function softTeardownRemovesAnImageWhoseOnlyTagsAreTheStacks(): void
    {
        $this->flag('containers', "c1 shop-web-1 sha-web nginx\nc2 shop-db-1 sha-web docker.io/library/nginx:1\n");
        $this->flag('tags', "sha-web nginx:latest\nsha-web nginx:1\n");

        $result = $this->manager->teardownStack('shop', false);

        $this->assertSame(['rmi nginx:latest nginx:1'], $this->removals());
        $this->assertSame([], $result['images_kept']);
        $this->assertSame("sha-db\n", file_get_contents($this->root . '/images'));
    }

    #[Test]
    public function softTeardownKeepsTheTagsOfAnImageAnOutsideContainerUses(): void
    {
        $this->flag('tags', "sha-web nginx:1\nsha-web nginx:latest\nsha-db postgres:16\n");
        $this->flag('outside', "o1 other-web sha-web nginx:1\n");

        $result = $this->manager->teardownStack('shop', false);

        $this->assertSame([['image' => 'nginx:1', 'reason' => 'Used by other-web']], $result['images_kept']);
        $this->assertStringContainsString("sha-web nginx:1\n", (string) file_get_contents($this->root . '/tags'));
    }

    #[Test]
    public function aStackThePluginDoesNotKnowIsRefusedBeforeDockerIsTouched(): void
    {
        foreach ([false, true] as $force) {
            $result = $this->manager->teardownStack('stranger', $force);

            $this->assertFalse($result['success']);
            $this->assertSame('not_found', $result['code']);
        }
        $this->assertSame([], $this->log());
    }

    #[Test]
    public function aSoftDownThatFailedAfterItRemovedTheContainersStillCleansUp(): void
    {
        $this->flag('down_fails');
        $this->flag('down_removes');

        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $this->assertSame(['shop-web-1', 'shop-db-1'], $result['containers_removed']);
        $this->assertSame(['nginx:1', 'postgres:16'], $result['images_removed']);
        $this->assertSame("net-other other\n", file_get_contents($this->root . '/networks'));
        $this->assertStringStartsWith('Note: docker compose down failed', $result['output']);
    }

    #[Test]
    public function aRetryWithNoContainersLeftRemovesTheImagesTheComposeFileNames(): void
    {
        $this->flag('containers', '');
        $this->flag('config_images', "nginx:1\npostgres:16\n");

        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $this->assertSame([], $result['containers_removed']);
        $this->assertSame(['nginx:1', 'postgres:16'], $result['images_removed']);
    }

    #[Test]
    public function imagesOnlyTheComposeFileNamesAreLeftAloneWhileTheStackHasContainers(): void
    {
        $this->flag('images', "sha-web\nsha-db\nsha-other\n");
        $this->flag('tags', "sha-web nginx:1\nsha-db postgres:16\nsha-other alpine:3\n");
        $this->flag('config_images', "nginx:1\nalpine:3\n");

        $this->manager->teardownStack('shop', true);

        $this->assertSame("sha-other\n", file_get_contents($this->root . '/images'));
    }

    #[Test]
    public function aRetryDoesNotReadAFileTheRecordDoesNotName(): void
    {
        $this->db->update('compose_stacks', ['compose_file' => null], 'project_name = ?', ['shop']);
        $this->flag('containers', '');
        $this->flag('config_images', "nginx:1\n");

        $result = $this->manager->teardownStack('shop', false);

        $this->assertSame([], $result['images_removed']);
        $this->assertSame([], $this->removals());
    }

    #[Test]
    public function aRetrySaysWhenItCannotReadWhichImagesTheStackHad(): void
    {
        $this->flag('containers', '');
        $this->flag('down_fails');

        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $this->assertSame([['image' => 'Images the compose file names', 'reason' => 'Could not read the compose file']], $result['images_kept']);
    }

    #[Test]
    public function softDownRunsAgainWithoutTheProfileFlagWhenItFailsWithIt(): void
    {
        $this->flag('profile_breaks');

        $this->assertTrue($this->manager->teardownStack('shop', false)['success']);
        $down = array_values(array_filter($this->log(), fn ($l) => str_contains($l, ' down ')));
        $this->assertCount(2, $down);
        $this->assertStringContainsString('--profile *', $down[0]);
        $this->assertStringNotContainsString('--profile', $down[1]);
    }

    #[Test]
    public function aDigestTheImageStoreListsAsATagIsTheStacksOwn(): void
    {
        $this->flag('containers', "c1 shop-web-1 sha-web docker.io/library/nginx:1@sha256:abc\n");
        $this->flag('tags', "sha-web nginx@sha256:abc\nsha-db postgres:16\n");

        $result = $this->manager->teardownStack('shop', true);

        $this->assertSame([], $result['images_kept']);
        $this->assertSame(['rmi -f sha-web'], array_values(array_filter($this->removals(), fn ($l) => str_starts_with($l, 'rmi'))));
    }

    #[Test]
    public function aContainerThatGoesAwayDuringTheImageCheckDoesNotKeepTheImages(): void
    {
        $this->flag('outside', "o1 job sha-job job:1\n");
        $this->flag('vanish_once');

        $this->assertSame(['nginx:1', 'postgres:16'], $this->manager->teardownStack('shop', false)['images_removed']);
    }

    #[Test]
    public function anImageDockerCannotReadIsNotReportedAsRemoved(): void
    {
        $this->flag('image_inspect_fails');

        $result = $this->manager->teardownStack('shop', false);

        $this->assertSame([], $result['images_removed']);
        $this->assertSame('Could not read it from Docker', $result['images_kept'][0]['reason']);
    }

    #[Test]
    public function aFailedTeardownCountsNoContainerRemovedWhenItCannotReadWhichAreLeft(): void
    {
        $this->flag('down_fails');
        $this->flag('stuck');
        $this->flag('inspect_fails');

        $result = $this->manager->teardownStack('shop', false);

        $this->assertFalse($result['success']);
        $this->assertSame([], $result['containers_removed']);
    }

    #[Test]
    public function softTeardownFailureReportsWhatIsLeftAndRemovesNothingElse(): void
    {
        $this->flag('down_fails');
        $this->flag('stuck');

        $result = $this->manager->teardownStack('shop', false);

        $this->assertFalse($result['success']);
        $this->assertStringContainsString('container will not stop', (string) $result['error']);
        $this->assertSame(['shop-web-1', 'shop-db-1'], $result['containers_left']);
        $this->assertSame([], $result['images_removed']);
        foreach ($this->log() as $line) {
            $this->assertStringStartsNotWith('rm', $line, 'soft never force-removes');
        }
    }

    #[Test]
    public function forceTeardownKillsThenRemovesContainersThenForceRemovesImagesInThatOrder(): void
    {
        $this->flag('stuck'); // compose down leaves the containers behind

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $wd = $this->root . '/stack';
        $log = $this->log();
        $this->assertContains("compose -p shop -f $wd/docker-compose.yml --env-file $wd/.env --profile * down -t 0 --remove-orphans", $log);
        $idx = fn (string $prefix) => array_values(array_filter(array_keys($log), fn ($i) => str_starts_with($log[$i], $prefix)));
        $down = array_key_first(array_filter($log, fn ($l) => str_contains($l, ' down ')));
        $rm = $idx('rm -f')[0];
        $rmiFirst = $idx('rmi -f')[0];
        $this->assertLessThan($rm, $down);
        $this->assertLessThan($rmiFirst, $rm);
        $this->assertContains('rm -f c1 c2', $log);
        $this->assertContains('rmi -f sha-web', $log);
        $this->assertContains('rmi -f sha-db', $log);
        $this->assertSame(['nginx:1', 'postgres:16'], $result['images_removed']);
    }

    #[Test]
    public function forceTeardownStillRemovesWhenComposeDownFails(): void
    {
        $this->flag('down_fails');

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $this->assertContains('rm -f c1 c2', $this->log());
    }

    #[Test]
    public function forceFallbackRemovesTheProjectsNetworksByIdAfterTheContainers(): void
    {
        $this->flag('down_fails'); // a broken compose file: down removes nothing, networks included

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $log = $this->log();
        $rm = array_search('rm -f c1 c2', $log, true);
        $this->assertIsInt($rm);
        $netRm = array_keys(array_filter($log, fn ($l) => str_starts_with($l, 'network rm')));
        $this->assertSame(['network rm net-shop-default', 'network rm net-shop-back'], array_values(array_map(fn ($i) => $log[$i], $netRm)));
        $this->assertGreaterThan($rm, min($netRm));
        $this->assertSame("net-other other\n", file_get_contents($this->root . '/networks'));
        foreach ($log as $line) {
            if (str_starts_with($line, 'network ') && !str_starts_with($line, 'network rm ')) {
                $this->assertSame('network ls -q --filter label=com.docker.compose.project=shop', $line);
            }
        }
    }

    #[Test]
    public function forceFallbackTreatsANetworkStillInUseAsANoteNotAFailure(): void
    {
        $this->flag('down_fails');
        $this->flag('network_rm_fails_net-shop-back');

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $this->assertNull($result['error']);
        $this->assertContains('network rm net-shop-default', $this->log());
        $this->assertStringContainsString('Network net-shop-back was kept: error: network net-shop-back has active endpoints', $result['output']);
        $this->assertSame(['nginx:1', 'postgres:16'], $result['images_removed']);
    }

    #[Test]
    public function forceFallbackStillSucceedsWhenItCannotListNetworks(): void
    {
        $this->flag('down_fails');
        $this->flag('network_ls_fails');

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $this->assertSame([], array_values(array_filter($this->log(), fn ($l) => str_starts_with($l, 'network rm'))));
    }

    #[Test]
    public function forceFallbackSuccessLabelsTheFailedDownInsteadOfLeadingWithItsError(): void
    {
        $this->flag('down_fails');

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $this->assertStringStartsWith("Note: docker compose down failed, but the stack's containers are gone.", $result['output']);
        $this->assertStringContainsString("docker compose down said:\ncontainer will not stop", $result['output']);
    }

    #[Test]
    public function softTeardownRunsNoNetworkCommand(): void
    {
        $this->manager->teardownStack('shop', false);

        $this->assertSame([], array_values(array_filter($this->log(), fn ($l) => str_starts_with($l, 'network'))));
    }

    #[Test]
    public function forceTeardownOnlyUntagsAnImageThatCarriesAnotherTag(): void
    {
        $this->flag('tags', "sha-web nginx:1\nsha-web nginx:latest\nsha-db postgres:16\n");

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $rmi = array_values(array_filter($this->log(), fn ($l) => str_starts_with($l, 'rmi')));
        $this->assertSame(['rmi nginx:1', 'rmi -f sha-db'], $rmi);
        $this->assertSame([['image' => 'nginx:1', 'reason' => 'Other tags remain: nginx:latest']], $result['images_kept']);
        $this->assertSame(['postgres:16'], $result['images_removed']);
        $this->assertSame("sha-web\n", file_get_contents($this->root . '/images'));
        $this->assertSame("sha-web nginx:latest\n", file_get_contents($this->root . '/tags'));
    }

    #[Test]
    public function forceTeardownRemovesAnImageWhoseOnlyTagsAreTheStacks(): void
    {
        // Two services name the same image by two tags; both are the stack's.
        $this->flag('containers', "c1 shop-web-1 sha-web nginx\nc2 shop-db-1 sha-web docker.io/library/nginx:1\n");
        $this->flag('tags', "sha-web nginx:latest\nsha-web nginx:1\n");

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $this->assertSame(['rmi -f sha-web'], array_values(array_filter($this->log(), fn ($l) => str_starts_with($l, 'rmi'))));
        $this->assertSame([], $result['images_kept']);
        $this->assertSame('', file_get_contents($this->root . '/tags'));
    }

    #[Test]
    public function forceTeardownReportsAnUntagDockerRefused(): void
    {
        $this->flag('tags', "sha-web nginx:1\nsha-web nginx:latest\nsha-db postgres:16\n");
        $this->flag('rmi_fails_nginx:1');

        $result = $this->manager->teardownStack('shop', true);

        $this->assertSame([['image' => 'nginx:1', 'reason' => 'conflict: image in use']], $result['images_kept']);
        $this->assertNotContains('rmi -f sha-web', $this->log());
    }

    #[Test]
    public function normalizeImageRefMatchesHowDockerListsTags(): void
    {
        $this->assertSame('nginx:latest', ComposeManager::normalizeImageRef('nginx'));
        $this->assertSame('nginx:1', ComposeManager::normalizeImageRef('docker.io/library/nginx:1'));
        $this->assertSame('me/app:latest', ComposeManager::normalizeImageRef('docker.io/me/app'));
        $this->assertSame('reg:5000/app:latest', ComposeManager::normalizeImageRef('reg:5000/app'));
        $this->assertSame('ghcr.io/library/app:2', ComposeManager::normalizeImageRef('ghcr.io/library/app:2'));
        $this->assertSame('nginx@sha256:abc', ComposeManager::normalizeImageRef('nginx@sha256:abc'));
        $this->assertSame('nginx:1.25', ComposeManager::normalizeImageRef('nginx:1.25@sha256:abc'));
        $this->assertSame('reg:5000/app@sha256:abc', ComposeManager::normalizeImageRef('reg:5000/app@sha256:abc'));
        $this->assertSame('me/app:3', ComposeManager::normalizeImageRef('registry-1.docker.io/me/app:3'));
    }

    #[Test]
    public function forceTeardownKeepsAnImageARunningContainerOutsideTheStackUses(): void
    {
        $this->flag('outside', "o1 other-web sha-web nginx:latest\n");
        $this->flag('tags', "sha-web nginx:1\nsha-web nginx:latest\nsha-db postgres:16\n");

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $this->assertSame(['rmi -f sha-db'], array_values(array_filter($this->log(), fn ($l) => str_starts_with($l, 'rmi'))));
        $this->assertSame([['image' => 'nginx:1', 'reason' => 'Used by other-web']], $result['images_kept']);
        $this->assertSame(['postgres:16'], $result['images_removed']);
    }

    #[Test]
    public function forceTeardownKeepsAnImageWhenItCannotCheckWhoUsesIt(): void
    {
        $this->flag('ps_all_fails');

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $this->assertSame([], array_values(array_filter($this->log(), fn ($l) => str_starts_with($l, 'rmi'))));
        $this->assertSame([], $result['images_removed']);
        $this->assertSame(
            [['image' => 'nginx:1', 'reason' => 'Could not check which containers use it'], ['image' => 'postgres:16', 'reason' => 'Could not check which containers use it']],
            $result['images_kept']
        );
    }

    #[Test]
    public function forceTeardownNeverTouchesVolumes(): void
    {
        $this->flag('stuck');

        $this->manager->teardownStack('shop', true);

        foreach ($this->log() as $line) {
            $this->assertDoesNotMatchRegularExpression('/(^| )(-v|--volumes)( |$)|^volume /', $line);
        }
    }

    #[Test]
    public function forceTeardownReportsAnImageDockerRefusedToRemove(): void
    {
        $this->flag('rmi_fails_sha-db');

        $result = $this->manager->teardownStack('shop', true);

        $this->assertTrue($result['success']);
        $this->assertSame('postgres:16', $result['images_kept'][0]['image']);
        $this->assertStringContainsString('image in use', $result['images_kept'][0]['reason']);
    }

    #[Test]
    public function forceTeardownFailsAndLeavesImagesWhenAContainerCannotBeRemoved(): void
    {
        $this->flag('stuck');
        $this->flag('rm_fails');

        $result = $this->manager->teardownStack('shop', true);

        $this->assertFalse($result['success']);
        $this->assertSame(['shop-web-1', 'shop-db-1'], $result['containers_left']);
        $this->assertNotContains('rmi -f sha-web', $this->log());
    }

    #[Test]
    public function aStackWithNoContainersIsASuccessWithNothingToDo(): void
    {
        $this->flag('containers', '');

        $result = $this->manager->teardownStack('shop', false);

        $this->assertTrue($result['success']);
        $this->assertSame([], $result['containers_removed']);
        $this->assertSame([], $result['images_removed']);
    }
}
