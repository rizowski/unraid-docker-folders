<?php
/**
 * Unraid Docker Folders - Tailscale & Host Network Status
 *
 * Reads Unraid's native per-container Tailscale cache and queries the host's
 * Tailscale daemon and LAN interface (with a short /var/run TTL cache) so both
 * the Settings page and the Vue frontend can auto-detect Tailscale URLs.
 *
 * @package UnraidDockerModern
 */

require_once __DIR__ . '/ProcessRunner.php';

class TailscaleStatus
{
  /** Unraid's native per-container tailscale status cache (Unraid 7+). */
  const CONTAINER_CACHE_PATH = '/var/lib/docker/unraid-tailscale-status.json';

  /** Short-lived host status cache so 30-second settings polls don't fork on every hit. */
  const HOST_CACHE_FILENAME = 'unraid-docker-tailscale-host.json';
  const HOST_CACHE_PATH = '/var/run/' . self::HOST_CACHE_FILENAME;
  const HOST_CACHE_TTL = 30;

  /** Interface priority matching Unraid's DockerUtil::port(). */
  const LAN_INTERFACES = ['br0', 'bond0', 'eth0', 'wlan0'];

  const TAILSCALE_BINARIES = ['/usr/local/sbin/tailscale', '/usr/sbin/tailscale', '/usr/bin/tailscale'];
  const IP_BINARIES = ['/sbin/ip', '/usr/sbin/ip', '/usr/bin/ip'];

  /**
   * Resolve a binary from known absolute sbin/bin locations before falling back to PATH.
   *
   * @param string[] $candidates
   */
  public static function resolveBinary(array $candidates, string $fallback): string
  {
    foreach ($candidates as $path) {
      if (is_file($path) && is_executable($path)) {
        return $path;
      }
    }
    return $fallback;
  }

  /**
   * Default writable path for the host Tailscale/LAN cache file.
   * Prefers root-owned /var/run (matching the plugin's tick/lock files), falling back
   * to sys_get_temp_dir() in non-Unraid test environments.
   */
  public static function defaultHostCachePath(): string
  {
    if (is_dir('/var/run') && is_writable('/var/run')) {
      return self::HOST_CACHE_PATH;
    }
    return rtrim(sys_get_temp_dir(), '/') . '/' . self::HOST_CACHE_FILENAME;
  }

  /**
   * Parse `tailscale status --json` output into normalized host fields + peer map.
   *
   * @param string $json Raw stdout from `tailscale status --json`
   * @return array{enabled: bool, hostFqdn: string, hostIp: string, magicDns: string, magicDnsEnabled: bool, peers: array<string, array{dnsName: ?string, magicDnsEnabled: bool, online: ?bool}>}
   */
  public static function parseHostStatusJson(string $json): array
  {
    $empty = [
      'enabled' => false,
      'hostFqdn' => '',
      'hostIp' => '',
      'magicDns' => '',
      'magicDnsEnabled' => false,
      'peers' => [],
    ];
    $data = json_decode($json, true);
    if (!is_array($data) || array_is_list($data)) {
      return $empty;
    }

    $enabled = ($data['BackendState'] ?? '') === 'Running';
    if (!$enabled) {
      return $empty;
    }

    $self = is_array($data['Self'] ?? null) ? $data['Self'] : [];
    $dnsRaw = is_string($self['DNSName'] ?? null) ? trim($self['DNSName']) : '';

    $hostIp = '';
    if (is_array($self['TailscaleIPs'] ?? null)) {
      foreach ($self['TailscaleIPs'] as $ip) {
        if (is_string($ip) && filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
          $hostIp = $ip;
          break;
        }
      }
    }

    $magicRaw = is_string($data['MagicDNSSuffix'] ?? null) ? trim($data['MagicDNSSuffix']) : '';
    $magicDns = trim($magicRaw, '.');
    $currentTailnet = is_array($data['CurrentTailnet'] ?? null) ? $data['CurrentTailnet'] : [];

    // Tailscale still populates MagicDNSSuffix and Self.DNSName when MagicDNS is
    // explicitly disabled. Trust the boolean when present so callers fall back to
    // the Tailscale IPv4 instead of an unresolvable .ts.net name.
    if (array_key_exists('MagicDNSEnabled', $currentTailnet) && is_bool($currentTailnet['MagicDNSEnabled'])) {
      $magicDnsEnabled = $currentTailnet['MagicDNSEnabled'];
    } else {
      $magicDnsEnabled = $magicDns !== '';
    }

    $hostFqdn = $magicDnsEnabled ? rtrim($dnsRaw, '.') : '';

    $peers = [];
    if (is_array($data['Peer'] ?? null)) {
      foreach ($data['Peer'] as $peer) {
        if (!is_array($peer)) continue;
        $hostName = is_string($peer['HostName'] ?? null) ? strtolower(trim($peer['HostName'])) : '';
        if ($hostName === '') continue;
        $peerDns = is_string($peer['DNSName'] ?? null) ? rtrim(trim($peer['DNSName']), '.') : '';
        $online = is_bool($peer['Online'] ?? null) ? $peer['Online'] : null;

        // Peer map order in Go is randomized; never let an offline/unknown stale
        // peer clobber an active Online=true peer sharing the same HostName.
        if (isset($peers[$hostName]) && $peers[$hostName]['online'] === true && $online !== true) {
          continue;
        }

        $peers[$hostName] = [
          'dnsName' => $peerDns !== '' ? $peerDns : null,
          'magicDnsEnabled' => $magicDnsEnabled,
          'online' => $online,
        ];
      }
    }

    return [
      'enabled' => true,
      'hostFqdn' => $hostFqdn,
      'hostIp' => $hostIp,
      'magicDns' => $magicDnsEnabled ? $magicDns : '',
      'magicDnsEnabled' => $magicDnsEnabled,
      'peers' => $peers,
    ];
  }

  /**
   * Whether an IPv4 address is a link-local APIPA address (169.254.0.0/16).
   */
  public static function isLinkLocalIpv4(string $ip): bool
  {
    return strpos($ip, '169.254.') === 0;
  }

  /**
   * Extract the first global IPv4 address and UP state from `ip -br -4 addr show <iface> scope global`.
   *
   * Example line: `br0              UP             192.168.1.10/24 `
   *
   * @return array{ip: string, up: bool}
   */
  public static function parseLanInterfaceFromIpBr(string $output): array
  {
    $fallbackIp = '';
    foreach (preg_split('/\r?\n/', $output) as $line) {
      $line = trim($line);
      if ($line === '') continue;
      $parts = preg_split('/\s+/', $line);
      if (count($parts) < 3) continue;
      $state = strtoupper($parts[1]);
      $isUp = ($state === 'UP' || $state === 'UNKNOWN');
      for ($i = 2; $i < count($parts); $i++) {
        $candidate = explode('/', $parts[$i], 2)[0];
        if (filter_var($candidate, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) && !self::isLinkLocalIpv4($candidate)) {
          if ($isUp) {
            return ['ip' => $candidate, 'up' => true];
          }
          if ($fallbackIp === '') {
            $fallbackIp = $candidate;
          }
        }
      }
    }
    return ['ip' => $fallbackIp, 'up' => false];
  }

  /**
   * Extract the first non-link-local IPv4 address from `ip -br -4 addr show <iface> scope global`.
   */
  public static function parseLanIpFromIpBr(string $output): string
  {
    return self::parseLanInterfaceFromIpBr($output)['ip'];
  }

  /**
   * Parse `/var/lib/docker/unraid-tailscale-status.json` into a container-name map.
   *
   * @return array{valid: bool, map: array<string, array{dnsName: ?string, magicDnsEnabled: bool, online: ?bool}>}
   */
  public static function parseContainerCacheJson(string $json): array
  {
    $data = json_decode($json, true);
    if (!is_array($data) || array_is_list($data) || !is_array($data['containers'] ?? null)) {
      return ['valid' => false, 'map' => []];
    }

    $map = [];
    foreach ($data['containers'] as $rawName => $entry) {
      $name = (string) $rawName;
      if ($name === '' || !is_array($entry)) continue;
      $tsData = $entry['data'] ?? null;
      if (!is_array($tsData)) continue;

      $self = is_array($tsData['Self'] ?? null) ? $tsData['Self'] : [];
      $dnsRaw = is_string($self['DNSName'] ?? null) ? trim($self['DNSName']) : '';
      $dnsName = rtrim($dnsRaw, '.');
      $currentTailnet = is_array($tsData['CurrentTailnet'] ?? null) ? $tsData['CurrentTailnet'] : [];
      $magicDnsEnabled = !empty($currentTailnet['MagicDNSEnabled']);
      $online = is_bool($self['Online'] ?? null) ? $self['Online'] : null;

      $map[$name] = [
        'dnsName' => $dnsName !== '' ? $dnsName : null,
        'magicDnsEnabled' => $magicDnsEnabled,
        'online' => $online,
      ];
    }

    return ['valid' => true, 'map' => $map];
  }

  /**
   * Read per-container Tailscale status from Unraid's native cache file.
   *
   * Treats missing, empty, or truncated/corrupt JSON as `valid: false` so the
   * host-peer fallback can still run if Unraid was mid-write.
   *
   * @param string $cacheFile Overridable for tests
   * @return array{valid: bool, map: array<string, array{dnsName: ?string, magicDnsEnabled: bool, online: ?bool}>}
   */
  public static function readContainerTailscaleMap(string $cacheFile = self::CONTAINER_CACHE_PATH): array
  {
    if (!is_file($cacheFile)) {
      return ['valid' => false, 'map' => []];
    }
    $raw = @file_get_contents($cacheFile);
    if ($raw === false || trim($raw) === '') {
      return ['valid' => false, 'map' => []];
    }
    return self::parseContainerCacheJson($raw);
  }

  /**
   * Resolve per-container Tailscale info from Unraid's cache, falling back lazily
   * to host `tailscale status --json` peers only when the cache file is absent or unreadable.
   *
   * @param array{valid: bool, map: array} $tsCache
   * @param callable $loadHostPeers Lazy loader returning the host peer map
   * @return array{dnsName: ?string, magicDnsEnabled: bool, online: ?bool}|null
   */
  public static function resolveContainerTailscale(
    string $containerName,
    array $labels,
    array $tsCache,
    callable $loadHostPeers
  ): ?array {
    if (isset($tsCache['map'][$containerName])) {
      return $tsCache['map'][$containerName];
    }
    if (!empty($tsCache['valid'])) {
      return null;
    }

    $labelHost = is_string($labels['net.unraid.docker.tailscale.hostname'] ?? null)
      ? trim($labels['net.unraid.docker.tailscale.hostname'])
      : '';
    $labelWebui = is_string($labels['net.unraid.docker.tailscale.webui'] ?? null)
      ? trim($labels['net.unraid.docker.tailscale.webui'])
      : '';

    if ($labelHost === '' && $labelWebui === '') {
      return null;
    }

    $peers = $loadHostPeers();
    return self::matchHostPeer($labels, $peers, $containerName);
  }

  /**
   * Detect host Tailscale status and LAN IP, returning synthetic read-only setting pairs.
   *
   * @param string|null $cachePath Path to TTL cache, '' for default path, or null to bypass disk cache
   * @param callable|null $runner Optional ProcessRunner::run replacement for tests
   * @return array{tailscale_enabled: string, tailscale_host_fqdn: string, tailscale_host_ip: string, tailscale_magicdns: string, server_lan_ip: string}
   */
  public static function getHostNetworkInfo(?string $cachePath = '', ?callable $runner = null): array
  {
    $resolvedPath = $cachePath === '' ? self::defaultHostCachePath() : $cachePath;
    $snapshot = self::getHostSnapshot($resolvedPath, $runner);
    return [
      'tailscale_enabled' => $snapshot['enabled'] ? '1' : '0',
      'tailscale_host_fqdn' => $snapshot['hostFqdn'],
      'tailscale_host_ip' => $snapshot['hostIp'],
      'tailscale_magicdns' => $snapshot['magicDns'],
      'server_lan_ip' => $snapshot['lanIp'],
    ];
  }

  /**
   * Peer map from the cached host `tailscale status --json`, used only as a fallback
   * when `/var/lib/docker/unraid-tailscale-status.json` is absent or unreadable.
   *
   * @return array<string, array{dnsName: ?string, magicDnsEnabled: bool, online: ?bool}>
   */
  public static function getHostPeers(?string $cachePath = '', ?callable $runner = null): array
  {
    $resolvedPath = $cachePath === '' ? self::defaultHostCachePath() : $cachePath;
    $snapshot = self::getHostSnapshot($resolvedPath, $runner);
    return $snapshot['peers'];
  }

  /**
   * Match a container's `net.unraid.docker.tailscale.hostname` label (or container name
   * when Unraid omitted the blank hostname label) against host peers.
   */
  public static function matchHostPeer(array $labels, array $peers, string $containerName = ''): ?array
  {
    $hostName = is_string($labels['net.unraid.docker.tailscale.hostname'] ?? null)
      ? strtolower(trim($labels['net.unraid.docker.tailscale.hostname']))
      : '';
    if ($hostName === '' && $containerName !== '') {
      $hostName = strtolower(trim($containerName));
    }
    if ($hostName === '') {
      return null;
    }
    return $peers[$hostName] ?? null;
  }

  private static function isValidSnapshot($cached): bool
  {
    return is_array($cached)
      && is_bool($cached['enabled'] ?? null)
      && is_string($cached['hostFqdn'] ?? null)
      && is_string($cached['hostIp'] ?? null)
      && is_string($cached['magicDns'] ?? null)
      && is_bool($cached['magicDnsEnabled'] ?? null)
      && is_string($cached['lanIp'] ?? null)
      && is_array($cached['peers'] ?? null);
  }

  /**
   * @return array{enabled: bool, hostFqdn: string, hostIp: string, magicDns: string, magicDnsEnabled: bool, lanIp: string, peers: array}
   */
  private static function getHostSnapshot(?string $cachePath, ?callable $runner): array
  {
    if ($cachePath !== null && is_file($cachePath)) {
      clearstatcache(true, $cachePath);
      $mtime = @filemtime($cachePath);
      if ($mtime !== false) {
        $age = time() - $mtime;
        if ($age >= 0 && $age < self::HOST_CACHE_TTL) {
          $cached = @json_decode((string) @file_get_contents($cachePath), true);
          if (self::isValidSnapshot($cached)) {
            return $cached;
          }
        }
      }
    }

    $run = $runner ?? static function (array $cmd): ?array {
      // killGrace=1 ensures ProcessRunner escalates SIGTERM -> SIGKILL so a
      // stalled tailscale CLI cannot block a PHP-FPM worker.
      return ProcessRunner::run($cmd, 2, false, 1);
    };

    $tsBin = $runner !== null ? 'tailscale' : self::resolveBinary(self::TAILSCALE_BINARIES, 'tailscale');
    $ipBin = $runner !== null ? 'ip' : self::resolveBinary(self::IP_BINARIES, 'ip');

    $tsRes = $run([$tsBin, 'status', '--json']);
    $ts = ($tsRes !== null && ($tsRes['exit_code'] ?? -1) === 0 && !empty($tsRes['stdout']))
      ? self::parseHostStatusJson((string) $tsRes['stdout'])
      : [
          'enabled' => false,
          'hostFqdn' => '',
          'hostIp' => '',
          'magicDns' => '',
          'magicDnsEnabled' => false,
          'peers' => [],
        ];

    $lanIp = '';
    $downFallbackIp = '';
    foreach (self::LAN_INTERFACES as $iface) {
      $ipRes = $run([$ipBin, '-br', '-4', 'addr', 'show', $iface, 'scope', 'global']);
      if ($ipRes !== null && ($ipRes['exit_code'] ?? -1) === 0 && !empty($ipRes['stdout'])) {
        $parsedIface = self::parseLanInterfaceFromIpBr((string) $ipRes['stdout']);
        if ($parsedIface['ip'] !== '') {
          if ($parsedIface['up']) {
            $lanIp = $parsedIface['ip'];
            break;
          }
          if ($downFallbackIp === '') {
            $downFallbackIp = $parsedIface['ip'];
          }
        }
      }
    }
    if ($lanIp === '') {
      $lanIp = $downFallbackIp;
    }

    $snapshot = [
      'enabled' => $ts['enabled'],
      'hostFqdn' => $ts['hostFqdn'],
      'hostIp' => $ts['hostIp'],
      'magicDns' => $ts['magicDns'],
      'magicDnsEnabled' => $ts['magicDnsEnabled'],
      'lanIp' => $lanIp,
      'peers' => $ts['peers'],
    ];

    if ($cachePath !== null) {
      $encoded = json_encode($snapshot);
      if ($encoded !== false) {
        $tmp = $cachePath . '.' . bin2hex(random_bytes(6)) . '.tmp';
        if (@file_put_contents($tmp, $encoded) !== false) {
          @chmod($tmp, 0600);
          if (!@rename($tmp, $cachePath)) {
            @unlink($tmp);
          }
        }
      }
    }

    return $snapshot;
  }
}
