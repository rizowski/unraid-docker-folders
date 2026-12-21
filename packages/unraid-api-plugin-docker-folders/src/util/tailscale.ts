import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

/** Unraid's native per-container Tailscale status cache (Unraid 7+). */
export const CONTAINER_TAILSCALE_CACHE_PATH = '/var/lib/docker/unraid-tailscale-status.json';

/** Interface priority matching Unraid's `DockerUtil::port()`. */
export const LAN_INTERFACES = ['br0', 'bond0', 'eth0', 'wlan0'] as const;

const TAILSCALE_BINARIES = ['/usr/local/sbin/tailscale', '/usr/sbin/tailscale', '/usr/bin/tailscale'] as const;

export const HOST_CACHE_TTL_MS = 30_000;
const TAILSCALE_TIMEOUT_MS = 2_000;
const TAILSCALE_MAX_BUFFER = 16 * 1024 * 1024;

export interface ContainerTailscaleInfo {
    dnsName: string | null;
    magicDnsEnabled: boolean;
    online: boolean | null;
}

export interface ContainerTailscaleCache {
    valid: boolean;
    map: Map<string, ContainerTailscaleInfo>;
}

export interface HostTailscaleParsed {
    enabled: boolean;
    hostFqdn: string;
    hostIp: string;
    magicDns: string;
    magicDnsEnabled: boolean;
    peers: Map<string, ContainerTailscaleInfo>;
}

export interface HostNetworkSettings {
    tailscale_enabled: string;
    tailscale_host_fqdn: string;
    tailscale_host_ip: string;
    tailscale_magicdns: string;
    server_lan_ip: string;
}

interface HostSnapshot extends HostTailscaleParsed {
    lanIp: string;
    fetchedAt: number;
}

let cachedSnapshot: HostSnapshot | null = null;
let inFlightSnapshot: Promise<HostSnapshot> | null = null;

/** Reset the in-memory host cache (for unit tests). */
export function clearTailscaleHostCache(): void {
    cachedSnapshot = null;
    inFlightSnapshot = null;
}

/** Resolve the Tailscale CLI from standard sbin/bin locations before falling back to PATH. */
export function resolveTailscaleBinary(candidates: readonly string[] = TAILSCALE_BINARIES): string {
    for (const candidate of candidates) {
        try {
            accessSync(candidate, constants.X_OK);
            return candidate;
        } catch {
            // Try next candidate
        }
    }
    return 'tailscale';
}

const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * Whether a value is usable as a DNS hostname in a URL authority: dot separated
 * LDH labels, no userinfo, port, path or whitespace.
 */
export function isValidDnsHostname(name: string): boolean {
    if (!name || name.length > 253) return false;
    return name.split('.').every((label) => DNS_LABEL.test(label));
}

/** Trim a Tailscale DNSName, drop the trailing dot, and return null when empty or not a hostname. */
function cleanDnsName(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const name = raw.trim().replace(/\.+$/, '');
    return isValidDnsHostname(name) ? name : null;
}

/**
 * Parse `tailscale status --json` output into normalized host fields and a
 * peer lookup map keyed by lowercase `HostName`.
 */
export function parseHostStatusJson(json: string): HostTailscaleParsed {
    const empty: HostTailscaleParsed = {
        enabled: false,
        hostFqdn: '',
        hostIp: '',
        magicDns: '',
        magicDnsEnabled: false,
        peers: new Map(),
    };

    let data: Record<string, unknown>;
    try {
        const parsed = JSON.parse(json) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
        data = parsed as Record<string, unknown>;
    } catch {
        return empty;
    }

    if (data.BackendState !== 'Running') return empty;

    const self = asRecord(data.Self);

    let hostIp = '';
    if (Array.isArray(self?.TailscaleIPs)) {
        for (const ip of self.TailscaleIPs) {
            if (typeof ip === 'string' && isIPv4(ip)) {
                hostIp = ip;
                break;
            }
        }
    }

    const magicRaw = typeof data.MagicDNSSuffix === 'string' ? data.MagicDNSSuffix.trim() : '';
    const magicTrimmed = magicRaw.replace(/^\.+|\.+$/g, '');
    const magicDns = isValidDnsHostname(magicTrimmed) ? magicTrimmed : '';
    const currentTailnet = asRecord(data.CurrentTailnet);

    // Tailscale still populates MagicDNSSuffix and Self.DNSName when MagicDNS is
    // explicitly disabled. Trust the boolean when present so callers fall back
    // to Tailscale IPv4 rather than emitting an unresolvable .ts.net name.
    const magicDnsEnabled =
        typeof currentTailnet?.MagicDNSEnabled === 'boolean'
            ? currentTailnet.MagicDNSEnabled
            : magicDns !== '';

    // The host name replaces [IP] in every WebUI link, so it must be a hostname too.
    const hostFqdn = magicDnsEnabled ? (cleanDnsName(self?.DNSName) ?? '') : '';

    const peers = new Map<string, ContainerTailscaleInfo>();
    const rawPeers = asRecord(data.Peer);
    if (rawPeers) {
        for (const entry of Object.values(rawPeers)) {
            const peer = asRecord(entry);
            if (!peer) continue;
            const hostName = typeof peer.HostName === 'string' ? peer.HostName.trim().toLowerCase() : '';
            if (!hostName) continue;
            const peerDns = cleanDnsName(peer.DNSName);
            const online = typeof peer.Online === 'boolean' ? peer.Online : null;

            // Never let an offline/unknown stale peer overwrite an active peer with the same HostName.
            const existing = peers.get(hostName);
            if (existing?.online === true && online !== true) {
                continue;
            }

            peers.set(hostName, {
                dnsName: peerDns,
                magicDnsEnabled,
                online,
            });
        }
    }

    return {
        enabled: true,
        hostFqdn,
        hostIp,
        magicDns: magicDnsEnabled ? magicDns : '',
        magicDnsEnabled,
        peers,
    };
}

/** Whether an IPv4 address is a link-local APIPA address (169.254.0.0/16). */
export function isLinkLocalIpv4(ip: string): boolean {
    return ip.startsWith('169.254.');
}

function defaultIsInterfaceUp(name: string): boolean {
    try {
        const state = readFileSync(`/sys/class/net/${name}/operstate`, 'utf8').trim().toLowerCase();
        return state === 'up' || state === 'unknown';
    } catch {
        // Non-Linux (dev/tests) or missing sysfs: treat as up so interface order applies.
        return true;
    }
}

/**
 * Pick the server's primary LAN IPv4 address using Unraid's interface order
 * (`br0` -> `bond0` -> `eth0` -> `wlan0`), skipping link-local 169.254.0.0/16
 * addresses and preferring UP interfaces over disconnected ones.
 */
export function detectLanIp(
    interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
    isInterfaceUp: (name: string) => boolean = defaultIsInterfaceUp
): string {
    let downFallback = '';
    for (const name of LAN_INTERFACES) {
        const entries = interfaces[name];
        if (!entries) continue;
        for (const entry of entries) {
            if (entry.family === 'IPv4' && !entry.internal && isIPv4(entry.address) && !isLinkLocalIpv4(entry.address)) {
                if (isInterfaceUp(name)) {
                    return entry.address;
                }
                if (!downFallback) {
                    downFallback = entry.address;
                }
            }
        }
    }
    return downFallback;
}

/**
 * Parse `/var/lib/docker/unraid-tailscale-status.json` into a container-name map.
 */
export function parseContainerCacheJson(json: string): ContainerTailscaleCache {
    const map = new Map<string, ContainerTailscaleInfo>();
    let data: Record<string, unknown>;
    try {
        const parsed = JSON.parse(json) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { valid: false, map };
        }
        data = parsed as Record<string, unknown>;
    } catch {
        return { valid: false, map };
    }

    // Unraid's PHP webGUI serializes an empty associative array as `{"containers":[]}`.
    if (Array.isArray(data.containers) && data.containers.length === 0) {
        return { valid: true, map };
    }
    const containers = asRecord(data.containers);
    if (!containers) return { valid: false, map };

    for (const [name, rawEntry] of Object.entries(containers)) {
        if (!name) continue;
        const entry = asRecord(rawEntry);
        const tsData = asRecord(entry?.data);
        if (!tsData) continue;

        const self = asRecord(tsData.Self);
        const dnsName = cleanDnsName(self?.DNSName);
        const currentTailnet = asRecord(tsData.CurrentTailnet);
        const magicDnsEnabled = Boolean(currentTailnet?.MagicDNSEnabled);

        // Self.Online is not used: older Tailscale versions report the node's own
        // Self as offline while it is connected. Only a peer entry's Online can
        // mark a node offline, so a Self entry is always unknown (null).
        map.set(name, {
            dnsName,
            magicDnsEnabled,
            online: null,
        });
    }

    return { valid: true, map };
}

/**
 * Read Unraid's per-container Tailscale cache file if present.
 * Missing, empty, or truncated/corrupt JSON returns `valid: false` so host-peer
 * fallback can still run if Unraid was mid-write.
 */
export function readContainerTailscaleMap(
    cacheFile = CONTAINER_TAILSCALE_CACHE_PATH
): ContainerTailscaleCache {
    if (!existsSync(cacheFile)) {
        return { valid: false, map: new Map() };
    }
    try {
        const raw = readFileSync(cacheFile, 'utf8');
        if (!raw.trim()) return { valid: false, map: new Map() };
        return parseContainerCacheJson(raw);
    } catch {
        return { valid: false, map: new Map() };
    }
}

/**
 * Resolve per-container Tailscale info from Unraid's cache, lazily falling back
 * to host `tailscale status --json` peers only when the cache file is absent or unreadable.
 */
export async function resolveContainerTailscale(
    containerName: string,
    labels: Record<string, string>,
    tsCache: ContainerTailscaleCache,
    loadHostPeers: () => Promise<ReadonlyMap<string, ContainerTailscaleInfo>>
): Promise<ContainerTailscaleInfo | null> {
    const cached = tsCache.map.get(containerName);
    if (cached) return cached;
    if (tsCache.valid) return null;

    const labelHost = (labels['net.unraid.docker.tailscale.hostname'] ?? '').trim();
    // Only the explicit hostname label identifies a peer. A blank label must not
    // fall back to the container name: that could link to an unrelated device.
    if (!labelHost) return null;

    const peers = await loadHostPeers();
    return matchHostPeer(labels, peers);
}

export interface HostDetectOverrides {
    runTailscale?: () => Promise<string | null> | string | null;
    interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
    isInterfaceUp?: (name: string) => boolean;
    now?: () => number;
    bypassCache?: boolean;
}

/**
 * Detect host Tailscale status and LAN IP asynchronously, returning the 5 synthetic
 * read-only settings entries (cached in memory for 30s with in-flight deduplication).
 */
export async function detectHostNetworkInfo(
    overrides: HostDetectOverrides = {}
): Promise<HostNetworkSettings> {
    const snapshot = await getHostSnapshot(overrides);
    return {
        tailscale_enabled: snapshot.enabled ? '1' : '0',
        tailscale_host_fqdn: snapshot.hostFqdn,
        tailscale_host_ip: snapshot.hostIp,
        tailscale_magicdns: snapshot.magicDns,
        server_lan_ip: snapshot.lanIp,
    };
}

/**
 * Cached peer map from host `tailscale status --json`, used only as a fallback
 * when `/var/lib/docker/unraid-tailscale-status.json` is absent or unreadable.
 */
export async function getHostTailscalePeers(
    overrides: HostDetectOverrides = {}
): Promise<Map<string, ContainerTailscaleInfo>> {
    return (await getHostSnapshot(overrides)).peers;
}

/**
 * Match a container's explicit `net.unraid.docker.tailscale.hostname` label against
 * host peers. A blank label never falls back to the container name.
 */
export function matchHostPeer(
    labels: Record<string, string>,
    peers: ReadonlyMap<string, ContainerTailscaleInfo>
): ContainerTailscaleInfo | null {
    const hostName = (labels['net.unraid.docker.tailscale.hostname'] ?? '').trim().toLowerCase();
    if (!hostName) return null;
    return peers.get(hostName) ?? null;
}

async function getHostSnapshot(overrides: HostDetectOverrides): Promise<HostSnapshot> {
    const now = (overrides.now ?? Date.now)();
    const useCache = !overrides.bypassCache;

    if (useCache && cachedSnapshot) {
        const age = now - cachedSnapshot.fetchedAt;
        if (age >= 0 && age < HOST_CACHE_TTL_MS) {
            return cachedSnapshot;
        }
    }

    if (useCache && inFlightSnapshot) {
        return inFlightSnapshot;
    }

    const fetchPromise = (async (): Promise<HostSnapshot> => {
        const stdout = overrides.runTailscale
            ? await overrides.runTailscale()
            : await runTailscaleStatusAsync();
        const parsed = stdout
            ? parseHostStatusJson(stdout)
            : {
                  enabled: false,
                  hostFqdn: '',
                  hostIp: '',
                  magicDns: '',
                  magicDnsEnabled: false,
                  peers: new Map<string, ContainerTailscaleInfo>(),
              };

        const snapshot: HostSnapshot = {
            ...parsed,
            lanIp: detectLanIp(overrides.interfaces, overrides.isInterfaceUp),
            fetchedAt: now,
        };

        if (useCache) {
            cachedSnapshot = snapshot;
        }
        return snapshot;
    })();

    if (useCache) {
        inFlightSnapshot = fetchPromise;
    }
    try {
        return await fetchPromise;
    } finally {
        if (inFlightSnapshot === fetchPromise) {
            inFlightSnapshot = null;
        }
    }
}

function runTailscaleStatusAsync(): Promise<string | null> {
    const bin = resolveTailscaleBinary();
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value: string | null): void => {
            if (settled) return;
            settled = true;
            clearTimeout(hardDeadline);
            resolve(value);
        };

        const child = execFile(
            bin,
            ['status', '--json'],
            {
                timeout: TAILSCALE_TIMEOUT_MS,
                killSignal: 'SIGKILL',
                maxBuffer: TAILSCALE_MAX_BUFFER,
                encoding: 'utf8',
                shell: false,
            },
            (error, stdout) => {
                if (error || !stdout) {
                    finish(null);
                    return;
                }
                finish(stdout);
            }
        );

        // Hard deadline backstop: even if a child ignores signals or leaks an open
        // stdout descriptor to a descendant, settle the promise so `inFlightSnapshot`
        // can never stay wedged across subsequent GraphQL requests.
        const hardDeadline = setTimeout(() => {
            try {
                child.kill('SIGKILL');
            } catch {
                // Already exited
            }
            finish(null);
        }, TAILSCALE_TIMEOUT_MS + 1_000);
        hardDeadline.unref?.();
    });
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}
