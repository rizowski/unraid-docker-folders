import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  containerPortProblem,
  isRunningContainer,
  containerStatus,
  containerEditUrl,
  containerExitCode,
  containerWebuiDisabledTitle,
  containerWebuiUrl,
  isAliveContainer,
  isCrashedContainer,
  isShownWhenHidingStopped,
  networkOwnerOf,
  openContainerTerminal,
  parseNonTailscaleWebuiHost,
  resolveLocalWebuiUrl,
  resolveTailscaleWebuiUrl,
} from '../containerDisplay';
import { makeContainer } from '@/test/fixtures';

describe('containerStatus', () => {
  it('marks a healthy running container as success', () => {
    expect(containerStatus({ state: 'running', status: 'Up 2 hours (healthy)' }, true)).toEqual({
      halo: 'status-halo-success',
      tooltip: 'Running (healthy)',
      crashed: false,
    });
  });

  it('marks a running container with no health check as info', () => {
    expect(containerStatus({ state: 'running', status: 'Up 2 hours' }, true).halo).toBe('status-halo-info');
  });

  it('ignores health when the setting is off', () => {
    expect(containerStatus({ state: 'running', status: 'Up 2 hours' }, false)).toEqual({
      halo: 'status-halo-success',
      tooltip: 'Running',
      crashed: false,
    });
  });

  it.each([
    ['paused', 'status-halo-warning', 'Paused'],
    ['exited', 'status-halo-error', 'Exited'],
    ['created', 'status-halo-muted', 'Created'],
  ])('maps %s', (state, halo, tooltip) => {
    expect(containerStatus({ state, status: '' }, true)).toEqual({ halo, tooltip, crashed: false });
  });
});

describe('exit codes', () => {
  it('reads the code from an exited or restarting status line', () => {
    expect(containerExitCode({ status: 'Exited (1) 12 hours ago' })).toBe(1);
    expect(containerExitCode({ status: 'Restarting (255) 5 seconds ago' })).toBe(255);
    expect(containerExitCode({ status: 'Up 2 hours' })).toBeNull();
    expect(containerExitCode({ status: '' })).toBeNull();
  });

  it.each([
    ['exited', 'Exited (1) 12 hours ago', true],
    ['restarting', 'Restarting (1) 5 seconds ago', true],
    ['exited', 'Exited (0) 2 days ago', false],
    ['exited', 'Exited (137) 2 days ago', false],
    ['exited', 'Exited (143) 2 days ago', false],
    ['exited', 'Exited (130) 2 days ago', false],
    ['exited', 'Exited (2) 2 days ago', true],
    ['restarting', 'Restarting (137) 3 seconds ago', true],
    ['restarting', 'Restarting (0) 3 seconds ago', true],
    ['dead', 'Dead', true],
    ['running', 'Up 2 hours', false],
    ['exited', '', false],
  ])('%s "%s" crashed: %s', (state, status, crashed) => {
    expect(isCrashedContainer({ state, status })).toBe(crashed);
  });

  it('keeps crashed containers in view while hiding stopped ones', () => {
    expect(isShownWhenHidingStopped({ state: 'running', status: 'Up 2 hours' })).toBe(true);
    expect(isShownWhenHidingStopped({ state: 'exited', status: 'Exited (1) 12 hours ago' })).toBe(true);
    expect(isShownWhenHidingStopped({ state: 'exited', status: 'Exited (0) 2 days ago' })).toBe(false);
    expect(isShownWhenHidingStopped(undefined)).toBe(false);
  });

  it('tells a kill for memory from a timed-out stop, both exit 137', () => {
    const status = 'Exited (137) 1 hour ago';
    expect(isCrashedContainer({ state: 'exited', status, oomKilled: false })).toBe(false);
    expect(containerStatus({ state: 'exited', status, oomKilled: true }, true)).toEqual({
      halo: 'status-halo-error',
      tooltip: 'Crashed (out of memory)',
      crashed: true,
    });
    expect(containerStatus({ state: 'restarting', status: 'Restarting (137) 5 seconds ago', oomKilled: true }, true).tooltip).toBe(
      'Crashing, restarting (out of memory)',
    );
  });

  it('marks a running container whose process exited as crashed', () => {
    const ghost = { state: 'running', status: 'Up 19 hours', processExited: true };
    expect(isCrashedContainer(ghost)).toBe(true);
    expect(isRunningContainer(ghost)).toBe(false);
    expect(isRunningContainer({ state: 'running' })).toBe(true);
    expect(containerStatus(ghost, true)).toEqual({
      halo: 'status-halo-error',
      tooltip: 'Crashed, though Docker still lists it as running',
      crashed: true,
    });
  });

  it('warns about a running container whose ports went dark', () => {
    expect(containerPortProblem({ state: 'running', closedPorts: [5432] })).toBe('nothing listens on port 5432');
    expect(containerPortProblem({ state: 'exited', closedPorts: [5432] })).toBeNull();
    expect(containerPortProblem({ state: 'running', closedPorts: [80, 443], unpublishedPorts: [8080] })).toBe(
      'nothing listens on ports 80, 443; host port 8080 not published',
    );
    expect(containerPortProblem({ state: 'running', closedPorts: [], unpublishedPorts: [] })).toBeNull();
    expect(containerStatus({ state: 'running', status: 'Up 2 hours', unpublishedPorts: [5432] }, true)).toEqual({
      halo: 'status-halo-warning',
      tooltip: 'Running, but host port 5432 not published',
      crashed: false,
    });
  });

  it('marks a dead container as crashed, with no code', () => {
    expect(containerStatus({ state: 'dead', status: 'Dead' }, true)).toEqual({ halo: 'status-halo-error', tooltip: 'Dead', crashed: true });
  });

  it('says crashed, with the code, in the tooltip', () => {
    expect(containerStatus({ state: 'exited', status: 'Exited (1) 12 hours ago' }, true)).toEqual({
      halo: 'status-halo-error',
      tooltip: 'Crashed (exit code 1)',
      crashed: true,
    });
    expect(containerStatus({ state: 'restarting', status: 'Restarting (1) 5 seconds ago' }, true)).toEqual({
      halo: 'status-halo-error',
      tooltip: 'Crashing, restarting (exit code 1)',
      crashed: true,
    });
    expect(containerStatus({ state: 'exited', status: 'Exited (0) 2 days ago' }, true)).toEqual({
      halo: 'status-halo-error',
      tooltip: 'Exited',
      crashed: false,
    });
  });
});

describe('containerEditUrl', () => {
  it('points a dockerman container at its user template', () => {
    expect(containerEditUrl({ managed: 'dockerman', name: 'plex' })).toBe(
      '/Docker/UpdateContainer?xmlTemplate=edit:/boot/config/plugins/dockerMan/templates-user/my-plex.xml',
    );
  });

  it('returns null for an unmanaged container', () => {
    expect(containerEditUrl({ managed: null, name: 'plex' })).toBeNull();
  });
});

describe('containerWebuiUrl', () => {
  it('fills in the host and the mapped public port', () => {
    const ports = [{ PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }];
    expect(containerWebuiUrl({ webui: 'http://[IP]:[PORT:80]/web', ports } as never)).toBe(
      `http://${window.location.hostname}:8080/web`,
    );
  });

  it('keeps the private port when nothing maps it', () => {
    expect(containerWebuiUrl({ webui: 'http://[IP]:[PORT:32400]/', ports: [] })).toBe(`http://${window.location.hostname}:32400/`);
  });

  it('returns null without a WebUI template', () => {
    expect(containerWebuiUrl({ webui: null, ports: [] })).toBeNull();
  });

  it('resolves Tailscale Serve/Funnel URLs when useTailscaleWebui is enabled', () => {
    const serveContainer = {
      webui: 'http://[IP]:[PORT:3000]/dash',
      ports: [{ IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 3000, Type: 'tcp' }],
      labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/dash' },
      tailscale: { dnsName: 'grafana.tailnet.ts.net.', magicDnsEnabled: true, online: true },
    };

    expect(resolveTailscaleWebuiUrl(serveContainer)).toBe('https://grafana.tailnet.ts.net/dash');
    expect(containerWebuiUrl(serveContainer, { useTailscaleWebui: true })).toBe(
      'https://grafana.tailnet.ts.net/dash',
    );
    expect(containerWebuiUrl(serveContainer, { useTailscaleWebui: false })).toBe(
      `http://${window.location.hostname}:3000/dash`,
    );
  });

  it('keeps the normal WebUI as the primary link while the Tailscale node is offline', () => {
    const base = {
      webui: 'http://[IP]:[PORT:3000]/dash',
      ports: [{ IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 3000, Type: 'tcp' }],
      labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/dash' },
    };
    const opts = { useTailscaleWebui: true };
    const offline = { ...base, tailscale: { dnsName: 'grafana.tailnet.ts.net', magicDnsEnabled: true, online: false } };
    expect(containerWebuiUrl(offline, opts)).toBe(`http://${window.location.hostname}:3000/dash`);
    // The Tailscale URL itself is still resolvable for the menu item.
    expect(resolveTailscaleWebuiUrl(offline)).toBe('https://grafana.tailnet.ts.net/dash');
    // Unknown status (null) still counts as usable.
    const unknown = { ...base, tailscale: { dnsName: 'grafana.tailnet.ts.net', magicDnsEnabled: true, online: null } };
    expect(containerWebuiUrl(unknown, opts)).toBe('https://grafana.tailnet.ts.net/dash');
  });

  it('rejects Tailscale DNS names that are not hostnames', () => {
    for (const dnsName of ['evil@host.example', 'a/b.ts.net', 'host:8080', 'with space.ts.net', '-bad.ts.net']) {
      expect(
        resolveTailscaleWebuiUrl({
          webui: 'http://[IP]:80/',
          ports: [],
          labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/' },
          tailscale: { dnsName, magicDnsEnabled: true, online: true },
        }),
      ).toBeNull();
    }
    // Valid MagicDNS names: trailing dot, punycode, leading digits.
    for (const [dnsName, host] of [
      ['plex.tail1234.ts.net.', 'plex.tail1234.ts.net'],
      ['xn--bcher-kva.tail1234.ts.net', 'xn--bcher-kva.tail1234.ts.net'],
      ['1password.tail-scale.ts.net', '1password.tail-scale.ts.net'],
    ]) {
      expect(
        resolveTailscaleWebuiUrl({
          webui: 'http://[IP]:80/',
          ports: [],
          labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/' },
          tailscale: { dnsName, magicDnsEnabled: true, online: true },
        }),
      ).toBe(`https://${host}/`);
    }
  });

  it('substitutes [IP] and [PORT:n] -> 443 in Serve/Funnel templates', () => {
    const serveContainer = {
      webui: 'http://[IP]:[PORT:8080]/',
      ports: [{ IP: '0.0.0.0', PrivatePort: 8080, PublicPort: 9090, Type: 'tcp' }],
      labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]:[PORT:8080]/?host=[IP]' },
      tailscale: { dnsName: 'app.tailnet.ts.net', magicDnsEnabled: true, online: true },
    };
    expect(resolveTailscaleWebuiUrl(serveContainer)).toBe('https://app.tailnet.ts.net:443/?host=app.tailnet.ts.net');

    // Trims surrounding whitespace on the Tailscale WebUI label and ignores whitespace-only webui.
    expect(
      resolveTailscaleWebuiUrl({
        ...serveContainer,
        labels: { 'net.unraid.docker.tailscale.webui': '  https://[hostname][magicdns]/app  ' },
      }),
    ).toBe('https://app.tailnet.ts.net/app');
    expect(resolveTailscaleWebuiUrl({ ...serveContainer, webui: '   ' })).toBeNull();
  });

  it('ignores [noserve] containers so they fall through to nonTailscaleHost', () => {
    const noServeContainer = {
      webui: 'http://[IP]:[PORT:8080]/',
      ports: [{ IP: '0.0.0.0', PrivatePort: 8080, PublicPort: 8080, Type: 'tcp' }],
      labels: { 'net.unraid.docker.tailscale.webui': 'http://[noserve]:8080/' },
      tailscale: { dnsName: 'app.tailnet.ts.net', magicDnsEnabled: true, online: true },
    };

    expect(resolveTailscaleWebuiUrl(noServeContainer)).toBeNull();
    expect(
      containerWebuiUrl(noServeContainer, {
        useTailscaleWebui: true,
        nonTailscaleHost: 'tailscale',
        tailscaleHost: 'tower.tailnet.ts.net',
      }),
    ).toBe('http://tower.tailnet.ts.net:8080/');
  });

  it('falls back to local WebUI when MagicDNS is disabled or dnsName is empty', () => {
    const base = {
      webui: 'http://[IP]:[PORT:3000]/',
      ports: [{ IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 3000, Type: 'tcp' }],
      labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/' },
    };

    expect(
      containerWebuiUrl(
        { ...base, tailscale: { dnsName: '', magicDnsEnabled: true, online: false } },
        { useTailscaleWebui: true, nonTailscaleHost: 'lan', lanIp: '192.168.1.10' },
      ),
    ).toBe('http://192.168.1.10:3000/');

    expect(
      containerWebuiUrl(
        { ...base, tailscale: { dnsName: 'app.tailnet.ts.net', magicDnsEnabled: false, online: true } },
        { useTailscaleWebui: true, nonTailscaleHost: 'lan', lanIp: '192.168.1.10' },
      ),
    ).toBe('http://192.168.1.10:3000/');
  });

  it('routes non-Serve containers through tailscale, lan, or auto host', () => {
    const container = {
      webui: 'http://[IP]:[PORT:80]/admin',
      ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }],
    };

    expect(
      resolveLocalWebuiUrl(container, { nonTailscaleHost: 'tailscale', tailscaleHost: 'tower.tailnet.ts.net' }),
    ).toBe('http://tower.tailnet.ts.net:8080/admin');

    expect(resolveLocalWebuiUrl(container, { nonTailscaleHost: 'lan', lanIp: '192.168.1.10' })).toBe(
      'http://192.168.1.10:8080/admin',
    );

    expect(resolveLocalWebuiUrl(container, { nonTailscaleHost: 'auto', lanIp: '192.168.1.10' })).toBe(
      `http://${window.location.hostname}:8080/admin`,
    );

    // Falls back to window.location.hostname when the requested host is unavailable.
    expect(resolveLocalWebuiUrl(container, { nonTailscaleHost: 'tailscale', tailscaleHost: null })).toBe(
      `http://${window.location.hostname}:8080/admin`,
    );
  });

  it('default path (no options, setting off): macvlan/ipvlan containers link to their own IP, every [IP] is replaced, the container port is kept', () => {
    for (const networkDriver of ['macvlan', 'ipvlan'] as const) {
      const container = {
        webui: 'http://[IP]:[PORT:80]/?self=[IP]',
        ports: [
          { IP: '', PrivatePort: 80, PublicPort: 0, Type: 'tcp' },
          { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 5353, Type: 'udp' },
          { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8081, Type: 'tcp' },
        ],
        networkMode: 'br0',
        networkDriver,
        networkSettings: { br0: { IPAddress: '192.168.1.53' } },
      };
      expect(containerWebuiUrl(container)).toBe('http://192.168.1.53:80/?self=192.168.1.53');
    }
    // On a bridge the published TCP port wins.
    expect(
      containerWebuiUrl({
        webui: 'http://[IP]:[PORT:80]/',
        ports: [
          { IP: '', PrivatePort: 80, PublicPort: 0, Type: 'tcp' },
          { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 5353, Type: 'udp' },
          { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8081, Type: 'tcp' },
        ],
        networkMode: 'bridge',
        networkDriver: 'bridge',
      }),
    ).toBe(`http://${window.location.hostname}:8081/`);
    // Non-http(s) templates show no link.
    expect(containerWebuiUrl({ webui: 'ftp://[IP]:21/', ports: [] })).toBeNull();
  });

  it('preserves dedicated L2 (macvlan/ipvlan) container IP, does not misclassify custom bridges, and keeps container: sidecar WebUIs', () => {
    for (const networkDriver of ['macvlan', 'ipvlan'] as const) {
      const br0Container = {
        webui: 'http://[IP]:[PORT:53]/admin',
        ports: [{ IP: '', PrivatePort: 53, PublicPort: 0, Type: 'tcp' }],
        networkMode: 'br0',
        networkDriver,
        networkSettings: { br0: { IPAddress: '192.168.1.53' } },
      };
      expect(
        resolveLocalWebuiUrl(br0Container, { nonTailscaleHost: 'tailscale', tailscaleHost: 'tower.tailnet.ts.net' }),
      ).toBe('http://192.168.1.53:53/admin');
    }

    // User-created custom Docker bridge with no published host ports uses internal NAT IP;
    // it must NOT be treated as a dedicated L2 IP.
    const customBridge = {
      webui: 'http://[IP]:[PORT:8080]/',
      ports: [{ IP: '', PrivatePort: 8080, PublicPort: 0, Type: 'tcp' }],
      networkMode: 'proxynet',
      networkDriver: 'bridge',
      networkSettings: { proxynet: { IPAddress: '172.18.0.5' } },
    };
    expect(
      resolveLocalWebuiUrl(customBridge, { nonTailscaleHost: 'tailscale', tailscaleHost: 'tower.tailnet.ts.net' }),
    ).toBe('http://tower.tailnet.ts.net:8080/');

    // VPN sidecar (container:gluetun) preserves both templated and literal WebUI URLs
    expect(
      resolveLocalWebuiUrl(
        { webui: 'http://[IP]:[PORT:8080]/', ports: [], networkMode: 'container:gluetun', networkDriver: '' },
        { nonTailscaleHost: 'lan', lanIp: '192.168.1.10' },
      ),
    ).toBe('http://192.168.1.10:8080/');

    expect(
      resolveLocalWebuiUrl(
        { webui: 'https://qbit.example.com/', ports: [], networkMode: 'container:gluetun', networkDriver: '' },
        { nonTailscaleHost: 'lan', lanIp: '192.168.1.10' },
      ),
    ).toBe('https://qbit.example.com/');
  });

  it('keeps the container port on a dedicated IP when a second bridge network publishes it', () => {
    const container = {
      webui: 'http://[IP]:[PORT:80]/',
      ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 18474, Type: 'tcp' }],
      networkMode: 'br0',
      networkDriver: 'macvlan',
      networkSettings: { proxynet: { IPAddress: '172.18.0.2' }, br0: { IPAddress: '192.0.2.52' } },
    };
    expect(resolveLocalWebuiUrl(container)).toBe('http://192.0.2.52:80/');
    // The same when the template spells the container's IP out.
    expect(resolveLocalWebuiUrl({ ...container, webui: 'http://192.0.2.52:[PORT:80]/' })).toBe('http://192.0.2.52:80/');
    // A template that names the server instead needs the port published there.
    expect(resolveLocalWebuiUrl({ ...container, webui: 'http://server.example.com:[PORT:80]/' })).toBe(
      'http://server.example.com:18474/',
    );
  });

  it("uses the network owner's address and ports for a container that joins its network", () => {
    const app = { webui: 'http://[IP]:[PORT:80]/', ports: [], networkMode: 'container:id-vpn', networkDriver: '' };

    const vpnOnBr0 = {
      ports: [],
      networkMode: 'br0',
      networkDriver: 'ipvlan',
      networkSettings: { br0: { IPAddress: '192.0.2.50' } },
    };
    expect(resolveLocalWebuiUrl(app, { networkOwner: vpnOnBr0 })).toBe('http://192.0.2.50:80/');

    const vpnOnBridge = {
      ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 18475, Type: 'tcp' }],
      networkMode: 'bridge',
      networkDriver: 'bridge',
      networkSettings: { bridge: { IPAddress: '172.17.0.3' } },
    };
    expect(resolveLocalWebuiUrl(app, { networkOwner: vpnOnBridge, nonTailscaleHost: 'lan', lanIp: '192.0.2.10' })).toBe(
      'http://192.0.2.10:18475/',
    );
    // Without a known owner the link still falls back to the server.
    expect(resolveLocalWebuiUrl(app, { networkOwner: null })).toBe(`http://${window.location.hostname}:80/`);
  });

  it('finds the container that owns a joined network by id or name, through a chain, and never loops', () => {
    const vpn = makeContainer({ id: 'id-vpn', name: 'vpn', networkMode: 'br0' });
    const byId = makeContainer({ id: 'id-a', name: 'a', networkMode: 'container:id-vpn' });
    const byName = makeContainer({ id: 'id-b', name: 'b', networkMode: 'container:vpn' });
    const chained = makeContainer({ id: 'id-c', name: 'c', networkMode: 'container:id-a' });
    const orphan = makeContainer({ id: 'id-d', name: 'd', networkMode: 'container:gone' });
    const loopA = makeContainer({ id: 'id-e', name: 'e', networkMode: 'container:id-f' });
    const loopB = makeContainer({ id: 'id-f', name: 'f', networkMode: 'container:id-e' });
    const all = [vpn, byId, byName, chained, orphan, loopA, loopB];

    expect(networkOwnerOf(byId, all)).toBe(vpn);
    expect(networkOwnerOf(byName, all)).toBe(vpn);
    expect(networkOwnerOf(chained, all)).toBe(vpn);
    expect(networkOwnerOf(vpn, all)).toBeNull();
    expect(networkOwnerOf(orphan, all)).toBeNull();
    expect(networkOwnerOf(loopA, all)).toBeNull();
  });

  it('rejects unsafe URL schemes, incomplete Tailscale placeholders, and missing webui', () => {
    expect(resolveLocalWebuiUrl({ webui: 'javascript:alert(1)', ports: [] })).toBeNull();
    expect(resolveLocalWebuiUrl({ webui: 'data:text/html,<h1>x</h1>', ports: [] })).toBeNull();
    expect(resolveLocalWebuiUrl({ webui: '[IP]:8080', ports: [] })).toBeNull();

    const validTs = { dnsName: 'app.tailnet.ts.net', magicDnsEnabled: true, online: true };
    expect(
      resolveTailscaleWebuiUrl({
        webui: 'http://[IP]:8080/',
        ports: [],
        labels: { 'net.unraid.docker.tailscale.webui': 'javascript:void(0)//[hostname][magicdns]' },
        tailscale: validTs,
      }),
    ).toBeNull();

    expect(
      resolveTailscaleWebuiUrl({
        webui: 'http://[IP]:8080/',
        ports: [],
        labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname]:8443/' },
        tailscale: validTs,
      }),
    ).toBeNull();

    expect(
      resolveTailscaleWebuiUrl({
        webui: null,
        ports: [],
        labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/' },
        tailscale: validTs,
      }),
    ).toBeNull();
  });

  it('brackets bare IPv6 hosts and prefers published TCP port over unpublished entries', () => {
    expect(
      resolveLocalWebuiUrl(
        { webui: 'http://[IP]:[PORT:8080]/', ports: [] },
        { nonTailscaleHost: 'tailscale', tailscaleHost: 'fd7a:115c:a1e0::1' },
      ),
    ).toBe('http://[fd7a:115c:a1e0::1]:8080/');

    // Unpublished port sorted first (as withStableOrder does) must not mask published TCP port
    const ports = [
      { IP: '', PrivatePort: 80, PublicPort: 0, Type: 'tcp' },
      { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8081, Type: 'udp' },
      { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' },
    ];
    expect(resolveLocalWebuiUrl({ webui: 'http://[IP]:[PORT:80]/', ports }, { nonTailscaleHost: 'lan', lanIp: '192.168.1.10' })).toBe(
      'http://192.168.1.10:8080/',
    );

    // Falls back to window.location.hostname when lanIp is blank/whitespace
    expect(resolveLocalWebuiUrl({ webui: 'http://[IP]:8080/', ports: [] }, { nonTailscaleHost: 'lan', lanIp: '   ' })).toBe(
      `http://${window.location.hostname}:8080/`,
    );
  });

  it('computes disabled WebUI tooltip for stopped vs unconfigured containers', () => {
    expect(containerWebuiDisabledTitle({ name: 'radarr', webui: 'http://[IP]:7878', ports: [] })).toBe(
      'radarr is not running, so its WebUI is unavailable.',
    );
    expect(containerWebuiDisabledTitle({ name: 'postgres', webui: null, ports: [] })).toContain('No WebUI configured');
    // Configured, but not a link a browser can open.
    const invalid = containerWebuiDisabledTitle({ name: 'app', webui: '192.0.2.50:8080', ports: [] });
    expect(invalid).toContain('http://');
    expect(invalid).not.toContain('No WebUI configured');
  });

  it('parses nonTailscaleWebuiHost values safely', () => {
    expect(parseNonTailscaleWebuiHost('tailscale')).toBe('tailscale');
    expect(parseNonTailscaleWebuiHost('lan')).toBe('lan');
    expect(parseNonTailscaleWebuiHost('auto')).toBe('auto');
    expect(parseNonTailscaleWebuiHost('bogus')).toBe('auto');
    expect(parseNonTailscaleWebuiHost(undefined)).toBe('auto');
  });
});

describe('isAliveContainer', () => {
  it.each([
    ['running', true],
    ['paused', true],
    ['exited', false],
    ['created', false],
  ])('%s is %s', (state, alive) => {
    expect(isAliveContainer({ state })).toBe(alive);
  });

  it('treats a missing container as not alive', () => {
    expect(isAliveContainer(undefined)).toBe(false);
  });
});

describe('openContainerTerminal', () => {
  afterEach(() => vi.restoreAllMocks());

  it('falls back to the log terminal URL without a parent openTerminal', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    openContainerTerminal('my app', 'logs');
    expect(open).toHaveBeenCalledWith('/logterminal/my%20app.log/', '_blank');
  });
});
