<?php
/**
 * Unraid Docker Folders - Docker Client
 *
 * Wrapper for Docker Engine API via Unix socket
 *
 * @package UnraidDockerModern
 */

require_once __DIR__ . '/DockerStreamDemuxer.php';
require_once __DIR__ . '/ProcessRunner.php';
require_once __DIR__ . '/TailscaleStatus.php';
// pullDigestFromStatus() is called by pullImage(). include/config.php loads this
// file too; require_once resolves both paths to one file, so it loads once. The
// file only declares constants and functions and requires nothing.
require_once dirname(__DIR__) . '/include/unraidUpdateStatus.php';
// Retry for a registry rate limit, used by pullImage(). Declares functions only.
require_once dirname(__DIR__) . '/include/pullRateLimit.php';
// X-Registry-Auth from the docker CLI config, for private images. Functions only;
// needs dfmImageRegistry() from pullRateLimit.php above.
require_once dirname(__DIR__) . '/include/registryAuth.php';
// normalizePath() and safeProjectName() for the Compose label paths. Functions only.
require_once dirname(__DIR__) . '/include/paths.php';

class DockerClient
{
  private $socketPath;
  private $apiVersion;
  protected $lastError = '';
  /** HTTP status behind the last failure, or 0 if it wasn't an HTTP error. */
  protected $lastErrorCode = 0;
  /** The daemon's own message behind the last HTTP failure, or ''. */
  private $lastErrorReason = '';
  // The "Digest: sha256:..." line of the last pullImage() stream, or null.
  private $lastPullDigest = null;
  /** The docker CLI config that registry credentials are read from. Tests point it elsewhere. */
  protected $dockerConfigPath = DFM_DOCKER_CONFIG_PATH;
  /** Headers for the next request() only, such as X-Registry-Auth. */
  protected $nextRequestHeaders = [];
  private $imageInfoCache = [];
  /** Cached result of readHostMemoryTotal(), null until first read. */
  private $hostMemoryTotal = null;
  /** The memory_calculation setting, null until first read. See memoryMode(). */
  private $memoryMode = null;

  private static $cgroupLayout = null;
  private static $cgroupLayoutDetected = false;

  const SLOW_CACHE_PATH = '/tmp/unraid-docker-slow-stats.json';
  const CPU_SAMPLES_PATH = '/tmp/unraid-docker-stats-cpu.json';
  const SLOW_CACHE_TTL = 60;
  // The memory_calculation setting, cached so a stats poll does not open
  // data.db on the flash drive. settings.php deletes it on save.
  const MEMORY_MODE_CACHE_PATH = '/tmp/unraid-docker-memory-mode';
  const MEMORY_MODE_CACHE_TTL = 60;
  // Port bindings, privileged, CapAdd and ExposedPorts are all immutable for a
  // given container ID (`docker update` cannot change them; a recreate yields a
  // new ID), so this cache has no TTL — entries are added once on first sight
  // and pruned when the container disappears.
  //
  // The path changed when the entry grew from a bare port-binding list into the
  // facts array below. Same file, same shape was not an option: an old entry
  // would be read as a facts array and every field would come back empty. /tmp
  // is tmpfs on Unraid, so the old file is gone at the next reboot.
  //
  // It changed again, to v2, when puid and pgid joined the array. An entry
  // written before that carries neither, which reads as "no user set" rather
  // than as a miss, so the shared-folder check would have stayed silent for
  // every container that existed before the upgrade. A wrong answer is worse
  // than a rebuild.
  //
  // And to v3, when imageUser joined it. A v2 entry carries no imageUser, which
  // reads as "the image asks for no user" and makes every container built from
  // an image that declares USER root look as though somebody pinned it to root.
  // That is the bug v3 exists to clear, so the old entries have to go.
  //
  // And to v4, when configImage joined it. A v3 entry carries none, so a
  // container whose tag moved to a newer image would show a bare sha256 id and
  // never report that the pulled image is waiting to be applied.
  //
  // And to v5, when ipcMode and pidMode joined it. A v4 entry carries neither,
  // so a container sharing a parent's ipc or pid would not show it.
  const FACTS_CACHE_PATH = '/tmp/unraid-docker-container-facts-v5.json';

  // State.OOMKilled for containers whose last exit was 137, exited or
  // restarting. That code is both a `docker stop` that timed out and a kill
  // for running out of memory, and only inspect tells them apart. It changes
  // with every run, so each answer is tied to the exit it describes
  // (State.FinishedAt): the list's "Exited (137) 5 minutes ago" says when the
  // last exit was, and an exit newer than the saved one is inspected again.
  // So each exit costs one inspect, whatever the server's size. See
  // planOomChecks().
  const OOM_CACHE_PATH = '/tmp/unraid-docker-oom-killed-v2.json';
  // A failed inspect is retried after this, not on every list.
  const OOM_RETRY_SECONDS = 300;

  public function __construct($socketPath = DOCKER_SOCKET, $apiVersion = DOCKER_API_VERSION)
  {
    $this->socketPath = $socketPath;
    $this->apiVersion = $apiVersion;
  }

  /**
   * Get the error message from the last failed request
   *
   * @return string
   */
  public function getLastError()
  {
    return $this->lastError;
  }

  /**
   * The digest the last pullImage() reported in its "Digest:" status line.
   *
   * @return string|null Bare `sha256:...`, or null when the stream had none
   */
  public function getLastPullDigest()
  {
    return $this->lastPullDigest;
  }

  /**
   * The last failure in the daemon's own words, without the "Docker API
   * HTTP 500: " prefix request() adds, for text a user reads. A failure with
   * no message from the daemon falls back to getLastError().
   *
   * @return string
   */
  public function getLastErrorReason()
  {
    return $this->lastErrorReason !== '' ? $this->lastErrorReason : $this->lastError;
  }

  /**
   * The memory_calculation setting, read once per instance so no caller has
   * to pass it, and from data.db at most once per MEMORY_MODE_CACHE_TTL.
   * Anything but 'raw', or a failed read, means 'docker'.
   */
  private function memoryMode()
  {
    if ($this->memoryMode === null) {
      $cachedAt = @filemtime(self::MEMORY_MODE_CACHE_PATH);
      if ($cachedAt !== false && time() - $cachedAt < self::MEMORY_MODE_CACHE_TTL) {
        $mode = trim((string) @file_get_contents(self::MEMORY_MODE_CACHE_PATH));
      } else {
        $mode = null;
        try {
          require_once __DIR__ . '/Database.php';
          $mode = Database::getInstance()->fetchValue('SELECT value FROM settings WHERE key = ?', ['memory_calculation']);
        } catch (Throwable $e) {
          // Fall through to the default.
        }
        @file_put_contents(self::MEMORY_MODE_CACHE_PATH, $mode === 'raw' ? 'raw' : 'docker');
      }
      $this->memoryMode = $mode === 'raw' ? 'raw' : 'docker';
    }
    return $this->memoryMode;
  }

  /**
   * Memory usage as `docker stats` counts it: usage less inactive file cache,
   * when that cache is smaller than usage. The Docker CLI's
   * calculateMemUsageUnixNoCache.
   */
  private static function dockerMemoryUsage($usage, $inactiveFile)
  {
    return ($inactiveFile > 0 && $inactiveFile < $usage) ? $usage - $inactiveFile : $usage;
  }

  /**
   * One counter from a cgroup memory.stat file: `inactive_file` on v2,
   * `total_inactive_file` on v1. 0 when the key is missing.
   */
  private static function parseMemoryStatValue($memoryStat, $key)
  {
    if (preg_match('/^' . preg_quote($key, '/') . '\s+(\d+)$/m', $memoryStat, $m)) {
      return (int) $m[1];
    }
    return 0;
  }

  /**
   * List all containers
   *
   * @param bool $all Include stopped containers
   * @param bool $withOomCheck Read State.OOMKilled for containers that exited
   *   with 137 (getOomKilledMap). Only the Folders list shows it, so schedule,
   *   backup and update runs skip the inspects.
   * @return array Array of container objects
   */
  public function listContainers($all = true, $withOomCheck = false)
  {
    $params = $all ? '?all=1' : '';
    $response = $this->request('GET', "/containers/json{$params}");

    if (!$response) {
      return [];
    }
    $response = self::withoutProbes($response);

    // Build autostart lookup from Unraid XML templates
    $autostartMap = $this->getAutostartMap();

    // Look up each network's name and driver (e.g. br0, macvlan) with one /networks call
    // so the frontend can distinguish dedicated L2 container IPs from custom bridge NAT.
    $networkMap = $this->getNetworkMap();

    // Per-container Tailscale status from Unraid's native cache. Only fall back
    // to host `tailscale status --json` peers if the cache file is absent or unreadable.
    $tsCache = $this->readContainerTailscaleCache();
    $hostPeers = null;
    $loadHostPeers = function () use (&$hostPeers): array {
      if ($hostPeers === null) {
        $hostPeers = $this->loadHostTailscalePeers();
      }
      return $hostPeers;
    };

    // Build the inspect-derived facts lookup: host port bindings (used for
    // port-conflict detection) plus the security-relevant HostConfig fields.
    // Stopped containers don't expose PublicPort in the list response, and the
    // list response carries no HostConfig at all, so both come from inspect
    // data, cached by ID.
    $ids = array_column($response, 'Id');
    $factsMap = $this->getContainerFactsMap($ids);
    $oomMap = $withOomCheck ? $this->getOomKilledMap($response) : [];

    // Transform Docker API response to our format
    $containers = [];
    foreach ($response as $container) {
      $facts = $factsMap[$container['Id']] ?? [];
      $formatted = $this->formatContainer($container, $facts['configImage'] ?? '');
      // Docker's list carries only NetworkMode, so the other two joins come
      // from inspect. The update dialog reads all three to order its units.
      $formatted['ipcMode'] = $facts['ipcMode'] ?? '';
      $formatted['pidMode'] = $facts['pidMode'] ?? '';
      $autostartInfo = $autostartMap[$formatted['name']] ?? null;
      $formatted['autostart'] = $autostartInfo ? $autostartInfo['autostart'] : false;
      $formatted['autostartDelay'] = $autostartInfo ? $autostartInfo['autostartDelay'] : 0;
      $formatted['hostPorts'] = $facts['ports'] ?? [];
      $formatted['privileged'] = $facts['privileged'] ?? false;
      $formatted['capAdd'] = $facts['capAdd'] ?? [];
      $formatted['exposedPorts'] = $facts['exposedPorts'] ?? [];
      $formatted['user'] = $facts['user'] ?? '';
      // What the image asks for, so the frontend can tell an override from the
      // image's own USER. Both fields carry the same spelling Docker reports.
      $formatted['imageUser'] = $facts['imageUser'] ?? '';
      $formatted['puid'] = $facts['puid'] ?? '';
      $formatted['pgid'] = $facts['pgid'] ?? '';
      $formatted['umask'] = $facts['umask'] ?? '';
      $formatted['oomKilled'] = $oomMap[$container['Id']] ?? false;
      // NetworkMode holds the network's id when the container was attached by id,
      // but networkSettings is keyed by name, so report the name.
      $network = $networkMap[$formatted['networkMode']] ?? null;
      $formatted['networkMode'] = $network['name'] ?? $formatted['networkMode'];
      $formatted['networkDriver'] = $network['driver'] ?? '';
      $formatted['tailscale'] = TailscaleStatus::resolveContainerTailscale(
        $formatted['name'],
        $formatted['labels'],
        $tsCache,
        $loadHostPeers
      );
      $containers[] = $formatted;
    }

    return $containers;
  }

  /**
   * Build a map of inspect-derived container facts keyed by container ID.
   *
   * Everything here comes from `docker inspect`, which is available regardless
   * of running state — unlike the list response, which omits PublicPort for
   * stopped containers and carries no HostConfig at all. Results are cached
   * permanently per ID (see FACTS_CACHE_PATH); only uncached IDs are
   * inspected, and entries for vanished IDs are pruned.
   *
   * @param array $ids Container IDs from the current list
   * @return array Map of id => facts array (see extractFacts)
   */
  protected function getContainerFactsMap(array $ids)
  {
    $cache = $this->loadJsonCache(self::FACTS_CACHE_PATH);
    $changed = false;

    // Inspect only IDs we haven't seen before.
    $missing = array_values(array_filter($ids, function ($id) use ($cache) {
      return !array_key_exists($id, $cache);
    }));

    if (!empty($missing)) {
      $requests = [];
      foreach ($missing as $id) {
        $requests[$id] = "/containers/" . rawurlencode($id) . "/json";
      }
      $results = $this->requestMulti($requests);

      // Held back until the image lookup below settles, so a container is
      // never cached with a half-answered user.
      $fresh = [];
      $needImage = [];

      foreach ($missing as $id) {
        $inspect = $results[$id] ?? null;
        if ($inspect === null) continue; // transient failure — retry next list
        $facts = self::extractFacts($inspect);
        $facts['imageUser'] = '';
        // The reference the container was created from. Fixed for the life of
        // the container id, unlike the list's Image, which turns into a bare
        // sha256 id once that reference moves to a newer image.
        $facts['configImage'] = (string) ($inspect['Config']['Image'] ?? '');
        $facts += self::extractNamespaceModes($inspect);
        // Asked for whenever the container states a user at all. Docker copies
        // the image's own USER into Config.User, so the value alone cannot say
        // whether anybody chose it. Gating on "looks like root" here instead
        // would put a second copy of the frontend's root test in PHP, and the
        // two drifting apart would bring the wrong answer back with no test to
        // catch it. An empty user is never a finding, so skipping those is safe.
        if ($facts['user'] !== '') {
          $needImage[$id] = (string) ($inspect['Image'] ?? '');
        }
        $fresh[$id] = $facts;
      }

      // One inspect per distinct image, not per container.
      if (!empty($needImage)) {
        $imageRequests = [];
        foreach (array_unique($needImage) as $imageId) {
          if ($imageId !== '') {
            $imageRequests[$imageId] = "/images/" . rawurlencode($imageId) . "/json";
          }
        }
        $imageStatus = [];
        $imageResults = empty($imageRequests) ? [] : $this->requestMulti($imageRequests, $imageStatus);
        $goneImages = array_keys(array_filter($imageStatus, function ($code) {
          return $code === 404;
        }));
        $fresh = self::mergeImageUsers($fresh, $needImage, $imageResults, $goneImages);
      }

      foreach ($fresh as $id => $facts) {
        $cache[$id] = $facts;
        $changed = true;
      }
    }

    // Prune entries for containers no longer present.
    $idSet = array_flip($ids);
    foreach (array_keys($cache) as $id) {
      if (!isset($idSet[$id])) {
        unset($cache[$id]);
        $changed = true;
      }
    }

    if ($changed) {
      $this->saveJsonCache(self::FACTS_CACHE_PATH, $cache);
    }

    return $cache;
  }

  /**
   * id => State.OOMKilled for the listed containers whose last exit was 137.
   * See OOM_CACHE_PATH.
   *
   * @param array $response Raw /containers/json list
   * @return array id => bool
   */
  private function getOomKilledMap(array $response)
  {
    // Most lists have no exit-137 container: skip the cache file entirely. An
    // entry left in it is dropped or checked again by the next list with one.
    $candidates = array_filter($response, [self::class, 'isOomCandidate']);
    if (empty($candidates)) return [];

    $now = time();
    $cache = $this->loadJsonCache(self::OOM_CACHE_PATH);
    $plan = self::planOomChecks($candidates, $cache, $now);

    $results = $this->inspectMany($plan['inspect']);
    foreach ($plan['inspect'] as $id) {
      $state = $results[$id]['State'] ?? null;
      if (!is_array($state)) {
        // Keep the old answer, and wait OOM_RETRY_SECONDS before trying again.
        $plan['cache'][$id] = ['oom' => !empty($cache[$id]['oom']), 'finished' => 0, 'failedAt' => $now];
        continue;
      }
      $finished = strtotime((string) ($state['FinishedAt'] ?? ''));
      $plan['cache'][$id] = ['oom' => !empty($state['OOMKilled']), 'finished' => $finished > 0 ? $finished : 0];
    }

    if ($plan['cache'] !== $cache) {
      $this->saveJsonCache(self::OOM_CACHE_PATH, $plan['cache']);
    }

    $map = [];
    foreach ($plan['cache'] as $id => $entry) {
      $map[$id] = !empty($entry['oom']);
    }
    return $map;
  }

  /** Exited, or restarting, after an exit with 137. */
  public static function isOomCandidate(array $container)
  {
    $state = $container['State'] ?? '';
    return ($state === 'exited' || $state === 'restarting')
      && preg_match('/^(?:Exited|Restarting) \(137\)/', (string) ($container['Status'] ?? '')) === 1;
  }

  /**
   * Which candidates to inspect, and the cache with every other entry
   * dropped: a container gone, or seen in another state, has nothing to say.
   * Pure, so the rule can be tested without a socket.
   *
   * A saved answer stands until the list shows a later exit. The status age
   * is rounded ("5 minutes", "2 hours"), so the exit is only known to be
   * newer once the saved FinishedAt falls before the oldest time the age
   * allows, less a minute for clock skew. Fine-grained where it matters: a
   * container that ran again a minute later shows "Exited (137) 30 seconds
   * ago".
   *
   * @param array $candidates Listed containers that pass isOomCandidate()
   * @param array $cache      id => {oom: bool, finished: int, failedAt?: int}
   * @param int   $now
   * @return array {inspect: string[], cache: array}
   */
  public static function planOomChecks(array $candidates, array $cache, $now)
  {
    $kept = [];
    $inspect = [];
    foreach ($candidates as $container) {
      $id = (string) ($container['Id'] ?? '');
      if ($id === '') continue;
      $entry = $cache[$id] ?? null;
      if (!is_array($entry)) {
        $inspect[] = $id;
        continue;
      }
      $kept[$id] = $entry;
      if (isset($entry['failedAt'])) {
        if ($now - (int) $entry['failedAt'] >= self::OOM_RETRY_SECONDS) $inspect[] = $id;
        continue;
      }
      $maxAge = self::statusAgeUpperBound((string) ($container['Status'] ?? ''));
      if ($maxAge !== null && (int) ($entry['finished'] ?? 0) < $now - $maxAge - 60) {
        $inspect[] = $id;
      }
    }
    return ['inspect' => $inspect, 'cache' => $kept];
  }

  /**
   * The most seconds ago the exit in a status line can have been, from
   * Docker's HumanDuration wording ("Exited (1) About an hour ago"), or null
   * when the line has no age Docker would write.
   *
   * @param string $status
   * @return int|null
   */
  public static function statusAgeUpperBound($status)
  {
    return preg_match('/\) (.+) ago$/', $status, $m) ? self::durationUpperBound($m[1]) : null;
  }

  /**
   * The most seconds a running container can have been up, from a status
   * line such as "Up 19 hours (healthy)", or null for any other line.
   *
   * @param string $status
   * @return int|null
   */
  public static function uptimeUpperBound($status)
  {
    return preg_match('/^Up (.+?)(?: \([^)]*\))?$/', $status, $m) ? self::durationUpperBound($m[1]) : null;
  }

  /** Docker's HumanDuration wording ("About an hour", "5 minutes") as its most seconds. */
  private static function durationUpperBound($age)
  {
    if ($age === 'Less than a second') return 1;
    if ($age === 'About a minute') return 120;
    if ($age === 'About an hour') return 5400;
    if (!preg_match('/^(\d+) (second|minute|hour|day|week|month|year)s?$/', $age, $n)) return null;
    $count = (int) $n[1];
    $unit = ['second' => 1, 'minute' => 60, 'hour' => 3600, 'day' => 86400, 'week' => 604800, 'month' => 2592000, 'year' => 31536000][$n[2]];
    // Hours are rounded to the nearest, the rest are whole units.
    return $n[2] === 'hour' ? (int) (($count + 0.5) * $unit) : ($count + 1) * $unit;
  }

  /**
   * Write each container's image user onto its facts, dropping any container
   * whose image did not come back.
   *
   * Pure, so the rule can be tested without a socket. A container is dropped
   * rather than cached with an empty imageUser because this cache never
   * expires: an empty value reads as "the image asks for no user", which is
   * what makes a container look pinned to root, and the wrong finding would
   * then stay on screen until the next reboot. Dropping it costs one more
   * inspect on the next list.
   *
   * That retry only helps when the failure was transient. An image that
   * Docker reports as gone (404), or a container with no image id, will
   * never resolve, and dropping it meant one more inspect on every list,
   * forever. Those are cached with imageUser set to the container's own
   * user. That reads as "the image asks for this user", so the unknown answer
   * raises no finding, which is what the dropped entry showed before.
   *
   * @param array $fresh        id => facts, each already carrying imageUser ''
   * @param array $needImage    id => image ID, for the containers to resolve
   * @param array $imageResults image ID => /images/{id}/json payload, or absent
   * @param array $goneImages   image IDs that Docker answered 404 for
   * @return array The facts map, minus any container whose image failed
   *               for a reason that may pass
   */
  public static function mergeImageUsers(array $fresh, array $needImage, array $imageResults, array $goneImages = [])
  {
    $gone = array_flip($goneImages);
    foreach ($needImage as $id => $imageId) {
      $image = $imageId === '' ? null : ($imageResults[$imageId] ?? null);
      if (!is_array($image)) {
        if ($imageId === '' || isset($gone[$imageId])) {
          $fresh[$id]['imageUser'] = (string) ($fresh[$id]['user'] ?? '');
        } else {
          unset($fresh[$id]);
        }
        continue;
      }
      $config = isset($image['Config']) && is_array($image['Config']) ? $image['Config'] : [];
      $fresh[$id]['imageUser'] = (string) ($config['User'] ?? '');
    }

    return $fresh;
  }

  /**
   * HostConfig.IpcMode and PidMode from one inspect payload. Docker's list
   * reports only NetworkMode, and these two can also be `container:<ref>`.
   *
   * @param array $inspect Raw /containers/{id}/json payload
   * @return array {ipcMode, pidMode}
   */
  public static function extractNamespaceModes(array $inspect)
  {
    return [
      'ipcMode' => (string) ($inspect['HostConfig']['IpcMode'] ?? ''),
      'pidMode' => (string) ($inspect['HostConfig']['PidMode'] ?? ''),
    ];
  }

  /**
   * Pull everything the container list needs out of one inspect payload.
   *
   * Pure transform, like AdoptBuilder::build() — no socket, no filesystem — so
   * it is unit testable without Docker. `exposedPorts` keeps Docker's own
   * "<port>/<proto>" form; the frontend splits it.
   *
   * These fields are all immutable for a container ID: `docker update` cannot
   * change any of them, and editing one in Unraid's template recreates the
   * container with a new ID. That is what makes FACTS_CACHE_PATH safe to hold
   * forever.
   *
   * @param array $inspect Raw /containers/{id}/json payload
   * @return array {ports, privileged, capAdd, exposedPorts, user, puid, pgid, umask}
   */
  public static function extractFacts(array $inspect)
  {
    $host = isset($inspect['HostConfig']) && is_array($inspect['HostConfig'])
      ? $inspect['HostConfig']
      : [];
    $config = isset($inspect['Config']) && is_array($inspect['Config'])
      ? $inspect['Config']
      : [];

    $capAdd = $host['CapAdd'] ?? [];
    $exposed = $config['ExposedPorts'] ?? [];

    return [
      'ports' => self::parsePortBindings($host['PortBindings'] ?? []),
      'privileged' => !empty($host['Privileged']),
      'capAdd' => is_array($capAdd) ? array_values(array_map('strval', $capAdd)) : [],
      'exposedPorts' => is_array($exposed) ? array_map('strval', array_keys($exposed)) : [],
      // Empty on most containers, because most images declare no USER. When an
      // image does declare one, Docker copies it here, so a value on its own
      // does NOT mean somebody overrode it. The caller pairs this with the
      // image's own user, and only a difference between the two is an override.
      'user' => (string) ($config['User'] ?? ''),
      // The user the process actually ends up as on Unraid. Images from
      // linuxserver.io start as root and drop to these, so they decide who owns
      // the files a container writes into a share, which User above almost
      // never states.
      'puid' => self::envValue($config['Env'] ?? [], 'PUID'),
      'pgid' => self::envValue($config['Env'] ?? [], 'PGID'),
      // Decides the mode of every file the container creates, so it decides
      // whether the user and group above actually keep anybody out. Another
      // linuxserver.io convention; empty means the image never overrode it.
      'umask' => self::envValue($config['Env'] ?? [], 'UMASK'),
    ];
  }

  /**
   * Read one variable out of Docker's ["NAME=value", ...] environment list.
   *
   * Splits on the first '=' only, because a value legitimately contains more of
   * them. Returns '' when the variable is absent, which the frontend reads as
   * "this container does not say who it runs as".
   *
   * A private static helper rather than AdoptBuilder::envMap(): that one is
   * private to another class, and this needs two lookups rather than a whole
   * map. Keeping it here leaves extractFacts() a pure transform that
   * ContainerFactsTest can exercise with one require_once.
   *
   * @param mixed $env
   * @param string $key
   * @return string
   */
  public static function envValue($env, $key)
  {
    $prefix = $key . '=';
    $len = strlen($prefix);

    foreach ((array) $env as $line) {
      $line = (string) $line;
      if (strncmp($line, $prefix, $len) === 0) {
        return substr($line, $len);
      }
    }

    return '';
  }

  /**
   * Normalize a Docker HostConfig.PortBindings map into a flat list.
   *
   * Input shape: "<containerPort>/<proto>" => [ {HostIp, HostPort}, ... ].
   * An empty binding (declared but unpublished) is skipped. PHP json_decode
   * turns an empty {} into [], which yields an empty list naturally.
   *
   * Static so extractFacts() can stay a pure transform.
   *
   * @param mixed $portBindings
   * @return array List of {hostIp, hostPort, containerPort, type}
   */
  public static function parsePortBindings($portBindings)
  {
    if (!is_array($portBindings)) {
      return [];
    }

    $hostPorts = [];
    foreach ($portBindings as $portProto => $bindings) {
      if (empty($bindings) || !is_array($bindings)) continue;

      $parts = explode('/', (string) $portProto);
      $containerPort = (int) $parts[0];
      $type = $parts[1] ?? 'tcp';

      foreach ($bindings as $binding) {
        $hostPort = $binding['HostPort'] ?? '';
        if ($hostPort === '') continue;
        $hostPorts[] = [
          'hostIp' => $binding['HostIp'] ?? '',
          'hostPort' => (int) $hostPort,
          'containerPort' => $containerPort,
          'type' => $type,
        ];
      }
    }

    return $hostPorts;
  }

  /**
   * Get container details
   *
   * @param string $id Container ID or name
   * @return array|null Container object or null if not found
   */
  public function inspectContainer($id)
  {
    $response = $this->request('GET', "/containers/" . rawurlencode($id) . "/json");

    if (!$response) {
      return null;
    }

    return $this->formatContainerDetail($response);
  }

  /**
   * Start a container
   *
   * @param string $id Container ID or name
   * @return bool Success
   */
  public function startContainer($id)
  {
    // Docker answers a start on a paused container with 304 and leaves it
    // paused, so a paused container is resumed instead. Every caller (the
    // API, schedules) gets that for free.
    $info = $this->inspectContainerRaw($id);
    if (!empty($info['State']['Paused'])) {
      return $this->unpauseContainer($id);
    }
    $response = $this->request('POST', "/containers/" . rawurlencode($id) . "/start", null, self::START_TIMEOUT);
    return $response !== false;
  }

  /**
   * Stop a container
   *
   * @param string $id Container ID or name
   * @param int $timeout Seconds to wait before killing
   * @return bool Success
   */
  public function stopContainer($id, $timeout = 10)
  {
    $response = $this->request('POST', "/containers/" . rawurlencode($id) . "/stop?t={$timeout}", null, $timeout + 5);
    return $response !== false;
  }

  /**
   * Restart a container
   *
   * @param string $id Container ID or name
   * @param int $timeout Seconds to wait before killing
   * @return bool Success
   */
  public function restartContainer($id, $timeout = 10)
  {
    $response = $this->request('POST', "/containers/" . rawurlencode($id) . "/restart?t={$timeout}", null, $timeout + 5);
    return $response !== false;
  }

  public function pauseContainer($id)
  {
    $response = $this->request('POST', "/containers/" . rawurlencode($id) . "/pause");
    return $response !== false;
  }

  public function unpauseContainer($id)
  {
    $response = $this->request('POST', "/containers/" . rawurlencode($id) . "/unpause");
    return $response !== false;
  }

  /**
   * Remove a container
   *
   * @param string $id Container ID or name
   * @param bool $force Force removal
   * @param bool $volumes Also remove the anonymous volumes the container made itself (a volume of a source container stays)
   * @param int $timeout Seconds before the request is cut off
   * @return bool Success
   */
  public function removeContainer($id, $force = false, $volumes = false, $timeout = self::REMOVE_TIMEOUT)
  {
    $query = http_build_query(array_filter(['force' => $force ? 1 : 0, 'v' => $volumes ? 1 : 0]));
    $response = $this->request('DELETE', "/containers/" . rawurlencode($id) . ($query !== '' ? "?{$query}" : ''), null, $timeout);
    return $response !== false;
  }

  /**
   * Remove a Docker image
   */
  public function removeImage($imageId, $force = false)
  {
    $params = $force ? '?force=1' : '';
    $response = $this->request('DELETE', "/images/" . rawurlencode($imageId) . $params);
    return $response !== false;
  }

  /**
   * Get container logs
   *
   * @param string $id Container ID or name
   * @param int $tail Number of lines from end
   * @return string|false Logs, or false if Docker refused to serve them
   *                      (see getLastError). An empty string means the
   *                      container simply hasn't logged anything.
   */
  public function getContainerLogs($id, $tail = 100)
  {
    $raw = $this->requestRaw('GET', "/containers/" . rawurlencode($id) . "/logs?stdout=1&stderr=1&timestamps=1&tail={$tail}");
    if ($raw === false) {
      // A 400 from /logs specifically means the container's logging driver
      // can't be read back (--log-driver=none, syslog, …). This is the only
      // layer that knows which endpoint was called, so the explanation is
      // attached here rather than sniffed out of the message text upstream.
      if ($this->lastErrorCode === 400) {
        $this->lastError .= " \u{2014} this container's logging driver may not support reading logs";
      }
      return false;
    }
    if ($raw === '') {
      return '';
    }

    return $this->formatLogStream($raw);
  }

  /**
   * Turn a raw /logs response into display-ready text, newest line first.
   *
   * Pure (no socket access) so it can be exercised directly against fixtures.
   *
   * @param string $raw Raw response body from the /logs endpoint
   * @return string
   */
  private function formatLogStream($raw)
  {
    $output = $this->looksMultiplexed($raw) ? $this->demuxLogStream($raw) : $raw;

    // Normalise line endings. TTY containers emit CRLF; everything downstream
    // (and the frontend's split on "\n") assumes bare LF.
    $output = str_replace("\r\n", "\n", $output);

    // Strip terminal escape sequences: CSI (including private-parameter forms
    // like \x1b[?25l, which TTY containers emit constantly) and OSC title
    // sequences terminated by BEL or ST.
    $output = preg_replace(
      '/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\\\)/',
      '',
      $output
    );

    // Docker stamps each line in UTC. Show that stamp in the server's own time
    // zone, the default config.php sets, so it reads in order beside the lines
    // below whose own local timestamp replaces it.
    $zone = new DateTimeZone(date_default_timezone_get());
    $utc = new DateTimeZone('UTC');
    $output = preg_replace_callback(
      '/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})\.\d+Z/m',
      function ($m) use ($zone, $utc) {
        $stamp = new DateTime($m[1] . ' ' . $m[2], $utc);
        return $stamp->setTimezone($zone)->format('Y-m-d H:i:s');
      },
      $output
    );

    // Simplify any other Docker RFC3339Nano timestamps to YYYY-MM-DD HH:MM:SS
    $output = preg_replace(
      '/(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})\.\d+Z/',
      '$1 $2',
      $output
    );

    // A bare CR rewrites the current line in a terminal, so keep only what a
    // terminal would leave visible. Docker timestamps each *write*, not each
    // CR-separated segment, so the prefix is captured and put back — otherwise
    // progress lines come out untimestamped among timestamped neighbours.
    // Greedy `.` never crosses a newline, so this is per line.
    $output = preg_replace(
      '/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} )?.*\r/m',
      '$1',
      $output
    );

    // Remove Docker's timestamp prefix when the log line already contains its own timestamp
    $lines = explode("\n", rtrim($output, "\n"));
    foreach ($lines as &$line) {
      // Docker's simplified prefix is "YYYY-MM-DD HH:MM:SS " (20 chars).
      // If the remaining content starts with a date or time pattern, strip the prefix.
      if (preg_match('/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} (\d{4}[-\/]|\d{2}:\d{2}|\[\d{4}[-\/]|\d{2}[-\/]\w{3}[-\/])/', $line)) {
        $line = substr($line, 20);
      }
    }
    unset($line);

    // Reverse line order so newest lines appear first
    $lines = array_reverse($lines);
    $output = implode("\n", $lines);

    return $output;
  }

  /**
   * Does this response use Docker's multiplexed framing?
   *
   * Docker only frames the log stream when the container was created *without*
   * a TTY. With Tty=true it returns a raw stream and the 8-byte headers are
   * absent — parsing that as framed silently yields nothing, because the log
   * text decodes to an absurd frame size that fails the bounds check.
   *
   * Because we always request timestamps=1, a raw stream begins with the ASCII
   * digit of the year ("2", 0x32), which fails the stream-type test below;
   * a framed stream begins with 0x00-0x02 followed by three NUL bytes. Real
   * log text cannot plausibly start that way.
   *
   * @param string $raw
   * @return bool
   */
  private function looksMultiplexed($raw)
  {
    if (strlen($raw) < 8) {
      return false;
    }

    // byte 0: stream type (0 = stdin, 1 = stdout, 2 = stderr)
    if (ord($raw[0]) > 2) {
      return false;
    }

    // bytes 1-3: reserved, always NUL
    if ($raw[1] !== "\0" || $raw[2] !== "\0" || $raw[3] !== "\0") {
      return false;
    }

    // bytes 4-7: payload size (big-endian uint32)
    return unpack('N', substr($raw, 4, 4))[1] > 0;
  }

  /**
   * Strip Docker's 8-byte multiplexed stream headers, concatenating payloads.
   *
   * @param string $raw
   * @return string
   */
  private function demuxLogStream($raw)
  {
    $output = '';
    $offset = 0;
    $len = strlen($raw);
    while ($offset + 8 <= $len) {
      // bytes 4-7: payload size (big-endian uint32)
      $frameSize = unpack('N', substr($raw, $offset + 4, 4))[1];
      $offset += 8;
      if ($frameSize > 0 && $offset + $frameSize <= $len) {
        $output .= substr($raw, $offset, $frameSize);
      }
      $offset += $frameSize;
    }

    return $output;
  }

  /**
   * Get one-shot container stats (CPU, memory, network, block I/O)
   *
   * @param string $id Container ID or name
   * @return array|null Raw stats or null on error
   */
  public function getContainerStats($id)
  {
    $response = $this->request('GET', "/containers/" . rawurlencode($id) . "/stats?stream=0");
    return $response ?: null;
  }

  /**
   * Get image info
   *
   * @param string $imageId Image ID or name
   * @return array|null Image detail or null on error
   */
  public function getImageInfo($imageId)
  {
    $response = $this->request('GET', "/images/" . rawurlencode($imageId) . "/json");
    return $response ?: null;
  }

  /**
   * Get a network's driver (bridge, macvlan, ipvlan, host, null).
   *
   * Unraid publishes ports with -p only on bridge networks; on the others it
   * converts them to TCP_PORT_n variables instead. Adoption needs the driver to
   * describe that accurately before the user commits.
   *
   * @param string $name Network name, e.g. 'bridge' or 'br0'
   * @return string Driver name, or '' when it cannot be determined
   */
  public function getNetworkDriver($name)
  {
    if ($name === '' || strpos($name, 'container:') === 0) {
      return '';
    }
    $response = $this->request('GET', '/networks/' . urlencode($name));
    return is_array($response) ? (string)($response['Driver'] ?? '') : '';
  }

  /**
   * Every Docker network's name and driver (`bridge`, `host`, `macvlan`, `ipvlan`, ...),
   * keyed by each value HostConfig.NetworkMode can hold: name, id and 12-character id.
   *
   * @return array<string, array{name: string, driver: string}>
   */
  public function getNetworkMap()
  {
    $response = $this->request('GET', '/networks');
    if (!is_array($response)) {
      return [];
    }
    $byName = [];
    $byId = [];
    foreach ($response as $network) {
      if (!is_array($network)) continue;
      $name = (string)($network['Name'] ?? '');
      $driver = (string)($network['Driver'] ?? '');
      $id = (string)($network['Id'] ?? '');
      if ($name === '' || $driver === '') continue;
      $entry = ['name' => $name, 'driver' => $driver];
      $byName[$name] = $entry;
      if ($id !== '') {
        $byId[$id] = $entry;
        $byId[substr($id, 0, 12)] = $entry;
      }
    }
    // A name wins over an id, as it does in Docker.
    return $byName + $byId;
  }

  /** @return array{valid: bool, map: array} */
  protected function readContainerTailscaleCache(): array
  {
    return TailscaleStatus::readContainerTailscaleMap();
  }

  /** @return array<string, array{dnsName: ?string, magicDnsEnabled: bool, online: ?bool}> */
  protected function loadHostTailscalePeers(): array
  {
    return TailscaleStatus::getHostPeers();
  }

  /**
   * Get container log file size
   *
   * @param string $fullId Full container ID (64 chars)
   * @return int Size in bytes (0 if not found)
   */
  public function getContainerLogSize($fullId)
  {
    // A full container id is 64 hex characters. The callers fall back to the
    // id from the request when Docker returns none, and that value goes into
    // a filesystem path here, so anything else is refused.
    if (!is_string($fullId) || !preg_match('/^[a-f0-9]{64}$/', $fullId)) {
      return 0;
    }

    $logPath = "/var/lib/docker/containers/{$fullId}/{$fullId}-json.log";
    if (file_exists($logPath)) {
      return (int) filesize($logPath);
    }
    return 0;
  }

  /**
   * Get formatted stats for a container
   *
   * Orchestrates calls to stats, inspect, and image endpoints,
   * then computes CPU %, memory %, and aggregates all metrics.
   *
   * @param string $id Container ID or name
   * @return array|null Formatted stats or null if container not running
   */
  public function formatStats($id)
  {
    $stats = $this->getContainerStats($id);
    if (!$stats) {
      return null;
    }

    $cpu = $this->calculateCpuPercent($stats);
    $mem = $this->calculateMemoryStats($stats);
    $blockIO = $this->calculateBlockIO($stats);
    $netIO = $this->calculateNetworkIO($stats);
    $pids = $this->calculatePids($stats);

    // Inspect for restart count and startedAt
    $inspect = $this->inspectContainer($id);
    $restartCount = $inspect['restartCount'] ?? 0;
    $startedAt = $inspect['state']['startedAt'] ?? '';

    // Image size
    $imageSize = 0;
    $imageId = $inspect['imageId'] ?? '';
    if ($imageId) {
      $imageInfo = $this->getImageInfo($imageId);
      $imageSize = $imageInfo['Size'] ?? 0;
    }

    // Log size (need full 64-char container ID)
    $fullId = $stats['id'] ?? $id;
    $logSize = $this->getContainerLogSize($fullId);

    return [
      'cpuPercent' => $cpu,
      'memoryUsage' => $mem['usage'],
      'memoryLimit' => $mem['limit'],
      'memoryPercent' => $mem['percent'],
      'blockRead' => $blockIO['read'],
      'blockWrite' => $blockIO['write'],
      'netRx' => $netIO['rx'],
      'netTx' => $netIO['tx'],
      'pids' => $pids,
      'restartCount' => $restartCount,
      'startedAt' => $startedAt,
      'imageSize' => $imageSize,
      'logSize' => $logSize,
      'hostCpus' => $this->getHostCpuCount($stats),
      'hostMemory' => $this->readHostMemoryTotal(),
    ];
  }

  /**
   * Execute multiple Docker API requests in parallel via curl_multi
   *
   * @param array $requests Associative array of ['key' => '/api/path', ...]
   * @param array $status   Filled with ['key' => HTTP status, ...], 0 for a
   *                        transport failure, so a caller can tell a 404 from
   *                        a timeout
   * @return array Associative array of ['key' => decoded_json | null, ...]
   */
  private function requestMulti($requests, &$status = [])
  {
    $status = [];
    if (empty($requests)) {
      return [];
    }

    $mh = curl_multi_init();
    $handles = [];

    foreach ($requests as $key => $path) {
      $url = "http://localhost/{$this->apiVersion}{$path}";
      $ch = curl_init();
      curl_setopt($ch, CURLOPT_UNIX_SOCKET_PATH, $this->socketPath);
      curl_setopt($ch, CURLOPT_URL, $url);
      curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
      curl_setopt($ch, CURLOPT_HEADER, false);
      curl_setopt($ch, CURLOPT_TIMEOUT, 5);
      curl_multi_add_handle($mh, $ch);
      $handles[$key] = $ch;
    }

    // Execute all handles
    $running = null;
    do {
      curl_multi_exec($mh, $running);
      if ($running > 0) {
        curl_multi_select($mh);
      }
    } while ($running > 0);

    // Collect results
    $results = [];
    foreach ($handles as $key => $ch) {
      $response = curl_multi_getcontent($ch);
      $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
      $error = curl_error($ch);
      $status[$key] = $error ? 0 : (int) $httpCode;

      if ($error || $httpCode < 200 || $httpCode >= 300) {
        $results[$key] = null;
      } else {
        $decoded = json_decode($response, true);
        $results[$key] = ($decoded === null && json_last_error() !== JSON_ERROR_NONE) ? null : $decoded;
      }

      curl_multi_remove_handle($mh, $ch);
      curl_close($ch);
    }

    curl_multi_close($mh);
    return $results;
  }

  private function detectCgroupLayout($fullId)
  {
    if (self::$cgroupLayoutDetected) {
      return self::$cgroupLayout;
    }
    self::$cgroupLayoutDetected = true;

    $patterns = [
      'v2-systemd' => "/sys/fs/cgroup/system.slice/docker-{$fullId}.scope",
      'v2-flat'    => "/sys/fs/cgroup/docker/{$fullId}",
      'v1'         => "/sys/fs/cgroup/cpu/docker/{$fullId}",
    ];

    foreach ($patterns as $layout => $path) {
      if (is_dir($path)) {
        self::$cgroupLayout = $layout;
        return $layout;
      }
    }

    self::$cgroupLayout = null;
    return null;
  }

  private function getCgroupDir($layout, $fullId, $subsystem = null)
  {
    switch ($layout) {
      case 'v2-systemd':
        return "/sys/fs/cgroup/system.slice/docker-{$fullId}.scope";
      case 'v2-flat':
        return "/sys/fs/cgroup/docker/{$fullId}";
      case 'v1':
        $sub = $subsystem ?: 'cpu';
        return "/sys/fs/cgroup/{$sub}/docker/{$fullId}";
      default:
        return null;
    }
  }

  private function readSystemCpuInfo()
  {
    $result = ['system_time' => 0, 'online_cpus' => 1];
    $procStat = @file_get_contents('/proc/stat');
    if ($procStat === false) return $result;

    $firstLine = strtok($procStat, "\n");
    $parts = preg_split('/\s+/', $firstLine);
    if (count($parts) >= 5) {
      $total = 0;
      for ($i = 1; $i < count($parts); $i++) {
        $total += (int) $parts[$i];
      }
      // 1e7 ns per jiffy (100 jiffies/sec on Linux)
      $result['system_time'] = $total * 10000000;
    }
    $cpuCount = preg_match_all('/^cpu\d+/m', $procStat);
    if ($cpuCount > 0) {
      $result['online_cpus'] = $cpuCount;
    }

    return $result;
  }

  private function readCgroupStats($fullId, $layout, $systemCpu)
  {
    $result = [
      'cpu_usage' => 0,
      'system_time' => $systemCpu['system_time'],
      'online_cpus' => $systemCpu['online_cpus'],
      'memory_usage' => 0,
      'memory_inactive_file' => 0,
      'memory_limit' => 0,
      'io_read' => 0,
      'io_write' => 0,
      'pids' => 0,
    ];

    if ($layout === 'v1') {
      return $this->readCgroupV1Stats($fullId, $result);
    }

    $dir = $this->getCgroupDir($layout, $fullId);
    if (!$dir || !is_dir($dir)) return null;

    $cpuStat = @file_get_contents($dir . '/cpu.stat');
    if ($cpuStat !== false && preg_match('/usage_usec\s+(\d+)/', $cpuStat, $m)) {
      // cpu.stat reports microseconds; convert to nanoseconds to match v1/Docker convention
      $result['cpu_usage'] = (int) $m[1] * 1000;
    }

    $memCurrent = @file_get_contents($dir . '/memory.current');
    if ($memCurrent !== false) {
      $result['memory_usage'] = (int) trim($memCurrent);
    }
    $memStat = @file_get_contents($dir . '/memory.stat');
    if ($memStat !== false) {
      $result['memory_inactive_file'] = self::parseMemoryStatValue($memStat, 'inactive_file');
    }
    $memMax = @file_get_contents($dir . '/memory.max');
    if ($memMax !== false) {
      $val = trim($memMax);
      $result['memory_limit'] = ($val === 'max') ? PHP_INT_MAX : (int) $val;
    }

    $ioStat = @file_get_contents($dir . '/io.stat');
    if ($ioStat !== false) {
      foreach (explode("\n", $ioStat) as $line) {
        if (preg_match('/rbytes=(\d+)/', $line, $m)) {
          $result['io_read'] += (int) $m[1];
        }
        if (preg_match('/wbytes=(\d+)/', $line, $m)) {
          $result['io_write'] += (int) $m[1];
        }
      }
    }

    $pidsCurrent = @file_get_contents($dir . '/pids.current');
    if ($pidsCurrent !== false) {
      $result['pids'] = (int) trim($pidsCurrent);
    }

    return $result;
  }

  private function readCgroupV1Stats($fullId, $result)
  {
    $cpuDir = $this->getCgroupDir('v1', $fullId, 'cpuacct');
    $usage = @file_get_contents($cpuDir . '/cpuacct.usage');
    if ($usage !== false) {
      $result['cpu_usage'] = (int) trim($usage);
    }

    $memDir = $this->getCgroupDir('v1', $fullId, 'memory');
    $memUsage = @file_get_contents($memDir . '/memory.usage_in_bytes');
    if ($memUsage !== false) {
      $result['memory_usage'] = (int) trim($memUsage);
    }
    $memStat = @file_get_contents($memDir . '/memory.stat');
    if ($memStat !== false) {
      $result['memory_inactive_file'] = self::parseMemoryStatValue($memStat, 'total_inactive_file');
    }
    $memLimit = @file_get_contents($memDir . '/memory.limit_in_bytes');
    if ($memLimit !== false) {
      $val = (int) trim($memLimit);
      $result['memory_limit'] = ($val > 1e17) ? PHP_INT_MAX : $val;
    }

    $blkDir = $this->getCgroupDir('v1', $fullId, 'blkio');
    $blkio = @file_get_contents($blkDir . '/blkio.throttle.io_service_bytes');
    if ($blkio !== false) {
      foreach (explode("\n", $blkio) as $line) {
        $parts = preg_split('/\s+/', trim($line));
        if (count($parts) === 3) {
          if (strtolower($parts[1]) === 'read') $result['io_read'] += (int) $parts[2];
          if (strtolower($parts[1]) === 'write') $result['io_write'] += (int) $parts[2];
        }
      }
    }

    $pidsDir = $this->getCgroupDir('v1', $fullId, 'pids');
    $pidsCurrent = @file_get_contents($pidsDir . '/pids.current');
    if ($pidsCurrent !== false) {
      $result['pids'] = (int) trim($pidsCurrent);
    }

    return $result;
  }

  private function readNetworkStats($fullId, $layout)
  {
    $rx = 0;
    $tx = 0;

    $dir = $this->getCgroupDir($layout, $fullId, 'pids');
    if (!$dir) return ['rx' => 0, 'tx' => 0];

    $procsFile = ($layout === 'v1') ? $dir . '/cgroup.procs' : $this->getCgroupDir($layout, $fullId) . '/cgroup.procs';
    $procs = @file_get_contents($procsFile);
    if ($procs === false) return ['rx' => 0, 'tx' => 0];

    $pid = (int) strtok(trim($procs), "\n");
    if ($pid <= 0) return ['rx' => 0, 'tx' => 0];

    // /proc/{pid}/net/dev reads from the container's network namespace
    $netDev = @file_get_contents("/proc/{$pid}/net/dev");
    if ($netDev === false) return ['rx' => 0, 'tx' => 0];

    foreach (explode("\n", $netDev) as $line) {
      $line = trim($line);
      if (strpos($line, ':') === false) continue;
      list($iface, $stats) = explode(':', $line, 2);
      $iface = trim($iface);
      if ($iface === 'lo') continue;

      $fields = preg_split('/\s+/', trim($stats));
      if (count($fields) >= 9) {
        $rx += (int) $fields[0];
        $tx += (int) $fields[8];
      }
    }

    return ['rx' => $rx, 'tx' => $tx];
  }

  private function loadJsonCache($path)
  {
    $data = @file_get_contents($path);
    if ($data === false) return [];
    $decoded = json_decode($data, true);
    return is_array($decoded) ? $decoded : [];
  }

  private function saveJsonCache($path, $data)
  {
    $tmp = $path . '.tmp.' . getmypid();
    file_put_contents($tmp, json_encode($data));
    rename($tmp, $path);
  }

  /**
   * Read the host's total memory (MemTotal) from /proc/meminfo, in bytes.
   *
   * Cached per instance — /proc/meminfo does not change within a request's
   * lifetime, and this is called once per container in a batch.
   *
   * @return int Host MemTotal in bytes, or 0 if it could not be read
   */
  private function readHostMemoryTotal()
  {
    if ($this->hostMemoryTotal !== null) {
      return $this->hostMemoryTotal;
    }

    $total = 0;
    $memInfo = @file_get_contents('/proc/meminfo');
    if ($memInfo && preg_match('/MemTotal:\s+(\d+)\s+kB/', $memInfo, $m)) {
      $total = (int) $m[1] * 1024;
    }

    $this->hostMemoryTotal = $total;
    return $total;
  }

  /**
   * Fast batch stats using cgroup filesystem reads + cached slow data.
   * Falls back to Docker API if cgroup reads are unavailable.
   *
   * @param array $ids Array of container IDs (full 64-char format from frontend)
   * @return array Associative array of ['id' => formattedStats | null, ...]
   */
  public function fetchBatchStatsFast($ids)
  {
    if (empty($ids)) return [];

    $layout = $this->detectCgroupLayout($ids[0]);
    if (!$layout) {
      return $this->fetchBatchStats($ids);
    }

    $systemCpu = $this->readSystemCpuInfo();

    $cgroupData = [];
    $netData = [];
    $fallbackSet = [];

    foreach ($ids as $id) {
      $cg = $this->readCgroupStats($id, $layout, $systemCpu);
      if ($cg === null) {
        $fallbackSet[$id] = true;
        continue;
      }

      $cgroupData[$id] = $cg;
      $netData[$id] = $this->readNetworkStats($id, $layout);
    }

    $prevSamples = $this->loadJsonCache(self::CPU_SAMPLES_PATH);
    $newSamples = [];

    foreach ($cgroupData as $id => $cg) {
      $newSamples[$id] = [
        'cpu_usage' => $cg['cpu_usage'],
        'system_time' => $cg['system_time'],
      ];
    }

    $slowCache = $this->loadJsonCache(self::SLOW_CACHE_PATH);
    $now = time();
    $staleIds = [];

    foreach ($ids as $id) {
      if (isset($fallbackSet[$id])) continue;
      $cached = $slowCache[$id] ?? null;
      if (!$cached || ($now - ($cached['cachedAt'] ?? 0)) > self::SLOW_CACHE_TTL) {
        $staleIds[] = $id;
      }
    }

    if (!empty($staleIds)) {
      $inspectRequests = [];
      foreach ($staleIds as $id) {
        $inspectRequests[$id] = "/containers/" . rawurlencode($id) . "/json";
      }
      $inspectResults = $this->requestMulti($inspectRequests);

      $imageMap = [];
      foreach ($inspectResults as $id => $inspect) {
        if (!$inspect) continue;
        $imageId = $inspect['Image'] ?? '';
        if ($imageId) $imageMap[$imageId][] = $id;
      }

      $imageRequests = [];
      foreach (array_keys($imageMap) as $imageId) {
        $imageRequests[$imageId] = "/images/" . rawurlencode($imageId) . "/json";
      }
      $imageResults = $this->requestMulti($imageRequests);

      foreach ($staleIds as $id) {
        $inspect = $inspectResults[$id] ?? null;
        if (!$inspect) continue;

        $imageId = $inspect['Image'] ?? '';
        $imageSize = 0;
        if ($imageId && isset($imageResults[$imageId])) {
          $imageSize = $imageResults[$imageId]['Size'] ?? 0;
        }

        $fullId = $inspect['Id'] ?? $id;
        $logSize = $this->getContainerLogSize($fullId);

        $slowCache[$id] = [
          'restartCount' => $inspect['RestartCount'] ?? 0,
          'startedAt' => $inspect['State']['StartedAt'] ?? '',
          'imageSize' => $imageSize,
          'logSize' => $logSize,
          'cachedAt' => $now,
        ];
      }

      $this->saveJsonCache(self::SLOW_CACHE_PATH, $slowCache);
    }

    $output = [];
    $hostMemory = $this->readHostMemoryTotal();

    foreach ($ids as $id) {
      if (isset($fallbackSet[$id])) {
        $output[$id] = null;
        continue;
      }

      $cg = $cgroupData[$id];
      $net = $netData[$id];
      $prev = $prevSamples[$id] ?? null;
      $slow = $slowCache[$id] ?? [];

      $cpuPercent = 0.0;
      if ($prev) {
        $cpuDelta = $cg['cpu_usage'] - $prev['cpu_usage'];
        $sysDelta = $cg['system_time'] - $prev['system_time'];
        if ($sysDelta > 0 && $cpuDelta >= 0) {
          $cpuPercent = round(($cpuDelta / $sysDelta) * $cg['online_cpus'] * 100, 2);
        }
      }

      $memLimit = $cg['memory_limit'];
      if ($memLimit === PHP_INT_MAX) {
        $memLimit = $hostMemory;
      }

      $memUsage = $this->memoryMode() === 'docker'
        ? self::dockerMemoryUsage($cg['memory_usage'], $cg['memory_inactive_file'])
        : $cg['memory_usage'];
      $memPercent = $memLimit > 0 ? round(($memUsage / $memLimit) * 100, 2) : 0;

      $output[$id] = [
        'cpuPercent' => $cpuPercent,
        'memoryUsage' => $memUsage,
        'memoryLimit' => $memLimit,
        'memoryPercent' => $memPercent,
        'blockRead' => $cg['io_read'],
        'blockWrite' => $cg['io_write'],
        'netRx' => $net['rx'],
        'netTx' => $net['tx'],
        'pids' => $cg['pids'],
        'restartCount' => $slow['restartCount'] ?? 0,
        'startedAt' => $slow['startedAt'] ?? '',
        'imageSize' => $slow['imageSize'] ?? 0,
        'logSize' => $slow['logSize'] ?? 0,
        'hostCpus' => $cg['online_cpus'],
        'hostMemory' => $hostMemory,
      ];
    }

    $this->saveJsonCache(self::CPU_SAMPLES_PATH, $newSamples);

    if (!empty($fallbackSet)) {
      $fallbackStats = $this->fetchBatchStats(array_keys($fallbackSet));
      foreach ($fallbackStats as $id => $stats) {
        $output[$id] = $stats;
      }
    }

    return $output;
  }

  /**
   * Fetch stats for multiple containers in parallel (Docker API fallback)
   *
   * Runs 3 phases of parallel requests instead of sequential per-container calls:
   *   Phase 1: All container stats in parallel
   *   Phase 2: All container inspects in parallel
   *   Phase 3: All unique image inspects in parallel (deduped)
   *
   * @param array $ids Array of container IDs
   * @return array Associative array of ['id' => formattedStats | null, ...]
   */
  public function fetchBatchStats($ids)
  {
    if (empty($ids)) {
      return [];
    }

    // Phase 1: Fetch all container stats in parallel
    $statsRequests = [];
    foreach ($ids as $id) {
      $statsRequests[$id] = "/containers/" . rawurlencode($id) . "/stats?stream=0";
    }
    $statsResults = $this->requestMulti($statsRequests);

    // Phase 2: Fetch all container inspects in parallel
    $inspectRequests = [];
    foreach ($ids as $id) {
      if ($statsResults[$id] !== null) {
        $inspectRequests[$id] = "/containers/" . rawurlencode($id) . "/json";
      }
    }
    $inspectResults = $this->requestMulti($inspectRequests);

    // Phase 3: Collect unique image IDs and fetch image info in parallel
    $imageMap = []; // imageId => [containerId, ...]
    foreach ($inspectResults as $id => $inspect) {
      if ($inspect === null) continue;
      $imageId = $inspect['Image'] ?? '';
      if ($imageId) {
        $imageMap[$imageId][] = $id;
      }
    }

    $imageRequests = [];
    foreach (array_keys($imageMap) as $imageId) {
      $imageRequests[$imageId] = "/images/" . rawurlencode($imageId) . "/json";
    }
    $imageResults = $this->requestMulti($imageRequests);

    // Phase 4: Assemble formatted stats for each container
    $output = [];
    foreach ($ids as $id) {
      $stats = $statsResults[$id] ?? null;
      if (!$stats) {
        $output[$id] = null;
        continue;
      }

      $cpu = $this->calculateCpuPercent($stats);
      $mem = $this->calculateMemoryStats($stats);
      $blockIO = $this->calculateBlockIO($stats);
      $netIO = $this->calculateNetworkIO($stats);
      $pids = $this->calculatePids($stats);

      // Inspect data
      $inspect = $inspectResults[$id] ?? null;
      $restartCount = $inspect['RestartCount'] ?? 0;
      $startedAt = $inspect['State']['StartedAt'] ?? '';

      // Image size (deduped)
      $imageSize = 0;
      $imageId = $inspect['Image'] ?? '';
      if ($imageId && isset($imageResults[$imageId])) {
        $imageSize = $imageResults[$imageId]['Size'] ?? 0;
      }

      // Log size
      $fullId = $stats['id'] ?? $id;
      $logSize = $this->getContainerLogSize($fullId);

      $output[$id] = [
        'cpuPercent' => $cpu,
        'memoryUsage' => $mem['usage'],
        'memoryLimit' => $mem['limit'],
        'memoryPercent' => $mem['percent'],
        'blockRead' => $blockIO['read'],
        'blockWrite' => $blockIO['write'],
        'netRx' => $netIO['rx'],
        'netTx' => $netIO['tx'],
        'pids' => $pids,
        'restartCount' => $restartCount,
        'startedAt' => $startedAt,
        'imageSize' => $imageSize,
        'logSize' => $logSize,
        'hostCpus' => $this->getHostCpuCount($stats),
        'hostMemory' => $this->readHostMemoryTotal(),
      ];
    }

    return $output;
  }

  /**
   * Get local image digest from RepoDigests
   *
   * @param string $imageRef Image name or ID
   * @return string|null Digest string or null
   */
  public function getImageDigest($imageRef)
  {
    $info = $this->getImageInfo($imageRef);
    if (!$info) return null;

    $digests = $info['RepoDigests'] ?? [];
    return !empty($digests) ? $digests[0] : null;
  }

  /**
   * Get remote image digest via Docker distribution API
   *
   * Uses the Docker daemon's /distribution endpoint. The daemon holds no
   * registry credentials of its own, so the docker CLI login for the image's
   * registry goes with the request as X-Registry-Auth (see registryAuth.php).
   *
   * @param string $imageName Full image reference (e.g. linuxserver/plex:latest)
   * @return string|null Remote digest or null on error
   */
  public function getRemoteImageDigest($imageName)
  {
    $auth = $this->registryAuthHeader($imageName);
    $this->nextRequestHeaders = $auth !== null ? [$auth] : [];
    $response = $this->request('GET', "/distribution/{$imageName}/json", null, 15);
    if (!$response) return null;

    return $response['Descriptor']['digest'] ?? null;
  }

  /**
   * The X-Registry-Auth header for an image, or null when the docker CLI
   * config holds no login for its registry.
   */
  protected function registryAuthHeader($imageName)
  {
    return dfmRegistryAuthHeader($imageName, $this->dockerConfigPath);
  }

  /** The bare "sha256:..." part of a RepoDigest "name@sha256:..."; the input when it has no '@'. */
  public static function digestHash($digest)
  {
    $at = strpos($digest, '@');
    return $at !== false ? substr($digest, $at + 1) : $digest;
  }

  /**
   * Pick which of an image's RepoDigests to compare with the registry digest.
   *
   * An image that was re-pulled can carry more than one digest, and nothing
   * guarantees the current one comes first. Prefer the digest that equals the
   * registry's; otherwise fall back to the first, so a real update is still
   * reported.
   *
   * @param string[] $repoDigests "name@sha256:..." entries from the image
   * @param string|null $remoteDigest Bare "sha256:..." digest from the registry
   * @return string|null The chosen entry, or null when the image has none
   */
  public static function pickLocalDigest(array $repoDigests, $remoteDigest)
  {
    if (empty($repoDigests)) return null;
    if (is_string($remoteDigest) && $remoteDigest !== '') {
      foreach ($repoDigests as $digest) {
        if (self::digestHash($digest) === $remoteDigest) return $digest;
      }
    }
    return $repoDigests[0];
  }

  /**
   * Check if an image has an update available
   *
   * @param string $imageName Image reference (e.g. linuxserver/plex:latest)
   * @param string $localImageId Local image ID for digest lookup
   * @return array Result with update_available, local_digest, remote_digest, error
   */
  public function checkImageUpdate($imageName, $localImageId)
  {
    $result = [
      'update_available' => false,
      'local_digest' => null,
      'remote_digest' => null,
      'source_url' => null,
      'error' => null,
    ];

    // Single lookup: pull digest and OCI source label from the same payload
    $info = $this->getImageInfo($localImageId);
    $digests = [];
    if ($info) {
      $digests = $info['RepoDigests'] ?? [];
      $labels = $info['Config']['Labels'] ?? [];
      $src = $labels['org.opencontainers.image.source'] ?? null;
      if (is_string($src) && preg_match('#^https?://#i', $src)) {
        $result['source_url'] = rtrim($src, '/');
      }
    }
    // On a registry error the first digest is stored, as before the match logic.
    $result['local_digest'] = $digests[0] ?? null;

    // Get remote digest
    $remoteDigest = $this->getRemoteImageDigest($imageName);
    if ($remoteDigest === null) {
      $result['error'] = 'Failed to fetch remote digest';
      return $result;
    }
    $result['remote_digest'] = $remoteDigest;

    // An image can carry several RepoDigests: the registry re-indexed a tag
    // whose image did not change, or the same image was pulled under two tags.
    // Compare against the one the registry reports, not just the first.
    $localDigest = self::pickLocalDigest($digests, $remoteDigest);
    $result['local_digest'] = $localDigest;

    // Compare: local RepoDigest format is "name@sha256:abc...", remote is just "sha256:abc..."
    if ($localDigest && $remoteDigest) {
      $result['update_available'] = (self::digestHash($localDigest) !== $remoteDigest);
    }

    return $result;
  }

  /**
   * Docker's own list of every container, or null when the request failed,
   * so a failure is never read as "every container is gone".
   *
   * @return array|null
   */
  public function listContainersRaw()
  {
    $response = $this->request('GET', '/containers/json?all=1');
    return is_array($response) ? self::withoutProbes($response) : null;
  }

  /**
   * Inspect several containers in parallel.
   *
   * @param string[] $ids
   * @return array id => inspect payload, or null for one that failed
   */
  public function inspectMany(array $ids)
  {
    $requests = [];
    foreach ($ids as $id) {
      $requests[$id] = '/containers/' . rawurlencode($id) . '/json';
    }
    return $this->requestMulti($requests);
  }

  /**
   * Get raw container inspect data (full Docker API response)
   *
   * @param string $id Container ID or name
   * @return array|null Full inspect response or null if not found
   */
  public function inspectContainerRaw($id)
  {
    return $this->request('GET', "/containers/" . rawurlencode($id) . "/json") ?: null;
  }

  /**
   * The ids and names of the containers that carry every one of $labels,
   * straight from the list endpoint. listContainers() also builds the
   * autostart and facts maps, which a lookup by label does not need.
   *
   * @param array $labels label => value
   * @return array[] ['id' => string, 'name' => string, 'oneoff' => bool]
   */
  public function findContainersByLabels(array $labels)
  {
    $filter = [];
    foreach ($labels as $key => $value) {
      $filter[] = "{$key}={$value}";
    }
    $response = $this->request('GET', '/containers/json?all=1&filters=' . rawurlencode(json_encode(['label' => $filter])));

    $found = [];
    foreach (is_array($response) ? $response : [] as $c) {
      $found[] = [
        'id' => $c['Id'],
        'name' => ltrim($c['Names'][0] ?? '', '/'),
        // `docker compose run` leaves one of these behind. It is never a parent.
        'oneoff' => strcasecmp((string) ($c['Labels']['com.docker.compose.oneoff'] ?? ''), 'true') === 0,
      ];
    }
    return $found;
  }

  // The most stderr execRun() keeps. pg_dump can print a warning per table,
  // and only the first lines explain a failure.
  const EXEC_STDERR_CAP = 65536;

  /**
   * Run a command inside a running container, with no shell and no TTY.
   *
   * $cmd is an argv array, so no argument is ever parsed by a shell. $env
   * holds "NAME=value" strings. They travel in the request body, so a
   * password in them never appears on a command line or in a process list.
   *
   * Stdout goes to $onStdout chunk by chunk, so a dump of any size streams to
   * disk without being held in memory. Stderr is kept, up to
   * EXEC_STDERR_CAP bytes.
   *
   * @param string $id Container ID or name
   * @param string[] $cmd The command and its arguments
   * @param string[] $env Extra environment, as NAME=value
   * @param callable $onStdout Receives each stdout chunk
   * @param int $timeout Seconds before the request is cut off, 0 for none
   * @return array ['ok' => bool, 'exit_code' => int|null, 'stderr' => string, 'error' => string]
   */
  public function execRun($id, array $cmd, array $env, callable $onStdout, $timeout = 60)
  {
    $result = ['ok' => false, 'exit_code' => null, 'stderr' => '', 'error' => ''];

    $created = $this->request('POST', '/containers/' . rawurlencode($id) . '/exec', [
      'AttachStdin' => false,
      'AttachStdout' => true,
      'AttachStderr' => true,
      'Tty' => false,
      'Cmd' => array_values($cmd),
      'Env' => array_values($env),
    ]);
    if (!is_array($created) || empty($created['Id'])) {
      $result['error'] = $this->lastError !== '' ? $this->lastError : 'Could not create the exec';
      return $result;
    }
    $execId = $created['Id'];

    $stderr = '';
    $demuxer = new DockerStreamDemuxer($onStdout, function ($payload) use (&$stderr) {
      if (strlen($stderr) < self::EXEC_STDERR_CAP) {
        $stderr .= substr($payload, 0, self::EXEC_STDERR_CAP - strlen($stderr));
      }
    });

    if (!file_exists($this->socketPath)) {
      $result['error'] = "Docker socket not found: {$this->socketPath}";
      return $result;
    }

    $body = json_encode(['Detach' => false, 'Tty' => false]);
    $status = 0;
    $errorBody = '';
    $ch = curl_init();
    curl_setopt($ch, CURLOPT_UNIX_SOCKET_PATH, $this->socketPath);
    curl_setopt($ch, CURLOPT_URL, "http://localhost/{$this->apiVersion}/exec/" . rawurlencode($execId) . '/start');
    curl_setopt($ch, CURLOPT_CUSTOMREQUEST, 'POST');
    curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    curl_setopt($ch, CURLOPT_HTTPHEADER, ['Content-Type: application/json', 'Content-Length: ' . strlen($body)]);
    curl_setopt($ch, CURLOPT_TIMEOUT, (int) $timeout);
    // A failed start answers with a JSON error, not a frame stream. Read the
    // status before the first body chunk to tell the two apart.
    curl_setopt($ch, CURLOPT_WRITEFUNCTION, function ($ch, $chunk) use ($demuxer, &$status, &$errorBody) {
      if ($status === 0) {
        $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
      }
      if ($status < 200 || $status >= 300) {
        $errorBody .= $chunk;
        return strlen($chunk);
      }
      return $demuxer->feed($chunk);
    });
    curl_exec($ch);
    $curlError = curl_error($ch);
    if ($status === 0) {
      $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    }
    curl_close($ch);

    $result['stderr'] = $stderr;

    if ($curlError !== '') {
      $result['error'] = "Docker API error: {$curlError}";
      return $result;
    }
    if ($status < 200 || $status >= 300) {
      $decoded = json_decode($errorBody, true);
      $result['error'] = "Docker API HTTP {$status}"
        . (is_array($decoded) && isset($decoded['message']) ? ': ' . $decoded['message'] : '');
      return $result;
    }
    if ($demuxer->hasPartialFrame()) {
      $result['error'] = 'The output stream ended early';
      return $result;
    }

    // Docker can report Running with no ExitCode for a moment after the
    // stream ends. Wait a few seconds for the real code.
    $inspect = $this->request('GET', '/exec/' . rawurlencode($execId) . '/json');
    for ($i = 0; $i < 50 && is_array($inspect) && !empty($inspect['Running']); $i++) {
      usleep(100000);
      $inspect = $this->request('GET', '/exec/' . rawurlencode($execId) . '/json');
    }
    if (!is_array($inspect) || !array_key_exists('ExitCode', $inspect)) {
      $result['error'] = 'Could not read the exit code';
      return $result;
    }

    $result['exit_code'] = $inspect['ExitCode'] === null ? null : (int) $inspect['ExitCode'];
    $result['ok'] = $result['exit_code'] === 0;
    return $result;
  }

  /**
   * execRun() for a command with small output, returned as a string.
   *
   * @return array execRun()'s result plus 'stdout'
   */
  public function execCapture($id, array $cmd, array $env = [], $timeout = 30)
  {
    $stdout = '';
    $result = $this->execRun($id, $cmd, $env, function ($payload) use (&$stdout) {
      if (strlen($stdout) < 4 * 1024 * 1024) {
        $stdout .= $payload;
      }
    }, $timeout);
    $result['stdout'] = $stdout;
    return $result;
  }

  /**
   * Rename a container
   *
   * @param string $id Container ID or name
   * @param string $newName New name for the container
   * @return bool Success
   */
  public function renameContainer($id, $newName)
  {
    $response = $this->request('POST', "/containers/" . rawurlencode($id) . "/rename?name=" . urlencode($newName), null, self::RENAME_TIMEOUT);
    return $response !== false;
  }

  /**
   * Create a container from config
   *
   * @param string $name Container name
   * @param array $config Container create body (Config + HostConfig + NetworkingConfig)
   * @param string|null $apiVersion API version for this call only, e.g. 'v1.44'; null uses the client's own
   * @return string|false New container ID or false on failure
   */
  public function createContainer($name, $config, $apiVersion = null)
  {
    $response = $this->request('POST', "/containers/create?name=" . urlencode($name), $config, 30, $apiVersion);
    if ($response && isset($response['Id'])) {
      return $response['Id'];
    }
    return false;
  }

  /**
   * Remove ExposedPorts from a create body whose HostConfig.NetworkMode is
   * `container:<id|name>`. Docker refuses that combination.
   */
  public static function dropExposedPortsForSharedNetwork(array $createBody): array
  {
    $mode = (string) ($createBody['HostConfig']['NetworkMode'] ?? '');
    if (strncmp($mode, 'container:', 10) === 0) {
      unset($createBody['ExposedPorts']);
    }
    return $createBody;
  }

  /**
   * Make the empty maps of a create body encode as `{}`. PHP's json_decode
   * turns an empty JSON object into `[]`, and Docker refuses an array where
   * it wants a map ("cannot unmarshal array into ...").
   */
  public static function emptyMapsToObjects(array $createBody): array
  {
    $isEmpty = static fn($v) => is_array($v) && $v === [];

    if (isset($createBody['Labels']) && $isEmpty($createBody['Labels'])) {
      $createBody['Labels'] = (object) [];
    }
    // ExposedPorts and Volumes are maps whose values are empty objects too.
    foreach (['ExposedPorts', 'Volumes'] as $field) {
      if (!isset($createBody[$field]) || !is_array($createBody[$field])) {
        continue;
      }
      foreach ($createBody[$field] as $key => $val) {
        if ($isEmpty($val)) {
          $createBody[$field][$key] = (object) [];
        }
      }
      if ($createBody[$field] === []) {
        $createBody[$field] = (object) [];
      }
    }

    $hc = $createBody['HostConfig'] ?? null;
    if (is_array($hc)) {
      foreach (['Sysctls', 'StorageOpt', 'Tmpfs', 'Annotations'] as $field) {
        if (isset($hc[$field]) && $isEmpty($hc[$field])) {
          $hc[$field] = (object) [];
        }
      }
      if (isset($hc['LogConfig']['Config']) && $isEmpty($hc['LogConfig']['Config'])) {
        $hc['LogConfig']['Config'] = (object) [];
      }
      // A `--gpus` container has DeviceRequests[].Options, a map that is `{}`.
      if (isset($hc['DeviceRequests']) && is_array($hc['DeviceRequests'])) {
        foreach ($hc['DeviceRequests'] as $i => $req) {
          if (is_array($req) && isset($req['Options']) && $isEmpty($req['Options'])) {
            $hc['DeviceRequests'][$i]['Options'] = (object) [];
          }
        }
      }
      // PortBindings is a map. Each value is a list, so an empty one stays [].
      if (isset($hc['PortBindings']) && is_array($hc['PortBindings'])) {
        $hc['PortBindings'] = (object) $hc['PortBindings'];
      }
      if (isset($hc['Mounts']) && is_array($hc['Mounts'])) {
        foreach ($hc['Mounts'] as $i => $mount) {
          if (isset($mount['VolumeOptions']['Labels']) && $isEmpty($mount['VolumeOptions']['Labels'])) {
            $hc['Mounts'][$i]['VolumeOptions']['Labels'] = (object) [];
          }
          if (isset($mount['VolumeOptions']['DriverConfig']['Options']) && $isEmpty($mount['VolumeOptions']['DriverConfig']['Options'])) {
            $hc['Mounts'][$i]['VolumeOptions']['DriverConfig']['Options'] = (object) [];
          }
        }
      }
      $createBody['HostConfig'] = $hc;
    }

    return $createBody;
  }

  /**
   * Work out which networks a recreated container joins.
   *
   * Returns the primary network (the one in HostConfig.NetworkMode, else the
   * first) and, per network, the endpoint settings to send: only the fields a
   * user sets (IPAMConfig, Aliases, Links, DriverOpts), and only when they
   * hold something. Inspect gives `IPAMConfig: {}` for a network added with
   * `docker network connect`, which PHP would send back as `[]`.
   *
   * With $keepMacs, every endpoint also carries the MAC address the container
   * has on that network, set by the user or generated by Docker. Inspect
   * cannot tell the two apart, and a DHCP reservation on the router is keyed
   * on the MAC, so all are kept. Docker honors EndpointSettings.MacAddress on
   * create only from API 1.44 (the plugin talks 1.41, where it is ignored),
   * and never on `network connect`; see endpointMacsSupported().
   *
   * With $derivedMacs (a daemon before Docker 28, see generatedMacsAreDerived),
   * a generated MAC that is built from the endpoint's IPv4 (02:42 plus its
   * four bytes) is NOT kept unless the endpoint keeps a fixed IP. The new
   * container gets a new IP, and another container can then get the old one,
   * and with it the same derived MAC. A user-set MAC can have that shape too
   * (`--mac-address 02:42:ac:11:00:03` on a container that gets .3). On the
   * primary network it is kept anyway: a daemon before Docker 28 still reports
   * it in Config.MacAddress, and the Config.MacAddress rule below hands it to
   * the primary endpoint. Known gap: on a secondary network nothing tells a
   * user-set MAC from a generated one, so a user-set MAC of that shape without
   * a fixed IPv4 is dropped there. Only a fixed IPv4 keeps it: an endpoint
   * with `--ip6` alone still gets a new IPv4, so its MAC is dropped too, and a
   * user-set MAC of that shape on such an endpoint is lost on Docker before 28.
   *
   * @return array{primary: ?string, endpoints: array<string, object>}
   */
  public static function planNetworks(array $inspect, bool $keepMacs = false, bool $derivedMacs = false): array
  {
    $networks = $inspect['NetworkSettings']['Networks'] ?? [];
    $plan = ['primary' => null, 'endpoints' => []];
    if (!is_array($networks) || $networks === []) {
      return $plan;
    }

    foreach ($networks as $netName => $net) {
      $endpoint = [];
      foreach (['IPAMConfig', 'Aliases', 'Links', 'DriverOpts'] as $field) {
        if (!empty($net[$field])) {
          $endpoint[$field] = $net[$field];
        }
      }
      if ($keepMacs && !empty($net['MacAddress'])) {
        // Only a fixed IPv4 keeps the IPv4-derived MAC valid: with --ip6 alone the
        // IPv4 still changes on recreate, and the old MAC would follow the old IPv4.
        $fixedIp = !empty($net['IPAMConfig']['IPv4Address']);
        $derived = $derivedMacs && strtolower((string) $net['MacAddress']) === self::ipDerivedMac((string) ($net['IPAddress'] ?? ''));
        if (!$derived || $fixedIp) {
          $endpoint['MacAddress'] = $net['MacAddress'];
        }
      }
      $plan['endpoints'][$netName] = (object) $endpoint;
    }

    $mode = (string) ($inspect['HostConfig']['NetworkMode'] ?? '');
    if ($mode === 'default') {
      $mode = 'bridge';
    }
    $plan['primary'] = array_key_exists($mode, $networks) ? $mode : (string) array_key_first($networks);

    // A stopped container that ran has its user-set MAC in Config.MacAddress
    // only: its endpoints report an empty one. Hand it to the primary endpoint,
    // or the recreate gets a random MAC.
    $configMac = (string) ($inspect['Config']['MacAddress'] ?? '');
    if (
      $keepMacs && $configMac !== '' && !in_array($plan['primary'], ['host', 'none'], true)
      && empty($plan['endpoints'][$plan['primary']]->MacAddress)
    ) {
      $plan['endpoints'][$plan['primary']]->MacAddress = $configMac;
    }
    return $plan;
  }

  /** The MAC that Docker before 28 generates for an IPv4 address ('' when it is not one). */
  public static function ipDerivedMac(string $ip): string
  {
    if (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) === false) {
      return '';
    }
    return vsprintf('02:42:%02x:%02x:%02x:%02x', array_map('intval', explode('.', $ip)));
  }

  /**
   * Whether a daemon at $apiVersion builds a generated MAC from the IPv4
   * address: every Docker before 28 (API 1.48), and one that cannot be read.
   */
  public static function generatedMacsAreDerived(?string $apiVersion): bool
  {
    return $apiVersion === null || $apiVersion === '' || version_compare(ltrim($apiVersion, 'v'), '1.48', '<');
  }

  /** The Config of an image's inspect, or null when the inspect failed. */
  private function getImageConfig(string $ref): ?array
  {
    $info = $this->getImageInfo($ref);
    return is_array($info) && isset($info['Config']) && is_array($info['Config']) ? $info['Config'] : null;
  }

  /** First API version that honors EndpointSettings.MacAddress on create (`network connect` ignores it at any version). */
  const ENDPOINT_MAC_API_VERSION = '1.44';

  /**
   * Client-side limits for the calls a recreate depends on (issue #57). The
   * default of 5 seconds cut off a start that Docker was still doing: a large
   * app, a slow disk or a busy daemon needs longer, and a start that times
   * out leaves the container half started. A start waits for the process to be
   * launched and for its networks, so it gets the longest limit. A rename or a
   * forced remove is quicker, but a remove may have to kill the process and
   * delete a big layer.
   */
  const START_TIMEOUT = 60;
  const RENAME_TIMEOUT = 30;
  const REMOVE_TIMEOUT = 30;

  /** Tries, and seconds between them, for the rollback of a failed recreate. */
  const ROLLBACK_ATTEMPTS = 3;
  const ROLLBACK_DELAY = 1;

  /**
   * Seconds for the whole rollback. After it passes, no step starts another
   * try. The first try of each step always runs. The rollback runs inside the
   * pull.php request, and every remove or rename may wait 30 seconds.
   */
  const ROLLBACK_DEADLINE = 60;

  /** @var float Seconds the rollback of a failed recreate may keep retrying */
  private $rollbackDeadline = self::ROLLBACK_DEADLINE;

  /** Change the rollback deadline (tests use a short one). */
  public function setRollbackDeadline($seconds)
  {
    $this->rollbackDeadline = (float) $seconds;
  }

  /**
   * Whether a daemon reporting $apiVersion (the bare number from GET /version,
   * e.g. "1.52") keeps an endpoint's MacAddress on create. `network connect` ignores it at any version.
   */
  public static function endpointMacsSupported(?string $apiVersion): bool
  {
    return $apiVersion !== null && $apiVersion !== ''
      && version_compare(ltrim($apiVersion, 'v'), self::ENDPOINT_MAC_API_VERSION, '>=');
  }

  /**
   * The API version the daemon speaks (GET /version ApiVersion), or null when
   * it cannot be read.
   */
  public function getDaemonApiVersion(): ?string
  {
    $version = $this->request('GET', '/version');
    $v = is_array($version) ? ($version['ApiVersion'] ?? null) : null;
    return is_string($v) && $v !== '' ? $v : null;
  }

  /**
   * Attach a container to a network with the given endpoint settings.
   * Docker ignores an endpoint MacAddress here, at every API version.
   */
  public function connectNetwork($containerId, $network, $endpoint)
  {
    $response = $this->request(
      'POST',
      '/networks/' . rawurlencode((string) $network) . '/connect',
      ['Container' => $containerId, 'EndpointConfig' => $endpoint],
      30
    );
    return $response !== false;
  }

  /**
   * Reduce a container's inspect Config to what the user set.
   *
   * Inspect Config merges the image's own defaults with the user's
   * overrides. Copying all of it onto the new image pins the old image's Env,
   * Cmd, Entrypoint, WorkingDir, Healthcheck, Labels and so on. This keeps
   * only what differs from the old image's Config, so the new image's
   * defaults apply to the rest.
   *
   * Known gap: a user who set a variable to the same value as the old image's
   * default looks the same as the default and is dropped. If the new image
   * changes that default, the container silently takes the new value. The
   * same holds for a Cmd or Label set equal to the old image's.
   *
   * With $imageConfig null (the old image could not be inspected) the whole
   * Config is kept, apart from the Hostname rule.
   *
   * @param array $config inspect Config of the old container
   * @param array|null $imageConfig inspect Config of the old image
   * @param string $oldId id of the old container
   * @param string $networkMode HostConfig.NetworkMode of the old container
   * @param string $utsMode HostConfig.UTSMode of the old container
   */
  public static function userSettingsConfig(array $config, ?array $imageConfig, string $oldId, string $networkMode = '', string $utsMode = ''): array
  {
    // A generated hostname (the first 12 characters of the id) follows the new
    // container. A user-set one stays. Docker refuses a hostname together with
    // a shared network namespace, and inspect shows the host's name for the
    // host network, so those two never carry one. It refuses one with
    // `--uts=host` too ("conflicting options: hostname and the UTS mode").
    $hostname = (string) ($config['Hostname'] ?? '');
    if (
      $hostname === substr($oldId, 0, 12)
      || strncmp($networkMode, 'container:', 10) === 0
      || $networkMode === 'host'
      || $utsMode === 'host'
    ) {
      unset($config['Hostname']);
    }

    if ($imageConfig === null) {
      return $config;
    }

    if (isset($config['Env']) && is_array($config['Env'])) {
      $config['Env'] = array_values(array_diff($config['Env'], (array) ($imageConfig['Env'] ?? [])));
    }

    if (isset($config['Labels']) && is_array($config['Labels'])) {
      $imageLabels = (array) ($imageConfig['Labels'] ?? []);
      foreach ($config['Labels'] as $key => $value) {
        if (array_key_exists($key, $imageLabels) && $imageLabels[$key] === $value) {
          unset($config['Labels'][$key]);
        }
      }
    }
    foreach (['ExposedPorts', 'Volumes'] as $field) {
      if (isset($config[$field]) && is_array($config[$field])) {
        $config[$field] = array_diff_key($config[$field], (array) ($imageConfig[$field] ?? []));
      }
    }

    // Single values: copy only when they differ from the image's.
    // Strict comparison: null, '' and [] all mean "unset" (Docker reports an
    // unset Entrypoint as null on one side and [] on the other), anything else
    // must match as JSON. A loose == would call "1e1" and "10" equal.
    $unset = static fn ($v) => $v === null || $v === '' || $v === [];
    $same = static function ($a, $b) use ($unset): bool {
      if ($unset($a) || $unset($b)) {
        return $unset($a) && $unset($b);
      }
      return json_encode($a) === json_encode($b);
    };
    // Docker does not refill Cmd from the image when an Entrypoint is set. So a
    // kept Entrypoint keeps the Cmd with it, even a Cmd equal to the image's.
    $keepEntrypoint = array_key_exists('Entrypoint', $config) && !$same($config['Entrypoint'], $imageConfig['Entrypoint'] ?? null);
    // A healthcheck is merged field by field: `--health-interval` alone gives
    // {Interval}, and Docker fills Test and the rest from the image. Keep only
    // the fields that differ from the image's. 0 means unset for the durations.
    if (isset($config['Healthcheck']) && is_array($config['Healthcheck'])) {
      $imageHealth = (array) ($imageConfig['Healthcheck'] ?? []);
      foreach ($config['Healthcheck'] as $key => $value) {
        $theirs = $imageHealth[$key] ?? null;
        if ($same($value === 0 ? null : $value, $theirs === 0 ? null : $theirs)) {
          unset($config['Healthcheck'][$key]);
        }
      }
      if ($config['Healthcheck'] === []) {
        unset($config['Healthcheck']);
      }
    }
    foreach (['Cmd', 'Entrypoint', 'WorkingDir', 'User', 'StopSignal', 'Shell', 'OnBuild'] as $field) {
      if ($field === 'Cmd' && $keepEntrypoint) {
        continue;
      }
      if (array_key_exists($field, $config) && $same($config[$field], $imageConfig[$field] ?? null)) {
        unset($config[$field]);
      }
    }

    return $config;
  }

  /** Label on a probe container (see buildProbeBody). */
  const PROBE_LABEL = 'net.dfm.probe';

  /** Seconds the one best-effort probe removal may take. A removal that is still running past it finishes in the daemon on its own. */
  const PROBE_REMOVE_TIMEOUT = 10;

  /** Seconds the sweep gives each removal: one attempt, so a stuck probe never holds up an update for long. */
  const PROBE_SWEEP_REMOVE_TIMEOUT = 2;

  /** Seconds to wait before the by-name lookup is tried once more. */
  protected float $probeLookupRetryDelay = 1.0;

  /** A probe younger than this many seconds may belong to a recreate in flight, so the sweep leaves it. */
  const PROBE_SWEEP_MIN_AGE = 600;

  /** Label on a volume mount this code pinned: the container's own anonymous volume, kept by path. */
  const OWNED_LABEL = 'net.dfm.owned';

  private static function isHexName($name): bool
  {
    return preg_match('/^[0-9a-f]{64}$/', (string) $name) === 1;
  }

  /** A HostConfig.Mounts entry that names a 64-hex volume: a pin of this code, an older pin, or a user's `--mount src=<hex>`. */
  private static function isHexVolumeMount(array $mount): bool
  {
    return ($mount['Type'] ?? '') === 'volume' && self::isHexName($mount['Source'] ?? '');
  }

  /** A hex pin that carries OWNED_LABEL. */
  private static function isOwnedPin(array $mount): bool
  {
    return self::isHexVolumeMount($mount) && (($mount['VolumeOptions']['Labels'][self::OWNED_LABEL] ?? null) === '1');
  }

  /** A hex pin as an older version wrote it (no label, no options): shape only, so a user's own mount looks the same. */
  private static function isLegacyPin(array $mount): bool
  {
    return self::isHexVolumeMount($mount) && !array_diff(array_keys($mount), ['Type', 'Source', 'Target', 'ReadOnly']);
  }

  /**
   * The body of the probe: a container that is created and never started, only
   * to ask the daemon which paths the NEW image gives this container a fresh
   * volume of its own. It carries what decides that and nothing else: the
   * image, the user's Config.Volumes, Binds, VolumesFrom and HostConfig.Mounts
   * without the hex pins (the pins are what the probe is asked about). No
   * network, ports or env, so it never joins a stack. PROBE_LABEL marks it, so
   * a probe left behind can be found and kept out of the lists. A placeholder
   * Cmd keeps the create from failing with "no command specified" for an image
   * that sets neither a command nor an entrypoint (the user supplied one). The
   * probe is never started, so the command never runs.
   */
  public static function buildProbeBody(array $inspect, ?array $oldImageConfig, string $image): array
  {
    $hostConfig = $inspect['HostConfig'] ?? [];
    $config = self::userSettingsConfig($inspect['Config'] ?? [], $oldImageConfig, (string) ($inspect['Id'] ?? ''));
    $body = ['Image' => $image, 'Cmd' => ['true'], 'Labels' => [self::PROBE_LABEL => '1'], 'HostConfig' => ['NetworkMode' => 'none']];
    if (!empty($config['Volumes'])) {
      $body['Volumes'] = $config['Volumes'];
    }
    foreach (['Binds', 'VolumesFrom'] as $key) {
      if (!empty($hostConfig[$key])) {
        $body['HostConfig'][$key] = $hostConfig[$key];
      }
    }
    $mounts = array_values(array_filter((array) ($hostConfig['Mounts'] ?? []), fn($m) => !self::isHexVolumeMount((array) $m)));
    if ($mounts) {
      $body['HostConfig']['Mounts'] = $mounts;
    }
    return self::emptyMapsToObjects($body);
  }

  /**
   * The paths where the probe got a fresh anonymous volume of its own. The
   * probe is never started, and the daemon makes a volume for each of its
   * VOLUME / Config.Volumes / no-source mounts, then lists them in the probe's
   * Mounts. A volume there is the container's OWN when it is not one a
   * VolumesFrom source supplies (its name is in $sourceNames) and not a named
   * volume the plugin passed itself (its name is in $explicitNames). Nothing
   * here depends on removing the probe.
   *
   * $sourceNames is null when a VolumesFrom source could not be inspected. Then
   * no mount of the probe can be told from a source's, so this throws: an
   * empty answer would make reuseAnonymousVolumes drop the container's
   * existing pins and bring it back with empty volumes. The recreate fails
   * before anything is stopped.
   *
   * @param array[] $probeMounts Mounts of the probe's inspect
   * @param string[]|null $sourceNames volume names in the VolumesFrom sources' Mounts, null when unknown
   * @param string[] $explicitNames named volumes the probe body names (see explicitVolumeNames)
   * @return string[]
   */
  public static function probeOwnPaths(array $probeMounts, ?array $sourceNames, array $explicitNames = []): array
  {
    if ($sourceNames === null) {
      throw new \RuntimeException('A volumes-from source could not be inspected, so the probe cannot tell its own volumes from the source\'s');
    }
    $paths = [];
    foreach ($probeMounts as $mount) {
      $name = (string) ($mount['Name'] ?? '');
      if (($mount['Type'] ?? '') === 'volume' && !in_array($name, $sourceNames, true) && !in_array($name, $explicitNames, true)) {
        $paths[] = (string) $mount['Destination'];
      }
    }
    return $paths;
  }

  /** The named volumes a probe body asks for itself: `name:/path` binds and `Mounts` volumes with a source. They are not the container's anonymous volumes. */
  public static function explicitVolumeNames(array $probeBody): array
  {
    $names = [];
    foreach ((array) ($probeBody['HostConfig']['Binds'] ?? []) as $bind) {
      $source = explode(':', (string) $bind, 2)[0];
      if ($source !== '' && $source[0] !== '/') {
        $names[] = $source;
      }
    }
    foreach ((array) ($probeBody['HostConfig']['Mounts'] ?? []) as $mount) {
      if (($mount['Type'] ?? '') === 'volume' && !empty($mount['Source'])) {
        $names[] = (string) $mount['Source'];
      }
    }
    return $names;
  }

  /**
   * Whether the probe can tell anything. Own paths come from a volume the
   * daemon makes for the probe, and that needs one of: a VOLUME of the new
   * image (or an unknown image config), a user Config.Volumes entry, a bind
   * with no host side, a mount with no source, or VolumesFrom. Without all of
   * those the probe has no volume at all, so the answer is no paths and the
   * create, inspect and remove can be skipped.
   *
   * @param array $probeBody see buildProbeBody
   * @param array|null $newImageConfig inspect Config of the new image, null when unknown
   */
  public static function probeNeeded(array $probeBody, ?array $newImageConfig): bool
  {
    if ($newImageConfig === null || !empty($newImageConfig['Volumes']) || !empty($probeBody['Volumes'])) {
      return true;
    }
    $host = (array) ($probeBody['HostConfig'] ?? []);
    if (!empty($host['VolumesFrom'])) {
      return true;
    }
    foreach ((array) ($host['Binds'] ?? []) as $bind) {
      if (strpos((string) $bind, ':') === false) {
        return true;
      }
    }
    foreach ((array) ($host['Mounts'] ?? []) as $mount) {
      if (($mount['Type'] ?? '') === 'volume' && empty($mount['Source'])) {
        return true;
      }
    }
    return false;
  }

  /**
   * Whether a Docker list entry is a volume probe: it carries PROBE_LABEL=1 and
   * its state is anything but running, paused or restarting (a probe that was
   * started and exited stays a probe). The dev1 to dev3 releases made probes
   * without a label: a name ending in `-dfm-probe-<10 digits>` in state
   * `created` is one too.
   */
  public static function isProbeContainer(array $c): bool
  {
    $state = (string) ($c['State'] ?? '');
    $labels = (array) ($c['Labels'] ?? []);
    if (($labels[self::PROBE_LABEL] ?? null) === '1') {
      return !in_array($state, ['running', 'paused', 'restarting'], true);
    }
    $name = ltrim((string) (((array) ($c['Names'] ?? []))[0] ?? ''), '/');
    return $state === 'created' && preg_match('/-dfm-probe-\d{10}$/', $name) === 1;
  }

  /** A container list without the probes: they are no container of the user's. */
  public static function withoutProbes(array $list): array
  {
    return array_values(array_filter($list, fn($c) => !self::isProbeContainer((array) $c)));
  }

  /**
   * HostConfig.Mounts for a recreate that keeps the old anonymous volumes.
   *
   * A recreate would otherwise give the container a new empty volume for each
   * one and orphan the old data. Whether the new container gets a volume of
   * its own at a path is not guessed: the probe (buildProbeBody) was created
   * from the new image and $ownPaths holds the paths where it got one.
   *
   * An old 64-hex volume of the container is kept only at such a path, as
   * `{Type: volume, Source: <hex>, Target, ReadOnly?, VolumeOptions: {Labels:
   * {OWNED_LABEL: "1"}}}`. A path a source container supplies, or that the new
   * image no longer declares, has no own volume in the probe, so nothing is
   * pinned there. A marked pin at a path the probe no longer shows is dropped.
   * Binds, named volumes, bind mounts and other mounts pass as the user set
   * them. A mount with an empty Source (`--mount type=volume,dst=/x`) gets the
   * old volume back, unmarked.
   *
   * An unmarked hex pin (an older version's, or a user's `--mount src=<hex>`)
   * follows the old rule once: dropped at a path the old image declared and the
   * new one does not, kept otherwise, and marked only where the probe shows an
   * own volume, so a user's mount at a path no image declares stays.
   *
   * @param string[] $ownPaths see probeOwnPaths
   * @param array|null $oldImageConfig inspect Config of the old image (unmarked pins only)
   * @param array|null $newImageConfig inspect Config of the new image (unmarked pins only)
   */
  public static function reuseAnonymousVolumes(array $inspect, array $ownPaths, ?array $oldImageConfig = null, ?array $newImageConfig = null): array
  {
    $removedByImage = [];
    if ($oldImageConfig !== null && $newImageConfig !== null) {
      $removedByImage = array_diff_key((array) ($oldImageConfig['Volumes'] ?? []), (array) ($newImageConfig['Volumes'] ?? []));
    }
    $own = array_flip($ownPaths);
    $marker = ['Labels' => [self::OWNED_LABEL => '1']];

    $mounts = [];
    foreach ((array) ($inspect['HostConfig']['Mounts'] ?? []) as $mount) {
      $target = (string) ($mount['Target'] ?? '');
      if (self::isOwnedPin($mount)) {
        if (isset($own[$target])) {
          $mounts[] = $mount;
        }
        continue;
      }
      if (self::isLegacyPin($mount)) {
        if (array_key_exists($target, $removedByImage)) {
          continue;
        }
        if (isset($own[$target])) {
          $mount['VolumeOptions'] = $marker;
        }
      }
      $mounts[] = $mount;
    }

    $named = [];
    $targets = [];
    foreach ((array) ($inspect['HostConfig']['Binds'] ?? []) as $bind) {
      $parts = explode(':', (string) $bind);
      $named[$parts[0]] = true;
      if (isset($parts[1])) {
        $targets[$parts[1]] = true;
      }
    }
    foreach ($mounts as $mount) {
      if (!empty($mount['Source'])) {
        $named[$mount['Source']] = true;
      }
      if (!empty($mount['Target'])) {
        $targets[$mount['Target']] = true;
      }
    }

    foreach ((array) ($inspect['Mounts'] ?? []) as $mount) {
      $name = (string) ($mount['Name'] ?? '');
      $target = (string) ($mount['Destination'] ?? '');
      if (($mount['Type'] ?? '') !== 'volume' || $target === '' || !self::isHexName($name) || isset($named[$name])) {
        continue;
      }
      foreach ($mounts as $i => $declared) {
        if (($declared['Type'] ?? '') === 'volume' && ($declared['Target'] ?? '') === $target && empty($declared['Source'])) {
          $mounts[$i]['Source'] = $name;
          continue 2;
        }
      }
      if (isset($own[$target]) && !isset($targets[$target])) {
        $entry = ['Type' => 'volume', 'Source' => $name, 'Target' => $target];
        if (($mount['RW'] ?? true) === false) {
          $entry['ReadOnly'] = true;
        }
        $entry['VolumeOptions'] = $marker;
        $mounts[] = $entry;
      }
    }

    return $mounts;
  }

  /**
   * The create body of a recreate, from the old container's inspect data.
   *
   * Pure: no Docker calls, so the tests can feed it fixtures. NetworkingConfig
   * is not part of it (see planNetworks).
   *
   * @param array|null $oldImageConfig inspect Config of the old image, null when unknown
   * @param array|null $newImageConfig inspect Config of the image the new container uses, null when unknown
   * @param string $image the resolved image tag the new container uses
   * @param string[] $ownPaths where the probe got a fresh volume (see
   *   probeOwnPaths). Required: a default of [] would drop every anonymous
   *   volume for a caller that forgot it.
   * @param bool $endpointMacs true when the endpoints carry the MACs (the
   *   daemon is at API 1.44 or later): the deprecated Config.MacAddress is
   *   dropped then, because the primary endpoint has it
   */
  public static function buildRecreateBody(array $inspect, ?array $oldImageConfig, ?array $newImageConfig, string $image, array $ownPaths, bool $endpointMacs = false): array
  {
    $config = self::userSettingsConfig(
      $inspect['Config'] ?? [],
      $oldImageConfig,
      (string) ($inspect['Id'] ?? ''),
      (string) ($inspect['HostConfig']['NetworkMode'] ?? ''),
      (string) ($inspect['HostConfig']['UTSMode'] ?? '')
    );
    $config['Image'] = $image;
    if ($endpointMacs) {
      // The primary endpoint carries it: planNetworks copies it there when
      // the endpoint's own MAC is empty (a stopped container).
      unset($config['MacAddress']);
    }

    $createBody = $config;
    $createBody['HostConfig'] = $inspect['HostConfig'] ?? [];

    // Remove read-only HostConfig fields
    unset($createBody['HostConfig']['ContainerIDFile']);

    // Keep anonymous volumes (and their data) across the recreate.
    $mounts = self::reuseAnonymousVolumes($inspect, $ownPaths, $oldImageConfig, $newImageConfig);
    // Empty means every mount was dropped: the copy of the inspect's own
    // Mounts must go too, or the dropped volume comes back.
    if ($mounts !== []) {
      $createBody['HostConfig']['Mounts'] = $mounts;
    } else {
      unset($createBody['HostConfig']['Mounts']);
    }

    $createBody = self::emptyMapsToObjects($createBody);

    // A container that joins another's network namespace cannot declare ports.
    // Docker answers 400 "conflicting options: port exposing and the container
    // type network mode", yet inspect lists the image's EXPOSE ports in
    // Config.ExposedPorts. Drop them (issue #43).
    return self::dropExposedPortsForSharedNetwork($createBody);
  }

  /**
   * Ask the daemon where the new container would get a fresh volume of its
   * own: create the probe (never start it), inspect it, and read its Mounts
   * against the volumes the VolumesFrom sources show (probeOwnPaths). The
   * answer does not depend on removing the probe. The probe is then removed
   * as best-effort cleanup (removeProbeBestEffort). Nothing has been stopped
   * yet, so a failed create or inspect fails the recreate cleanly.
   *
   * @return array ['paths' => string[]|null, 'error' => string|null]
   */
  public function probeOwnVolumePaths(array $probeBody, string $probeName): array
  {
    $probeId = $this->createContainer($probeName, $probeBody);
    if (!$probeId) {
      // Only a transport error leaves the outcome unknown: the daemon may
      // still have finished the create. A 4xx means it refused.
      $createError = $this->lastError;
      if ($this->lastErrorCode === 0) {
        $this->removeProbesNamed($probeName);
      }
      return ['paths' => null, 'error' => "Could not create the volume probe container {$probeName}: " . $createError];
    }
    $paths = null;
    $error = null;
    try {
      $info = $this->inspectContainerRaw($probeId);
      if ($info) {
        $paths = self::probeOwnPaths(
          (array) ($info['Mounts'] ?? []),
          $this->sourceVolumeNames((array) ($probeBody['HostConfig']['VolumesFrom'] ?? [])),
          self::explicitVolumeNames($probeBody)
        );
      } else {
        $error = "Could not inspect the volume probe container {$probeName}: " . $this->lastError;
      }
    } catch (\Throwable $e) {
      $error = "Volume probe {$probeName} failed: " . $e->getMessage();
    } finally {
      $this->removeProbeBestEffort($probeId, $probeName);
    }
    return $error !== null ? ['paths' => null, 'error' => $error] : ['paths' => $paths, 'error' => null];
  }

  /**
   * The volume names in the Mounts of the VolumesFrom sources ("name" or
   * "name:ro"). Throws, naming the source, when one cannot be inspected: the
   * probe's volumes could not then be told from a source's (see probeOwnPaths).
   *
   * @param string[] $volumesFrom
   * @return string[]
   */
  private function sourceVolumeNames(array $volumesFrom): array
  {
    $names = [];
    foreach ($volumesFrom as $entry) {
      $source = explode(':', (string) $entry, 2)[0];
      $info = $this->inspectContainerRaw($source);
      if (!$info) {
        throw new \RuntimeException("Could not inspect the volumes-from source {$source}: " . $this->lastError);
      }
      foreach ((array) ($info['Mounts'] ?? []) as $mount) {
        if (($mount['Type'] ?? '') === 'volume' && !empty($mount['Name'])) {
          $names[] = (string) $mount['Name'];
        }
      }
    }
    return $names;
  }

  /** A fresh id for one recreate run: digits only, so it can end a container name. */
  public static function newProbeRunId(): string
  {
    return sprintf('%012d', random_int(0, 999999999999));
  }

  /**
   * Remove a probe with its own volumes (v=1 leaves a source container's
   * volumes alone): one request, no wait, no retry. The answer to the recreate
   * does not depend on it, so a failure (a timeout while the daemon is still
   * deleting, a 409) is only logged with its real text. A 404 means it is gone.
   * A probe that stays is swept by a later recreate.
   */
  private function removeProbeBestEffort(string $id, string $name, int $timeout = self::PROBE_REMOVE_TIMEOUT): void
  {
    if ($this->removeContainer($id, true, true, $timeout) || $this->lastErrorCode === 404) {
      return;
    }
    error_log("Could not remove the volume probe container {$name}, a later recreate sweeps it: " . $this->lastError);
  }

  /**
   * Docker's raw list of the containers, in any state, whose name
   * has a probe's infix, or null (logged) when the lookup failed. The daemon's
   * name filter is only a pre-filter: see listProbeCandidates.
   */
  public function listProbeNamed(): ?array
  {
    $filters = rawurlencode(json_encode(['name' => ['-dfm-probe-']]));
    $response = $this->request('GET', '/containers/json?all=1&filters=' . $filters);
    if ($response === false || $this->lastError !== '') {
      error_log('Could not look up volume probe containers: ' . $this->lastError);
      return null;
    }
    return (array) $response;
  }

  /** The raw list entries that isProbeContainer accepts, or null when the lookup failed. */
  public function listProbeCandidates(): ?array
  {
    $list = $this->listProbeNamed();
    return $list === null ? null : array_values(array_filter($list, fn($c) => self::isProbeContainer((array) $c)));
  }

  /**
   * Remove the probe with this exact name, if one exists: a create that failed
   * with a transport error may still have finished in the daemon, a moment
   * later, so the lookup is tried twice. One removal attempt each. Best
   * effort: a later recreate sweeps what is left.
   */
  private function removeProbesNamed(string $probeName): void
  {
    for ($try = 0; $try < 2; $try++) {
      if ($try > 0) {
        usleep((int) ($this->probeLookupRetryDelay * 1000000));
      }
      $mine = array_filter($this->listProbeCandidates() ?? [], fn($c) => ltrim((string) ($c['Names'][0] ?? ''), '/') === $probeName);
      foreach ($mine as $found) {
        $this->removeProbeBestEffort((string) $found['Id'], $probeName);
      }
      if ($mine) {
        return;
      }
    }
  }

  /**
   * Remove the probes an earlier recreate left behind (a create that finished
   * after the client gave up, a process that died): the probes isProbeContainer
   * accepts that are older than PROBE_SWEEP_MIN_AGE, except one in state
   * `removing`, which the daemon is already deleting. A younger one may belong
   * to a recreate running right now. One attempt per probe per call, each with
   * a PROBE_SWEEP_REMOVE_TIMEOUT limit. It never throws, so a failure never
   * fails the update, and the next update tries again.
   */
  public function sweepProbes(?int $now = null): void
  {
    $now ??= time();
    foreach ($this->listProbeCandidates() ?? [] as $found) {
      $created = (int) ($found['Created'] ?? 0);
      if (($found['State'] ?? '') === 'removing' || $created <= 0 || $now - $created < self::PROBE_SWEEP_MIN_AGE) {
        continue;
      }
      $this->removeProbeBestEffort((string) ($found['Id'] ?? ''), ltrim((string) ($found['Names'][0] ?? ''), '/'), self::PROBE_SWEEP_REMOVE_TIMEOUT);
    }
  }

  /**
   * Point NetworkMode, IpcMode and PidMode that join another container
   * (`container:<ref>`) at that container's current name.
   *
   * A recreate gives the parent a new id, so a mode that holds the old id
   * makes the child's start fail with "No such container" (issue #49). Unraid's
   * own templates store the name, which survives later parent recreates.
   *
   * When <ref> no longer exists (and the template does not name it), a Compose
   * child's parent is read from its own Compose files by composeParentName():
   * `docker compose config` says whether the mode is `service:<name>` or
   * `container:<name>`. Anything it cannot answer is an error, so the caller
   * fails before it stops or renames anything.
   *
   * Pure apart from the lookups, so the tests can feed them.
   *
   * @param callable $inspectRef fn(string $ref): ?array container inspect, null when gone
   * @param callable $findByLabels fn(array $labels): array[] of ['id', 'name']
   * @param array $templateModes HostConfig field => parent ref the Unraid template names
   * @param callable|null $composeConfig fn(string $project, string $workingDir, string[] $files, string[] $envFiles): ?array
   *        the decoded `docker compose config --format json`, null on any failure.
   *        Defaults to runComposeConfig(). Receives only normalized absolute paths.
   *        Called at most once per plan: every field reads the same answer.
   * @param callable|null $log fn(string $message): void, told which parent a Compose child will join.
   *        Only the real recreate path passes one.
   * @return array ['modes' => [HostConfig field => new value], 'error' => ?string]
   */
  public static function planSharedNamespaces(array $inspect, callable $inspectRef, callable $findByLabels, array $templateModes = [], ?callable $composeConfig = null, ?callable $log = null): array
  {
    $modes = [];
    $hostConfig = $inspect['HostConfig'] ?? [];
    $selfId = (string) ($inspect['Id'] ?? '');
    $runConfig = $composeConfig ?? [self::class, 'runComposeConfig'];
    $answered = false;
    $answer = null;
    $readConfig = function (string $project, string $workingDir, array $files, array $envFiles) use ($runConfig, &$answered, &$answer): ?array {
      if (!$answered) {
        $answer = $runConfig($project, $workingDir, $files, $envFiles);
        $answered = true;
      }
      return $answer;
    };
    foreach (['NetworkMode', 'IpcMode', 'PidMode'] as $field) {
      $mode = (string) ($hostConfig[$field] ?? '');
      if (strpos($mode, 'container:') !== 0) {
        continue;
      }
      $ref = substr($mode, strlen('container:'));
      $parent = $ref === '' ? null : $inspectRef($ref);
      if (is_array($parent) && ($parent['Id'] ?? '') !== $selfId) {
        $name = ltrim((string) ($parent['Name'] ?? ''), '/');
        if ($name !== '') {
          $modes[$field] = 'container:' . $name;
          continue;
        }
      }

      // Docker stores the id, not the name, in the child's HostConfig. An
      // Unraid template keeps the name the user typed in its extra parameters.
      $name = null;
      $templateRef = $templateModes[$field] ?? null;
      if ($templateRef !== null) {
        $parent = $inspectRef($templateRef);
        if (is_array($parent) && ($parent['Id'] ?? '') !== $selfId) {
          $name = ltrim((string) ($parent['Name'] ?? ''), '/') ?: null;
        }
      }
      $why = null;
      $filesHere = false;
      $fromCompose = $name === null;
      $name ??= self::composeParentName($inspect, $field, $inspectRef, $findByLabels, $readConfig, $why, $filesHere);
      if ($name === null) {
        $shown = strlen($ref) > 12 ? substr($ref, 0, 12) : $ref;
        $reason = $why === null ? '' : " ({$why})";
        $labels = $inspect['Config']['Labels'] ?? [];
        $stack = safeProjectName((string) ($labels['com.docker.compose.project'] ?? ''));
        $isCompose = $stack !== null && ($labels['com.docker.compose.service'] ?? '') !== '';
        $fix = $isCompose
          ? ($filesHere
            ? "Run `docker compose up -d` for the stack {$stack} instead"
            : "Recreate the stack {$stack} from the tool that manages it instead")
          : "Recreate this container from its template with the parent's name instead of its id";
        return ['modes' => [], 'error' => "{$field} joins container {$shown}, which no longer exists, and its replacement cannot be found{$reason}. Nothing was changed. {$fix}"];
      }
      if ($fromCompose && $log !== null) {
        $log("Shared namespaces: {$field} of " . ltrim((string) ($inspect['Name'] ?? ''), '/') . " will join {$name}, chosen through docker compose config");
      }
      $modes[$field] = 'container:' . $name;
    }
    return ['modes' => $modes, 'error' => null];
  }

  /**
   * The `--net=container:X`, `--ipc=container:X` and `--pid=container:X` in an
   * Unraid template's ExtraParams, as HostConfig field => X. Empty when the
   * container has no template.
   */
  private static function templateSharedModes(string $containerName): array
  {
    $xml = @simplexml_load_file('/boot/config/plugins/dockerMan/templates-user/my-' . basename($containerName) . '.xml');
    return $xml ? self::parseSharedModes((string) $xml->ExtraParams) : [];
  }

  public static function parseSharedModes(string $extraParams): array
  {
    $fields = ['net' => 'NetworkMode', 'network' => 'NetworkMode', 'ipc' => 'IpcMode', 'pid' => 'PidMode'];
    $modes = [];
    if (preg_match_all('/--(net|network|ipc|pid)[= ]container:([A-Za-z0-9][A-Za-z0-9_.-]*)/', $extraParams, $m, PREG_SET_ORDER)) {
      foreach ($m as $hit) {
        $modes[$fields[$hit[1]]] = $hit[2];
      }
    }
    return $modes;
  }

  /**
   * The name of the container a Compose child joined through `$field`, or null.
   *
   * Docker stores `container:<full id>` for `network_mode: service:p` and no
   * record maps a dead id to a name. The child's Compose labels cannot tell
   * `network_mode: service:p` from `network_mode: container:<other>`, so a
   * guess from `depends_on` could silently move a container off its VPN.
   * Compose itself is asked instead.
   *
   * Only a child with a `com.docker.compose.project` label is considered.
   * Its project name, `config_files` and `working_dir` labels are
   * attacker-influenced, so the project goes through safeProjectName() and
   * every path must be absolute, normalizePath()-clean, and (for files) an
   * existing regular file. No containment root applies: a stack lives
   * anywhere. Then `docker compose config --format json` runs, and the
   * child's service gives the mode: `service:<s>` names the one container of
   * that service in the project (none or several refuse), `container:<n>`
   * names that container if it exists (a `docker compose run` leftover, label
   * `com.docker.compose.oneoff=True`, never counts). Anything else gives null,
   * and the caller refuses.
   *
   * Every profile is switched on (`--profile '*'`), so a child that sits in a
   * profile is still in the answer. The env files the stack was started with
   * (`com.docker.compose.project.environment_file`) are passed as `--env-file`;
   * Compose needs them for `${VAR:?}`. A listed file that is gone refuses.
   *
   * A stack started by a manager inside a container has Compose files that are
   * not on this host: $why then says so. There is no fallback guess.
   *
   * @param callable $inspectRef fn(string $ref): ?array
   * @param callable $findByLabels fn(array $labels): array[] of ['id', 'name', 'oneoff'?]
   * @param callable $composeConfig fn(string $project, string $workingDir, string[] $files, string[] $envFiles): ?array
   * @param string|null $why set to the reason when the answer is null and a label is the cause
   * @param bool $filesHere set true once every Compose file and env file is found on this host
   */
  private static function composeParentName(array $inspect, string $field, callable $inspectRef, callable $findByLabels, callable $composeConfig, ?string &$why = null, bool &$filesHere = false): ?string
  {
    $labels = $inspect['Config']['Labels'] ?? [];
    $project = safeProjectName((string) ($labels['com.docker.compose.project'] ?? ''));
    $service = (string) ($labels['com.docker.compose.service'] ?? '');
    $key = ['NetworkMode' => 'network_mode', 'IpcMode' => 'ipc', 'PidMode' => 'pid'][$field] ?? null;
    if ($project === null || $service === '' || $key === null) {
      return null;
    }
    $notHere = "the stack's Compose files are not on this host; a stack managed from inside another container keeps them there";
    $workingDir = normalizePath((string) ($labels['com.docker.compose.project.working_dir'] ?? ''));
    if ($workingDir === null || !is_dir($workingDir)) {
      $why = $notHere;
      return null;
    }
    $files = [];
    foreach (explode(',', (string) ($labels['com.docker.compose.project.config_files'] ?? '')) as $file) {
      $file = normalizePath(trim($file));
      if ($file === null || !is_file($file)) {
        $why = $notHere;
        return null;
      }
      $files[] = $file;
    }
    if ($files === []) {
      $why = $notHere;
      return null;
    }
    $envFiles = [];
    foreach (explode(',', (string) ($labels['com.docker.compose.project.environment_file'] ?? '')) as $file) {
      if (trim($file) === '') {
        continue;
      }
      $file = normalizePath(trim($file));
      if ($file === null || !is_file($file)) {
        $why = "an env file the stack was started with is not on this host";
        return null;
      }
      $envFiles[] = $file;
    }
    $filesHere = true;

    $config = $composeConfig($project, $workingDir, $files, $envFiles);
    if (!is_array($config)) {
      $why = "docker compose config failed for project {$project}";
      return null;
    }
    $why = "docker compose config for project {$project} gives {$service} no usable {$key} parent";
    $value = $config['services'][$service][$key] ?? null;
    if (!is_string($value)) {
      return null;
    }
    $selfId = (string) ($inspect['Id'] ?? '');
    if (strpos($value, 'service:') === 0) {
      $target = substr($value, strlen('service:'));
      if ($target === '') {
        return null;
      }
      $found = [];
      $oneOff = 0;
      foreach ($findByLabels(['com.docker.compose.project' => $project, 'com.docker.compose.service' => $target]) as $c) {
        if (($c['id'] ?? '') === $selfId || ($c['name'] ?? '') === '') {
          continue;
        }
        if (empty($c['oneoff'])) {
          $found[] = $c['name'];
        } else {
          $oneOff++;
        }
      }
      if (count($found) === 1) {
        return $found[0];
      }
      $why = count($found) > 1 ? "service {$target} has " . count($found) . ' containers'
        : ($oneOff > 0 ? "service {$target} has only a one-off container" : "service {$target} has no container");
      return null;
    }
    if (strpos($value, 'container:') === 0) {
      $named = substr($value, strlen('container:'));
      $parent = $inspectRef($named);
      if (is_array($parent) && ($parent['Id'] ?? '') !== $selfId) {
        return ltrim((string) ($parent['Name'] ?? ''), '/') ?: null;
      }
      $why = "container {$named} does not exist";
    }
    return null;
  }

  /** Longest `docker compose config` may run, in seconds. */
  const COMPOSE_CONFIG_TIMEOUT = 30;

  /**
   * `docker compose config --format json` for a project, decoded, or null on
   * a non-zero exit, a timeout, a missing binary or invalid JSON. Arguments
   * are already validated by composeParentName(). They go in an argv array, so
   * no shell runs. A timeout sends SIGTERM, then SIGKILL after 2 seconds (ProcessRunner). All profiles are on.
   *
   * @param string[] $files
   * @param string[] $envFiles
   */
  public static function runComposeConfig(string $project, string $workingDir, array $files, array $envFiles = []): ?array
  {
    $cmd = ['docker', 'compose', '--profile', '*', '-p', $project, '--project-directory', $workingDir];
    foreach ($envFiles as $file) {
      array_push($cmd, '--env-file', $file);
    }
    foreach ($files as $file) {
      array_push($cmd, '-f', $file);
    }
    array_push($cmd, 'config', '--format', 'json');
    $result = ProcessRunner::run($cmd, self::COMPOSE_CONFIG_TIMEOUT, false, 2);
    if ($result === null || $result['timed_out'] || $result['exit_code'] !== 0) {
      return null;
    }
    $out = $result['stdout'];
    $decoded = json_decode($out, true);
    return is_array($decoded) ? $decoded : null;
  }

  /**
   * Which containers join each parent's namespaces.
   *
   * A child holds `container:<ref>` in NetworkMode, IpcMode or PidMode, and
   * Docker stores the parent's id there, so a recreated parent leaves every
   * child with a dead id (issue #49). A child counts when <ref> is the
   * parent's id or its name. Pure, so the tests can feed it.
   *
   * @param array[] $parents each ['id' => string, 'name' => string]
   * @param array[] $inspects container inspect payloads, parents included
   * @return array parent id => list of ['id', 'name', 'running']
   */
  public static function dependentsByParent(array $parents, array $inspects): array
  {
    $found = [];
    foreach ($parents as $parent) {
      $found[$parent['id']] = [];
    }
    foreach ($inspects as $child) {
      $childId = (string) ($child['Id'] ?? '');
      foreach ($parents as $parent) {
        if ($childId === '' || $childId === $parent['id']) {
          continue;
        }
        foreach (['NetworkMode', 'IpcMode', 'PidMode'] as $field) {
          $mode = (string) ($child['HostConfig'][$field] ?? '');
          if ($mode === 'container:' . $parent['id'] || $mode === 'container:' . $parent['name']) {
            $found[$parent['id']][] = [
              'id' => $childId,
              'name' => ltrim((string) ($child['Name'] ?? ''), '/'),
              'running' => ($child['State']['Running'] ?? false) === true,
            ];
            break;
          }
        }
      }
    }
    return $found;
  }

  /**
   * Every container's inspect, one call each. A container whose inspect fails
   * is left out. Throws when the list cannot be read.
   *
   * @throws \RuntimeException when the container list cannot be read
   */
  public function inspectAll(): array
  {
    $list = $this->listContainersRaw();
    if ($list === null) {
      throw new \RuntimeException($this->getLastError() ?: 'Could not list containers');
    }
    $ids = array_filter(array_map(fn($c) => $c['Id'] ?? '', $list));
    return array_values(array_filter($this->inspectMany(array_values($ids))));
  }

  /**
   * dependentsByParent() over every container on the host.
   *
   * @param array[] $parents each ['id' => string, 'name' => string]
   */
  public function findDependents(array $parents): array
  {
    return self::dependentsByParent($parents, $this->inspectAll());
  }

  /**
   * Recreate a container with its current configuration but the latest image
   *
   * Safely: inspect → stop → rename → create → start → remove old
   * On failure: clean up new container, rename old back, restart if needed
   *
   * @param string $id Container ID or name
   * @param array $parentRenames old id => name of a parent that was just recreated,
   *   so a `container:<old id>` in this container's modes resolves to the new parent
   * @return array ['success' => bool, 'newId' => string|null, 'error' => string|null]
   */
  public function recreateContainer($id, array $parentRenames = [])
  {
    $result = ['success' => false, 'newId' => null, 'error' => null];

    // 1. Inspect the existing container
    $inspect = $this->inspectContainerRaw($id);
    if (!$inspect) {
      $result['error'] = "Container {$id} not found";
      return $result;
    }

    $containerName = ltrim($inspect['Name'] ?? '', '/');
    $wasRunning = ($inspect['State']['Running'] ?? false) === true;
    $oldId = $inspect['Id'];
    $tempName = $containerName . '-recreating-' . time();
    $newId = null;

    // 2. Build create body from inspect data
    // Copy only what the user set. The old image is inspected by its id: the
    // tag already points at the new image after the pull. It stays on disk
    // while the old container exists. If the inspect fails, copy everything.
    $imageConfig = $this->getImageConfig((string) ($inspect['Image'] ?? ''));
    if ($imageConfig === null) {
      error_log("recreateContainer {$containerName}: old image inspect failed, copying the whole container config");
    }
    // Ensure Image is a tag reference, not a SHA digest
    $image = $this->resolveImageTag($inspect['Config']['Image'] ?? '', $containerName);

    // The image the new container will use, inspected right before the create
    // (after the pull). Only the migration rule for older pins reads it.
    $newImageConfig = $this->getImageConfig($image);

    // Preflight, before anything is stopped: a container that joins another's
    // namespace must name a parent that exists now.
    $shared = self::planSharedNamespaces(
      $inspect,
      fn($ref) => $this->inspectContainerRaw($parentRenames[$ref] ?? $ref),
      fn($labels) => $this->findContainersByLabels($labels),
      self::templateSharedModes($containerName),
      null,
      fn(string $message) => error_log($message)
    );
    if ($shared['error'] !== null) {
      $result['error'] = "Cannot recreate {$containerName}: " . $shared['error'];
      return $result;
    }
    // Ask the daemon where the new image gives this container a volume of its
    // own. Before anything is stopped: a failure here changes nothing.
    $probeBody = self::buildProbeBody($inspect, $imageConfig, $image);
    $probe = ['paths' => [], 'error' => null];
    $this->sweepProbes();
    if (self::probeNeeded($probeBody, $newImageConfig)) {
      $probe = $this->probeOwnVolumePaths($probeBody, $containerName . '-dfm-probe-' . self::newProbeRunId());
    }
    if ($probe['error'] !== null) {
      $result['error'] = "Recreate of {$containerName} not started: " . $probe['error'];
      return $result;
    }

    // MAC addresses. From API 1.44 each endpoint's MacAddress is kept, set by
    // the user or generated by Docker, so a router's DHCP reservation stays
    // valid. The create call is sent at 1.44 with every endpoint; every other
    // call keeps the client's version. `network connect` ignores a MAC at any
    // version (proven on Docker 29), so no network is attached afterwards.
    // Before 1.44 Docker takes one endpoint at create and ignores its MAC, so
    // only Config.MacAddress (a user-set MAC on the primary network) survives,
    // in the config copy, and the MACs on other networks change.
    $daemonApi = $this->getDaemonApiVersion();
    $keepMacs = self::endpointMacsSupported($daemonApi);
    $macApiVersion = $keepMacs ? 'v' . self::ENDPOINT_MAC_API_VERSION : null;
    $createBody = self::buildRecreateBody($inspect, $imageConfig, $newImageConfig, $image, $probe['paths'], $keepMacs);

    foreach ($shared['modes'] as $field => $value) {
      $createBody['HostConfig'][$field] = $value;
    }

    // Docker before API 1.44 refuses a create with more than one endpoint, so
    // there create with the primary network and connect the rest afterwards.
    $networkPlan = self::planNetworks($inspect, $keepMacs, self::generatedMacsAreDerived($daemonApi));
    if (!$keepMacs && count($networkPlan['endpoints']) > 1) {
      $api = $daemonApi ?? 'unknown';
      error_log("recreateContainer {$containerName}: Docker API {$api} is below " . self::ENDPOINT_MAC_API_VERSION . ", so MAC addresses on secondary networks cannot be kept");
    }
    $toConnect = [];
    if ($networkPlan['primary'] !== null) {
      $createEndpoints = $networkPlan['endpoints'];
      if (!$keepMacs) {
        $createEndpoints = [$networkPlan['primary'] => $createEndpoints[$networkPlan['primary']]];
        $toConnect = $networkPlan['endpoints'];
        unset($toConnect[$networkPlan['primary']]);
      }
      $createBody['NetworkingConfig'] = ['EndpointsConfig' => (object) $createEndpoints];
    }

    try {
      // 3. Stop container if running
      if ($wasRunning) {
        if (!$this->stopContainer($oldId, 30)) {
          $result['error'] = "Failed to stop container {$containerName}: " . $this->lastError;
          return $result;
        }
      }

      // 4. Rename old container
      if (!$this->renameContainer($oldId, $tempName)) {
        // A rename that timed out may have finished in the daemon, leaving the
        // original under its temporary name. The rollback checks for that.
        $renameError = $this->lastError;
        $rollback = $this->rollbackRecreate(null, $oldId, $containerName, $tempName, $wasRunning);
        $result['error'] = "Failed to rename container {$containerName}: {$renameError}" . $rollback;
        return $result;
      }

      // 5. Create new container with original name
      $newId = $this->createContainer($containerName, $createBody, $macApiVersion);
      if (!$newId) {
        $createError = $this->lastError;
        $rollback = $this->rollbackRecreate(null, $oldId, $containerName, $tempName, $wasRunning);
        $result['error'] = "Failed to create new container {$containerName}: {$createError}" . $rollback;
        return $result;
      }

      // 5b. Attach the other networks. A failure rolls back like a create failure.
      foreach ($toConnect as $netName => $endpoint) {
        if (!$this->connectNetwork($newId, $netName, $endpoint)) {
          $connectError = $this->lastError;
          $rollback = $this->rollbackRecreate($newId, $oldId, $containerName, $tempName, $wasRunning);
          $result['error'] = "Failed to connect new container {$containerName} to network {$netName}: {$connectError}" . $rollback;
          return $result;
        }
      }

      // 6. Start new container if old was running
      if ($wasRunning) {
        if (!$this->startContainer($newId)) {
          $startError = $this->lastError;
          $rollback = $this->rollbackRecreate($newId, $oldId, $containerName, $tempName, true);
          $result['error'] = "Failed to start new container {$containerName}: {$startError}" . $rollback;
          return $result;
        }
      }

      // 7. Remove old container
      $this->removeContainer($oldId, true);

      $result['success'] = true;
      $result['newId'] = $newId;
      return $result;

    } catch (\Throwable $e) {
      // Emergency rollback
      $rollback = $this->rollbackRecreate($newId, $oldId, $containerName, $tempName, $wasRunning);
      $result['error'] = $e->getMessage() . $rollback;
      return $result;
    }
  }

  /**
   * Undo a failed recreate: remove the new container, give the original its
   * name back and restart it. Each step is checked, because a step that fails
   * quietly leaves the original under its temporary name (issue #57).
   *
   * The new container must be gone before the rename, or it still holds the
   * name. A remove that fails or times out may still finish in the daemon, so
   * the failure is checked with an inspect that answers 404, and the remove is
   * repeated if the container is still there. The rename is tried a few times too. If a step still fails, the
   * returned text names the container to fix by hand. The whole rollback has
   * one deadline (ROLLBACK_DEADLINE): after it passes, no step tries again.
   *
   * @param string|null $newId The new container, or null when none was created
   * @param string $oldId The original container
   * @param string $containerName The name the original had
   * @param string $tempName The temporary name the original holds now
   * @param bool $restart Start the original again
   * @return string Empty when the original is back under its own name, else
   *   ". Rollback: ..." to append to the error
   */
  private function rollbackRecreate($newId, $oldId, $containerName, $tempName, $restart)
  {
    $problems = [];
    $deadline = microtime(true) + $this->rollbackDeadline;

    if ($newId) {
      $gone = false;
      $removeError = '';
      for ($try = 0; $try < self::ROLLBACK_ATTEMPTS && !$gone; $try++) {
        if ($try > 0) {
          if (microtime(true) >= $deadline) {
            break;
          }
          sleep(self::ROLLBACK_DELAY);
        }
        // A remove that answers success is final. After a failure, the
        // daemon may still have finished it, so ask.
        $gone = $this->removeContainer($newId, true);
        if (!$gone) {
          $removeError = $this->lastError;
          $this->inspectContainerRaw($newId);
          $gone = $this->lastErrorCode === 404;
        }
      }
      if (!$gone) {
        $problems[] = "The new container {$newId} could not be removed" . ($removeError !== '' ? " ({$removeError})" : '') . ', so it may still hold the name.';
      }
    }

    // Rename the original back. After a failed try, it may already have its
    // name: the outer catch can run before the rename, and a rename that
    // timed out here may have finished anyway.
    $named = false;
    $renameError = '';
    for ($try = 0; $try < self::ROLLBACK_ATTEMPTS && !$named; $try++) {
      if ($try > 0) {
        if (microtime(true) >= $deadline) {
          break;
        }
        sleep(self::ROLLBACK_DELAY);
      }
      if ($this->renameContainer($oldId, $containerName)) {
        $named = true;
        continue;
      }
      $renameError = $this->lastError;
      $current = $this->inspectContainerRaw($oldId);
      $named = $current && ltrim($current['Name'] ?? '', '/') === $containerName;
    }
    if (!$named) {
      $problems[] = "The original container is still named {$tempName} ({$renameError}). Rename it back to {$containerName} by hand.";
    }

    // Start the original even when the rename failed, so the service stays up.
    if ($restart && !$this->startContainer($oldId)) {
      $problems[] = "The original container did not start: {$this->lastError}";
    }

    return $problems ? '. Rollback: ' . implode(' ', $problems) : '';
  }

  /**
   * Split an image reference into the fromImage and tag that /images/create
   * takes.
   *
   * A digest pin ("foo@sha256:...") goes whole as fromImage with no tag.
   * Otherwise the tag is the text after the last ":", but only when that
   * colon comes after the last "/". In "registry:5000/foo/bar" the colon
   * belongs to the registry port, and the tag defaults to "latest". Leaving
   * the tag out for a name without a digest would pull every tag.
   *
   * @param string $reference An image reference
   * @return array [fromImage, tag], where tag is null for a digest pin
   */
  public static function splitImageReference($reference)
  {
    $reference = (string) $reference;
    if (strpos($reference, '@') !== false) {
      return [$reference, null];
    }

    $colon = strrpos($reference, ':');
    $slash = strrpos($reference, '/');
    if ($colon !== false && ($slash === false || $colon > $slash)) {
      return [substr($reference, 0, $colon), substr($reference, $colon + 1)];
    }

    return [$reference, 'latest'];
  }

  /**
   * Pull a Docker image with progress callback
   *
   * @param string $imageName Image to pull (e.g. linuxserver/plex:latest)
   * @param callable $onProgress Callback receiving JSON progress chunks
   * @return bool True on success
   */
  public function pullImage($imageName, callable $onProgress)
  {
    // A registry rate limit (429) is retried after a wait. Other errors are not.
    return dfmRunPullWithRateLimitRetry(
      function ($emit, $holdRateLimit) use ($imageName) {
        return $this->pullImageOnce($imageName, $emit, $holdRateLimit);
      },
      function () {
        return $this->lastError;
      },
      $onProgress,
      null,
      null,
      null,
      dfmImageRegistry($imageName)
    );
  }

  /**
   * One pull attempt. With $holdRateLimit, a rate limit error line is kept
   * from $onProgress, because pullImage() will retry and a caller must not
   * see that line as the end of the pull.
   */
  private function pullImageOnce($imageName, callable $onProgress, $holdRateLimit = false)
  {
    // This path does not go through request(), which is what resets it.
    $this->lastError = '';
    $this->lastErrorReason = '';
    $this->lastPullDigest = null;

    if (!file_exists($this->socketPath)) {
      $this->lastError = "Docker socket not found: {$this->socketPath}";
      return false;
    }

    list($fromImage, $tag) = self::splitImageReference($imageName);

    $url = "http://localhost/{$this->apiVersion}/images/create?fromImage=" . urlencode($fromImage)
      . ($tag !== null ? "&tag=" . urlencode($tag) : '');

    $ch = curl_init();
    curl_setopt($ch, CURLOPT_UNIX_SOCKET_PATH, $this->socketPath);
    curl_setopt($ch, CURLOPT_URL, $url);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, false);
    curl_setopt($ch, CURLOPT_HEADER, false);
    curl_setopt($ch, CURLOPT_TIMEOUT, 600); // 10 minute timeout
    // The daemon has no registry login of its own; without this a private
    // image fails with 401 (issue #69).
    $auth = $this->registryAuthHeader($imageName);
    if ($auth !== null) {
      curl_setopt($ch, CURLOPT_HTTPHEADER, [$auth]);
    }

    // Docker answers 200 as soon as the pull starts, then streams progress.
    // A pull that fails after that, such as "manifest unknown", arrives as a
    // line with an "error" key under the same 200. The status alone cannot
    // report it.
    $streamError = '';
    // A non-2xx answer, such as a 404 for an unknown image, is one
    // {"message": ...} object instead of a stream.
    $apiMessage = '';

    // Docker sends newline-delimited JSON, but curl hands over chunks that
    // can end in the middle of a line. A line split that way decodes as
    // nothing, and an "error" line lost like that made a failed pull look
    // like a success. Only whole lines are decoded; the rest waits.
    $pending = '';
    $handleLine = function ($line) use ($onProgress, $holdRateLimit, &$streamError, &$apiMessage) {
      $line = trim($line);
      if ($line === '') return;
      $decoded = json_decode($line, true);
      if (!is_array($decoded)) return;
      $digest = pullDigestFromStatus($decoded['status'] ?? null);
      if ($digest !== null) {
        $this->lastPullDigest = $digest;
      }
      if (isset($decoded['error']) && $streamError === '') {
        $streamError = (string) $decoded['error'];
      }
      if (isset($decoded['message']) && $apiMessage === '') {
        $apiMessage = (string) $decoded['message'];
      }
      // A 429 arrives as an "error" line inside a 200 stream, or as one
      // {"message"} object under a 429 status. Neither is progress.
      if ($holdRateLimit && dfmIsHeldRateLimitChunk($decoded)) return;
      $onProgress($decoded);
    };

    curl_setopt($ch, CURLOPT_WRITEFUNCTION, function ($ch, $data) use ($handleLine, &$pending) {
      $pending .= $data;
      while (($nl = strpos($pending, "\n")) !== false) {
        $handleLine(substr($pending, 0, $nl));
        $pending = substr($pending, $nl + 1);
      }
      return strlen($data);
    });

    $result = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $error = curl_error($ch);
    curl_close($ch);

    // The last line may have no newline after it.
    $handleLine($pending);

    if ($error) {
      error_log("Docker pull error: {$error}");
      $this->lastError = $error;
      return false;
    }

    if ($streamError !== '') {
      error_log("Docker pull error: {$streamError}");
      $this->lastError = $streamError;
      return false;
    }

    if ($httpCode < 200 || $httpCode >= 300) {
      $this->lastErrorReason = $apiMessage;
      $this->lastError = "Docker API HTTP {$httpCode}" . ($apiMessage !== '' ? ": {$apiMessage}" : '');
      error_log("Docker pull error: {$this->lastError}");
      return false;
    }

    return true;
  }

  /**
   * Calculate CPU usage percentage from stats delta
   *
   * @param array $stats Raw Docker stats
   * @return float CPU usage percentage
   */
  private function calculateCpuPercent($stats)
  {
    $cpuStats = $stats['cpu_stats'] ?? [];
    $preCpuStats = $stats['precpu_stats'] ?? [];

    $cpuDelta = ($cpuStats['cpu_usage']['total_usage'] ?? 0)
              - ($preCpuStats['cpu_usage']['total_usage'] ?? 0);
    $systemDelta = ($cpuStats['system_cpu_usage'] ?? 0)
                 - ($preCpuStats['system_cpu_usage'] ?? 0);
    $onlineCpus = $this->getHostCpuCount($stats);

    if ($systemDelta > 0 && $cpuDelta >= 0) {
      return round(($cpuDelta / $systemDelta) * $onlineCpus * 100, 2);
    }

    return 0.0;
  }

  /**
   * Determine the host's online CPU count from a Docker stats payload.
   *
   * Docker reports `cpu_stats.online_cpus` on modern kernels; older ones omit
   * it, so this falls back to the length of the percpu_usage array, and then
   * to 1 if neither is present. Mirrors the online_cpus lookup used in
   * calculateCpuPercent().
   *
   * @param array $stats Raw Docker stats
   * @return int Host online CPU count
   */
  private function getHostCpuCount($stats)
  {
    $cpuStats = $stats['cpu_stats'] ?? [];
    if (isset($cpuStats['online_cpus'])) {
      return (int) $cpuStats['online_cpus'];
    }

    $percpu = $cpuStats['cpu_usage']['percpu_usage'] ?? [];
    if (is_array($percpu) && count($percpu) > 0) {
      return count($percpu);
    }

    return 1;
  }

  /**
   * Calculate memory usage, limit, and percentage from stats
   *
   * @param array $stats Raw Docker stats
   * @return array ['usage' => int, 'limit' => int, 'percent' => float]
   */
  private function calculateMemoryStats($stats)
  {
    $memStats = $stats['memory_stats'] ?? [];
    $usage = $memStats['usage'] ?? 0;
    $limit = $memStats['limit'] ?? 1;

    if ($this->memoryMode() === 'docker') {
      // The v1 key when it is smaller than usage, else the v2 key, as the CLI checks them.
      $counters = $memStats['stats'] ?? [];
      $v1 = $counters['total_inactive_file'] ?? null;
      $inactiveFile = ($v1 !== null && $v1 < $usage) ? $v1 : ($counters['inactive_file'] ?? 0);
      $usage = self::dockerMemoryUsage($usage, $inactiveFile);
    }
    $percent = $limit > 0 ? round(($usage / $limit) * 100, 2) : 0;

    return ['usage' => $usage, 'limit' => $limit, 'percent' => $percent];
  }

  /**
   * Calculate block I/O read and write totals from stats
   *
   * @param array $stats Raw Docker stats
   * @return array ['read' => int, 'write' => int]
   */
  private function calculateBlockIO($stats)
  {
    $read = 0;
    $write = 0;
    $blkioStats = $stats['blkio_stats']['io_service_bytes_recursive'] ?? [];

    foreach ($blkioStats as $entry) {
      $op = strtolower($entry['op'] ?? '');
      if ($op === 'read') {
        $read += $entry['value'] ?? 0;
      } elseif ($op === 'write') {
        $write += $entry['value'] ?? 0;
      }
    }

    return ['read' => $read, 'write' => $write];
  }

  /**
   * Calculate network I/O rx and tx totals from stats
   *
   * @param array $stats Raw Docker stats
   * @return array ['rx' => int, 'tx' => int]
   */
  private function calculateNetworkIO($stats)
  {
    $rx = 0;
    $tx = 0;
    $networks = $stats['networks'] ?? [];

    foreach ($networks as $iface) {
      $rx += $iface['rx_bytes'] ?? 0;
      $tx += $iface['tx_bytes'] ?? 0;
    }

    return ['rx' => $rx, 'tx' => $tx];
  }

  /**
   * Calculate PID count from stats
   *
   * @param array $stats Raw Docker stats
   * @return int Number of PIDs
   */
  private function calculatePids($stats)
  {
    return $stats['pids_stats']['current'] ?? 0;
  }

  /**
   * Resolve a SHA256 image digest to a human-readable tag.
   *
   * After a pull + recreate the container's Image field may be a sha256 digest
   * pointing to the OLD (now untagged) image. Fallback chain:
   *   1. Unraid's dockerMan XML template (most reliable — has exact user-configured tag)
   *   2. The container's own Config.Image, when the caller has it. Containers
   *      created outside Unraid have no template, and their old image usually
   *      has no tags left once the pull moved the tag away.
   *   3. RepoTags on the image (works if image still has tags)
   *   4. Original SHA reference (last resort)
   *
   * @param string $imageRef Image reference (tag or sha256 digest)
   * @param string $containerName Container name for template lookup (optional)
   * @param string $configImage The container's Config.Image (optional)
   * @return string Resolved tag or original reference
   */
  public function resolveImageTag($imageRef, $containerName = '', $configImage = '')
  {
    if (!$imageRef || strpos($imageRef, 'sha256:') !== 0) {
      return $imageRef;
    }

    // 1. Unraid's dockerMan template is the most reliable source — it has the
    //    exact user-configured image:tag regardless of Docker's internal state.
    if ($containerName) {
      $tag = $this->getImageFromTemplate($containerName);
      if ($tag) {
        return $tag;
      }
    }

    // 2. The reference the container was created from
    if (self::isTagReference($configImage)) {
      return $configImage;
    }

    // 3. Try RepoTags from the image metadata
    if (!isset($this->imageInfoCache[$imageRef])) {
      $this->imageInfoCache[$imageRef] = $this->getImageInfo($imageRef);
    }
    $imageInfo = $this->imageInfoCache[$imageRef];

    if ($imageInfo && !empty($imageInfo['RepoTags'])) {
      return $imageInfo['RepoTags'][0];
    }

    return $imageRef;
  }

  /**
   * Read the image reference from an Unraid dockerMan XML template.
   *
   * Templates are stored in /boot/config/plugins/dockerMan/templates-user/
   * with a "my-" prefix (e.g. my-plex.xml). If the prefixed file isn't found,
   * falls back to searching all XML files for a matching <Name> element.
   *
   * @param string $containerName Container name
   * @return string|null Image reference or null if not found
   */
  private function getImageFromTemplate($containerName)
  {
    $safeName = basename($containerName);
    $templateDir = '/boot/config/plugins/dockerMan/templates-user';

    // Try the standard "my-" prefixed path first
    $xml = @simplexml_load_file($templateDir . '/my-' . $safeName . '.xml');
    if ($xml && !empty($xml->Repository)) {
      return (string) $xml->Repository;
    }

    // Fallback: scan all templates for one with a matching <Name>
    $files = @glob($templateDir . '/*.xml');
    if ($files) {
      foreach ($files as $file) {
        $xml = @simplexml_load_file($file);
        if ($xml && isset($xml->Name) && (string) $xml->Name === $containerName && !empty($xml->Repository)) {
          return (string) $xml->Repository;
        }
      }
    }

    return null;
  }

  /**
   * Format container from list endpoint
   *
   * @param array $container Raw container data
   * @return array Formatted container
   */
  /**
   * Build a name->autostart map from Unraid's autostart file and XML templates.
   *
   * Unraid stores which containers autostart in /var/lib/docker/unraid-autostart
   * (flat file, one container name per line). Autostart delay is stored in the
   * XML templates at /boot/config/plugins/dockerMan/templates-user/.
   */
  protected function getAutostartMap()
  {
    $map = [];

    // Read autostart names from Unraid's flat file (authoritative source)
    $autostartFile = '/var/lib/docker/unraid-autostart';
    $autostartNames = [];
    if (file_exists($autostartFile)) {
      $lines = @file($autostartFile, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
      if ($lines) {
        $autostartNames = array_map('trim', $lines);
      }
    }

    // Build delay map from XML templates
    $delayMap = [];
    $templateDir = '/boot/config/plugins/dockerMan/templates-user';
    if (is_dir($templateDir)) {
      $files = glob($templateDir . '/my-*.xml');
      if ($files) {
        foreach ($files as $file) {
          if (substr($file, -4) === '.bak') continue;
          $xml = @file_get_contents($file);
          if ($xml === false) continue;

          $name = null;
          if (preg_match('/<Name>([^<]+)<\/Name>/', $xml, $nm)) {
            $name = trim($nm[1]);
          }
          if (!$name) continue;

          $delay = 0;
          if (preg_match('/<AutostartDelay>(\d+)<\/AutostartDelay>/', $xml, $d)) {
            $delay = (int) $d[1];
          }
          $delayMap[$name] = $delay;
        }
      }
    }

    // Combine: autostart from flat file, delay from XML
    // Include all known container names from both sources
    $allNames = array_unique(array_merge($autostartNames, array_keys($delayMap)));
    foreach ($allNames as $name) {
      $map[$name] = [
        'autostart' => in_array($name, $autostartNames),
        'autostartDelay' => $delayMap[$name] ?? 0,
      ];
    }

    return $map;
  }

  /**
   * Whether a reference names an image by tag, so it can move to a newer
   * image. A bare sha256 id and a digest pin never move.
   *
   * @param string $ref Image reference
   * @return bool
   */
  public static function isTagReference($ref)
  {
    $ref = (string) $ref;
    return $ref !== '' && strpos($ref, 'sha256:') !== 0 && strpos($ref, '@') === false;
  }

  /**
   * Whether the container runs an older image than its tag now names.
   *
   * Docker's list reports a container's Config.Image only while that
   * reference still resolves to the image the container runs. Once a pull
   * moves the tag, the list reports the container's image id instead. So a
   * sha256 id in the list, for a container created from a tag, means a newer
   * image is on disk and the container has to be recreated to use it.
   *
   * @param string $listImage The Image field of Docker's container list
   * @param string $configImage The container's Config.Image
   * @return bool
   */
  public static function isImageOutdated($listImage, $configImage)
  {
    return strpos((string) $listImage, 'sha256:') === 0 && self::isTagReference($configImage);
  }

  private function formatContainer($container, $configImage = '')
  {
    $labels = $container['Labels'] ?? [];
    $name = ltrim($container['Names'][0] ?? '', '/');
    $listImage = $container['Image'] ?? '';
    return [
      'id' => $container['Id'],
      'name' => $name,
      'image' => $this->resolveImageTag($listImage, $name, $configImage),
      'imageOutdated' => self::isImageOutdated($listImage, $configImage),
      'imageId' => $container['ImageID'] ?? '',
      'command' => $container['Command'] ?? '',
      'created' => $container['Created'],
      'state' => $container['State'],
      'status' => $container['Status'],
      'ports' => $container['Ports'] ?? [],
      'labels' => $labels,
      'networkMode' => $container['HostConfig']['NetworkMode'] ?? 'bridge',
      'mounts' => $container['Mounts'] ?? [],
      'networkSettings' => $container['NetworkSettings']['Networks'] ?? (object)[],
      'icon' => $labels['net.unraid.docker.icon'] ?? null,
      'managed' => $labels['net.unraid.docker.managed'] ?? null,
      'webui' => $labels['net.unraid.docker.webui'] ?? null,
    ];
  }

  /**
   * Format detailed container info
   *
   * @param array $container Raw container detail
   * @return array Formatted container
   */
  private function formatContainerDetail($container)
  {
    $name = ltrim($container['Name'] ?? '', '/');
    return [
      'id' => $container['Id'],
      'name' => $name,
      'image' => $this->resolveImageTag($container['Config']['Image'] ?? '', $name),
      'imageId' => $container['Image'] ?? '',
      'created' => $container['Created'],
      'path' => $container['Path'] ?? '',
      'args' => $container['Args'] ?? [],
      'state' => [
        'status' => $container['State']['Status'] ?? 'unknown',
        'running' => $container['State']['Running'] ?? false,
        'paused' => $container['State']['Paused'] ?? false,
        'restarting' => $container['State']['Restarting'] ?? false,
        'pid' => $container['State']['Pid'] ?? 0,
        'exitCode' => $container['State']['ExitCode'] ?? 0,
        'startedAt' => $container['State']['StartedAt'] ?? '',
        'finishedAt' => $container['State']['FinishedAt'] ?? '',
      ],
      'restartCount' => $container['RestartCount'] ?? 0,
      'platform' => $container['Platform'] ?? 'linux',
      'mounts' => $container['Mounts'] ?? [],
      'config' => [
        'hostname' => $container['Config']['Hostname'] ?? '',
        'env' => $container['Config']['Env'] ?? [],
        'labels' => $container['Config']['Labels'] ?? [],
      ],
      'networkSettings' => [
        'networks' => $container['NetworkSettings']['Networks'] ?? [],
        'ports' => $container['NetworkSettings']['Ports'] ?? [],
        'ipAddress' => $container['NetworkSettings']['IPAddress'] ?? '',
      ],
    ];
  }

  /**
   * Make HTTP request to Docker API and return raw response body (no JSON decode)
   *
   * @param string $method HTTP method
   * @param string $path API path
   * @param int $timeout Request timeout in seconds
   * @return string|false Raw response body or false on error
   */
  private function requestRaw($method, $path, $timeout = 5)
  {
    $this->lastError = '';
    $this->lastErrorCode = 0;
    $this->lastErrorReason = '';

    if (!file_exists($this->socketPath)) {
      $this->lastError = "Docker socket not found: {$this->socketPath}";
      error_log($this->lastError);
      return false;
    }

    $url = "http://localhost/{$this->apiVersion}{$path}";

    $ch = curl_init();
    curl_setopt($ch, CURLOPT_UNIX_SOCKET_PATH, $this->socketPath);
    curl_setopt($ch, CURLOPT_URL, $url);
    curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_HEADER, false);
    curl_setopt($ch, CURLOPT_TIMEOUT, $timeout);

    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $error = curl_error($ch);
    curl_close($ch);

    if ($error) {
      $this->lastError = "Docker API error: {$error}";
      error_log($this->lastError);
      return false;
    }

    if ($httpCode < 200 || $httpCode >= 300) {
      $this->lastErrorCode = $httpCode;
      $this->lastError = "Docker API HTTP {$httpCode}";
      error_log($this->lastError);
      return false;
    }

    return $response;
  }

  /**
   * Make HTTP request to Docker API via Unix socket
   *
   * @param string $method HTTP method
   * @param string $path API path
   * @param array|null $data Request body
   * @return mixed Response data or false on error
   *
   * Every caller that puts a container id or image id in $path runs it through
   * rawurlencode(). An id reaches here from $_GET['id'], and a "/" or "?" in it
   * would select a different Docker endpoint. getRemoteImageDigest() is the
   * exception: /distribution/ takes a full image reference, which comes from
   * Docker's own list or from pull.php's validation, and it is sent as is.
   */
  protected function request($method, $path, $data = null, $timeout = 5, $apiVersion = null)
  {
    $this->lastError = '';
    $this->lastErrorCode = 0;
    $this->lastErrorReason = '';
    // Set by the caller for this one request; never carried to the next.
    $extraHeaders = $this->nextRequestHeaders;
    $this->nextRequestHeaders = [];

    if (!file_exists($this->socketPath)) {
      $this->lastError = "Docker socket not found: {$this->socketPath}";
      error_log($this->lastError);
      return false;
    }

    $url = 'http://localhost/' . ($apiVersion ?? $this->apiVersion) . $path;

    $ch = curl_init();
    curl_setopt($ch, CURLOPT_UNIX_SOCKET_PATH, $this->socketPath);
    curl_setopt($ch, CURLOPT_URL, $url);
    curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_HEADER, false);
    curl_setopt($ch, CURLOPT_TIMEOUT, $timeout);

    if ($data !== null) {
      $json = json_encode($data);
      curl_setopt($ch, CURLOPT_POSTFIELDS, $json);
      curl_setopt($ch, CURLOPT_HTTPHEADER, array_merge(['Content-Type: application/json', 'Content-Length: ' . strlen($json)], $extraHeaders));
    } elseif ($extraHeaders) {
      curl_setopt($ch, CURLOPT_HTTPHEADER, $extraHeaders);
    }

    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $error = curl_error($ch);
    curl_close($ch);

    if ($error) {
      $this->lastError = "Docker API error: {$error}";
      error_log($this->lastError);
      return false;
    }

    // 204 No Content is success for some operations (start, stop, etc.)
    if ($httpCode === 204) {
      return true;
    }

    // 304 Not Modified
    if ($httpCode === 304) {
      return true;
    }

    // Extract error message from Docker API response
    if ($httpCode < 200 || $httpCode >= 300) {
      $this->lastErrorCode = $httpCode;
      $decoded = json_decode($response, true);
      if ($decoded && isset($decoded['message'])) {
        $this->lastErrorReason = (string) $decoded['message'];
      } elseif ($response) {
        $this->lastErrorReason = substr($response, 0, 500);
      }
      $this->lastError = "Docker API HTTP {$httpCode}"
        . ($this->lastErrorReason !== '' ? ": {$this->lastErrorReason}" : '');
      error_log($this->lastError);
      return false;
    }

    // A 2xx with no body (network connect answers 200 and nothing) is success.
    if ($response === '') {
      return true;
    }

    // Decode JSON response
    $decoded = json_decode($response, true);
    if ($decoded === null && json_last_error() !== JSON_ERROR_NONE) {
      error_log('Docker API JSON decode error: ' . json_last_error_msg());
      return false;
    }

    return $decoded;
  }
}
