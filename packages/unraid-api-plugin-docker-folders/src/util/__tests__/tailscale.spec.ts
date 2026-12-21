import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    clearTailscaleHostCache,
    detectHostNetworkInfo,
    detectLanIp,
    getHostTailscalePeers,
    HOST_CACHE_TTL_MS,
    isValidDnsHostname,
    matchHostPeer,
    parseContainerCacheJson,
    parseHostStatusJson,
    readContainerTailscaleMap,
    resolveContainerTailscale,
} from '../tailscale.js';

const tempDirs: string[] = [];

afterEach(() => {
    clearTailscaleHostCache();
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        rmSync(dir, { recursive: true, force: true });
    }
});

const makeV4 = (address: string) => ({
    address,
    netmask: '255.255.255.0',
    family: 'IPv4' as const,
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: `${address}/24`,
});

describe('parseHostStatusJson', () => {
    it('extracts FQDN, IPv4, MagicDNS suffix, and protects Online=true peers from stale duplicates', () => {
        const parsed = parseHostStatusJson(
            JSON.stringify({
                BackendState: 'Running',
                MagicDNSSuffix: '.example.ts.net.',
                CurrentTailnet: { MagicDNSEnabled: true },
                Self: {
                    DNSName: 'tower.example.ts.net.',
                    TailscaleIPs: ['fd7a:115c:a1e0::1', '100.64.0.10'],
                    // Older Tailscale versions report Self as offline while connected.
                    Online: false,
                },
                Peer: {
                    down: {
                        HostName: 'offlinebox',
                        DNSName: 'offlinebox.example.ts.net.',
                        Online: false,
                    },
                    active: {
                        HostName: 'Grafana',
                        DNSName: 'grafana.example.ts.net.',
                        Online: true,
                    },
                    stale: {
                        HostName: 'grafana',
                        DNSName: 'grafana-old.example.ts.net.',
                        Online: false,
                    },
                    nullable: {
                        HostName: 'nullonline',
                        DNSName: 'nullonline.example.ts.net.',
                        Online: null,
                    },
                },
            })
        );

        expect(parsed.enabled).toBe(true);
        expect(parsed.hostFqdn).toBe('tower.example.ts.net');
        expect(parsed.hostIp).toBe('100.64.0.10');
        expect(parsed.magicDns).toBe('example.ts.net');
        expect(parsed.peers.get('grafana')).toEqual({
            dnsName: 'grafana.example.ts.net',
            magicDnsEnabled: true,
            online: true,
        });
        expect(parsed.peers.get('nullonline')?.online).toBeNull();
        expect(parsed.peers.get('offlinebox')?.online).toBe(false);
    });

    it('clears hostFqdn and magicDns when MagicDNSEnabled is explicitly false', () => {
        const parsed = parseHostStatusJson(
            JSON.stringify({
                BackendState: 'Running',
                MagicDNSSuffix: 'example.ts.net',
                CurrentTailnet: { MagicDNSEnabled: false },
                Self: {
                    DNSName: 'tower.example.ts.net.',
                    TailscaleIPs: ['100.64.0.10'],
                },
                Peer: {
                    p1: { HostName: 'plex', DNSName: 'plex.example.ts.net.', Online: true },
                },
            })
        );

        expect(parsed.enabled).toBe(true);
        expect(parsed.magicDnsEnabled).toBe(false);
        expect(parsed.hostFqdn).toBe('');
        expect(parsed.magicDns).toBe('');
        expect(parsed.hostIp).toBe('100.64.0.10');
        expect(parsed.peers.get('plex')?.magicDnsEnabled).toBe(false);
    });

    it('returns disabled when BackendState is not Running or JSON is invalid/array', () => {
        expect(parseHostStatusJson(JSON.stringify({ BackendState: 'Stopped' })).enabled).toBe(false);
        expect(parseHostStatusJson('not json').enabled).toBe(false);
        expect(parseHostStatusJson('[]').enabled).toBe(false);
    });
});

describe('detectLanIp', () => {
    it('follows br0 -> bond0 -> eth0 -> wlan0, excludes 169.254.0.0/16, and prefers UP interfaces', () => {
        expect(
            detectLanIp(
                {
                    eth0: [makeV4('10.0.0.2')],
                    br0: [makeV4('192.168.1.10')],
                },
                () => true
            )
        ).toBe('192.168.1.10');

        // Link-local 169.254.x.x on br0 is skipped in favor of eth0
        expect(
            detectLanIp(
                {
                    br0: [makeV4('169.254.10.20')],
                    eth0: [makeV4('192.168.1.30')],
                },
                () => true
            )
        ).toBe('192.168.1.30');

        // Disconnected eth0 falls through to active wlan0
        expect(
            detectLanIp(
                {
                    eth0: [makeV4('10.0.0.5')],
                    wlan0: [makeV4('192.168.50.5')],
                },
                (iface) => iface === 'wlan0'
            )
        ).toBe('192.168.50.5');

        expect(detectLanIp({ lo: [{ ...makeV4('127.0.0.1'), internal: true }] }, () => true)).toBe('');
    });
});

describe('parseContainerCacheJson & readContainerTailscaleMap', () => {
    it('parses valid entries, strips trailing dots, and marks invalid/empty/corrupt as valid=false', () => {
        const parsed = parseContainerCacheJson(
            JSON.stringify({
                containers: {
                    grafana: {
                        data: {
                            CurrentTailnet: { MagicDNSEnabled: true },
                            Self: { DNSName: 'grafana.example.ts.net.', Online: true },
                        },
                    },
                    authenticating: {
                        data: {
                            CurrentTailnet: { MagicDNSEnabled: true },
                            Self: { DNSName: '', Online: false },
                        },
                    },
                    // Older Tailscale versions report Self as offline while connected.
                    oldclient: {
                        data: {
                            CurrentTailnet: { MagicDNSEnabled: true },
                            Self: { DNSName: 'oldclient.example.ts.net.', Online: false },
                        },
                    },
                },
            })
        );

        expect(parsed.valid).toBe(true);
        // A container's own Self.Online never gates the link: it is always unknown.
        expect(parsed.map.get('grafana')).toEqual({
            dnsName: 'grafana.example.ts.net',
            magicDnsEnabled: true,
            online: null,
        });
        expect(parsed.map.get('authenticating')).toEqual({
            dnsName: null,
            magicDnsEnabled: true,
            online: null,
        });
        expect(parsed.map.get('oldclient')).toEqual({
            dnsName: 'oldclient.example.ts.net',
            magicDnsEnabled: true,
            online: null,
        });
        expect(parseContainerCacheJson('{"containers":[]}')).toEqual({ valid: true, map: new Map() });
        expect(parseContainerCacheJson('{corrupt').valid).toBe(false);
        expect(parseContainerCacheJson('[]').valid).toBe(false);
    });

    it('treats missing, empty, and corrupt files as valid=false and valid file as valid=true', () => {
        expect(readContainerTailscaleMap('/nonexistent/unraid-tailscale-status.json').valid).toBe(false);

        const dir = mkdtempSync(join(tmpdir(), 'ts-cache-'));
        tempDirs.push(dir);

        const emptyFile = join(dir, 'empty.json');
        writeFileSync(emptyFile, '');
        expect(readContainerTailscaleMap(emptyFile).valid).toBe(false);

        const corruptFile = join(dir, 'corrupt.json');
        writeFileSync(corruptFile, '{"containers":');
        expect(readContainerTailscaleMap(corruptFile).valid).toBe(false);

        const validFile = join(dir, 'valid.json');
        writeFileSync(
            validFile,
            JSON.stringify({
                containers: {
                    plex: {
                        data: {
                            CurrentTailnet: { MagicDNSEnabled: true },
                            Self: { DNSName: 'plex.example.ts.net.', Online: true },
                        },
                    },
                },
            })
        );

        const loaded = readContainerTailscaleMap(validFile);
        expect(loaded.valid).toBe(true);
        expect(loaded.map.get('plex')?.dnsName).toBe('plex.example.ts.net');
    });
});

describe('detectHostNetworkInfo, getHostTailscalePeers, and TTL/in-flight caching', () => {
    const sampleStdout = JSON.stringify({
        BackendState: 'Running',
        MagicDNSSuffix: 'example.ts.net',
        CurrentTailnet: { MagicDNSEnabled: true },
        Self: { DNSName: 'tower.example.ts.net.', TailscaleIPs: ['100.64.0.10'] },
        Peer: {
            p1: { HostName: 'grafana', DNSName: 'grafana.example.ts.net.', Online: true },
        },
    });

    it('caches within TTL across info and peers, refreshes on expiry/clock-step/bypass, and deduplicates concurrent calls', async () => {
        let nowMs = 1_000;
        const runTailscale = vi.fn(async () => sampleStdout);
        const interfaces = { br0: [makeV4('192.168.1.10')] };
        const opts = () => ({ runTailscale, interfaces, isInterfaceUp: () => true, now: () => nowMs });

        // Concurrent cold calls share one in-flight execution
        const [first, peers] = await Promise.all([detectHostNetworkInfo(opts()), getHostTailscalePeers(opts())]);
        expect(runTailscale).toHaveBeenCalledTimes(1);
        expect(first).toEqual({
            tailscale_enabled: '1',
            tailscale_host_fqdn: 'tower.example.ts.net',
            tailscale_host_ip: '100.64.0.10',
            tailscale_magicdns: 'example.ts.net',
            server_lan_ip: '192.168.1.10',
        });
        expect(peers.get('grafana')?.dnsName).toBe('grafana.example.ts.net');

        // Still cached at TTL - 1ms
        nowMs = 1_000 + HOST_CACHE_TTL_MS - 1;
        await detectHostNetworkInfo(opts());
        expect(runTailscale).toHaveBeenCalledTimes(1);

        // Expires at TTL
        nowMs = 1_000 + HOST_CACHE_TTL_MS;
        await detectHostNetworkInfo(opts());
        expect(runTailscale).toHaveBeenCalledTimes(2);

        // Negative clock step forces refresh
        nowMs = 500;
        await detectHostNetworkInfo(opts());
        expect(runTailscale).toHaveBeenCalledTimes(3);

        // bypassCache forces refresh
        await detectHostNetworkInfo({ ...opts(), bypassCache: true });
        expect(runTailscale).toHaveBeenCalledTimes(4);
    });

    it('returns server_lan_ip with tailscale_enabled=0 when tailscale command returns null', async () => {
        const info = await detectHostNetworkInfo({
            runTailscale: async () => null,
            interfaces: { eth0: [makeV4('10.0.0.12')] },
            isInterfaceUp: () => true,
        });

        expect(info).toEqual({
            tailscale_enabled: '0',
            tailscale_host_fqdn: '',
            tailscale_host_ip: '',
            tailscale_magicdns: '',
            server_lan_ip: '10.0.0.12',
        });
    });
});

describe('resolveContainerTailscale & matchHostPeer', () => {
    it('matches peer case-insensitively by the explicit hostname label only', async () => {
        const peers = new Map([
            ['grafana', { dnsName: 'grafana.example.ts.net', magicDnsEnabled: true, online: true }],
            ['sonarr', { dnsName: 'sonarr.example.ts.net', magicDnsEnabled: true, online: true }],
        ]);
        const loadHostPeers = vi.fn(async () => peers);

        expect(matchHostPeer({ 'net.unraid.docker.tailscale.hostname': ' Grafana ' }, peers)).toEqual({
            dnsName: 'grafana.example.ts.net',
            magicDnsEnabled: true,
            online: true,
        });
        expect(matchHostPeer({}, peers)).toBeNull();
        expect(matchHostPeer({ 'net.unraid.docker.tailscale.hostname': '  ' }, peers)).toBeNull();

        // Cache hit suppresses loader
        const validCache = {
            valid: true,
            map: new Map([['grafana', { dnsName: 'cached.example.ts.net', magicDnsEnabled: true, online: true }]]),
        };
        expect((await resolveContainerTailscale('grafana', {}, validCache, loadHostPeers))?.dnsName).toBe(
            'cached.example.ts.net'
        );
        expect(loadHostPeers).not.toHaveBeenCalled();

        // Invalid cache + webui label without a hostname label must not match a
        // tailnet peer that merely shares the container's name.
        const invalidCache = { valid: false, map: new Map() };
        const matched = await resolveContainerTailscale(
            'sonarr',
            { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/' },
            invalidCache,
            loadHostPeers
        );
        expect(matched).toBeNull();
        expect(loadHostPeers).not.toHaveBeenCalled();
    });

    it('rejects DNS names that are not hostnames', () => {
        for (const bad of ['evil@host.example', 'a/b.ts.net', 'host:8080', 'with space.ts.net', '-bad.ts.net', '', 'plex.ts.net\n', 'a..b.ts.net']) {
            expect(isValidDnsHostname(bad)).toBe(false);
        }
        for (const good of ['plex.example.ts.net', 'xn--bcher-kva.tail1234.ts.net', '1password.tail-scale.ts.net', '123']) {
            expect(isValidDnsHostname(good)).toBe(true);
        }

        const cache = parseContainerCacheJson(
            JSON.stringify({ containers: { x: { data: { Self: { DNSName: 'evil@host.example.' } } } } })
        );
        expect(cache.map.get('x')?.dnsName).toBeNull();

        const host = parseHostStatusJson(
            JSON.stringify({
                BackendState: 'Running',
                Peer: { p: { HostName: 'x', DNSName: 'x/evil.ts.net.' } },
            })
        );
        expect(host.peers.get('x')?.dnsName).toBeNull();

        const newline = parseHostStatusJson(
            JSON.stringify({ BackendState: 'Running', Peer: { p: { HostName: 'x', DNSName: 'plex.ts.net\n.' } } })
        );
        expect(newline.peers.get('x')?.dnsName).toBeNull();

        // The host's own name replaces [IP] in every link, so it is checked too.
        const self = parseHostStatusJson(
            JSON.stringify({
                BackendState: 'Running',
                Self: { DNSName: 'evil@attacker.example.', TailscaleIPs: ['100.64.0.1'] },
                MagicDNSSuffix: 'evil/x',
                CurrentTailnet: { MagicDNSEnabled: true },
            })
        );
        expect(self.hostFqdn).toBe('');
        expect(self.magicDns).toBe('');
        expect(self.hostIp).toBe('100.64.0.1');
    });
});
