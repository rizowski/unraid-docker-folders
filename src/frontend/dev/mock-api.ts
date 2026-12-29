/**
 * Mock API middleware for Vite dev server.
 *
 * Provides fake container and folder data so the UI can be tested
 * locally without a running Unraid server.
 *
 * Usage: MOCK_API=1 yarn dev
 */

import type { Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// --- Mock data ---

let nextFolderId = 5;

/** Security findings the user accepted. Lives in memory, like everything here. */
let securityDismissals: Array<{ container_name: string; finding_type: string }> = [];

const containers = [
  {
    id: 'abc123def456', name: 'plex', image: 'linuxserver/plex:latest', state: 'running',
    status: 'Up 3 days (healthy)', icon: null, managed: 'dockerman', webui: 'http://[IP]:[PORT:32400]/',
    created: Date.now() / 1000 - 259200,
    ports: [{ IP: '0.0.0.0', PrivatePort: 32400, PublicPort: 32400, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 32400, containerPort: 32400, type: 'tcp' }],
    // Security advisor fixture: privileged (hardware transcoding is the usual
    // excuse) plus a writable mount of the whole /mnt/user share root.
    privileged: true,
    // Security advisor fixture, part two: plex writes /mnt/user/media under
    // group 100 while sabnzbd writes a folder inside it under group 1000. The
    // nested path and the differing group are what the shared-folder check
    // exists for.
    puid: '99', pgid: '100',
    mounts: [
      { Source: '/mnt/user/appdata/plex', Destination: '/config', Type: 'bind', RW: true },
      { Source: '/mnt/user', Destination: '/media', Type: 'bind', RW: true },
      { Source: '/mnt/user/media', Destination: '/media/library', Type: 'bind', RW: true },
    ],
    networkSettings: { bridge: { IPAddress: '172.17.0.2' } },
    labels: { 'net.unraid.docker.support': 'https://forums.unraid.net/topic/40463-support-linuxserverio-plex-media-server/' },
  },
  {
    id: 'bcd234efg567', name: 'postgres', image: 'postgres:16-alpine', state: 'running',
    status: 'Up 3 days (healthy)', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 259200,
    ports: [{ IP: '0.0.0.0', PrivatePort: 5432, PublicPort: 5432, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 5432, containerPort: 5432, type: 'tcp' }],
    mounts: [
      { Source: '/mnt/user/appdata/postgres', Destination: '/var/lib/postgresql/data', Type: 'bind', RW: true },
      { Source: '/mnt/user/appdata/postgres-config', Destination: '/config', Type: 'bind', RW: true },
      { Source: '/mnt/user/backups', Destination: '/backups', Type: 'bind', RW: false },
      { Source: '/mnt/user/appdata/postgres-logs', Destination: '/logs', Type: 'bind', RW: true },
    ],
    networkSettings: { bridge: { IPAddress: '172.17.0.3' } },
    labels: { 'com.docker.compose.project': 'db-stack' },
  },
  {
    id: 'cde345fgh678', name: 'valkey', image: 'valkey/valkey:8-alpine', state: 'running',
    status: 'Up 3 days', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 259200,
    ports: [{ IP: '0.0.0.0', PrivatePort: 6379, PublicPort: 6380, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 6380, containerPort: 6379, type: 'tcp' }],
    mounts: [
      { Source: '/mnt/user/appdata/valkey', Destination: '/data', Type: 'bind', RW: true },
    ],
    networkSettings: { bridge: { IPAddress: '172.17.0.4' } },
    labels: { 'com.docker.compose.project': 'db-stack' },
  },
  {
    id: 'def456ghi789', name: 'sabnzbd', image: 'lscr.io/linuxserver/sabnzbd:latest', state: 'running',
    status: 'Up 2 days', icon: null, managed: 'dockerman', webui: 'http://[IP]:[PORT:8080]/',
    created: Date.now() / 1000 - 172800,
    ports: [{ IP: '0.0.0.0', PrivatePort: 8080, PublicPort: 8080, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 8080, containerPort: 8080, type: 'tcp' }],
    puid: '1000', pgid: '1000',
    mounts: [
      { Source: '/mnt/user/appdata/sabnzbd', Destination: '/config', Type: 'bind', RW: true },
      { Source: '/mnt/user/media/downloads', Destination: '/downloads', Type: 'bind', RW: true },
    ],
    networkSettings: { bridge: { IPAddress: '172.17.0.5' } },
    labels: {},
  },
  {
    id: 'efg567hij890', name: 'nginx-proxy', image: 'jwilder/nginx-proxy:latest', state: 'running',
    status: 'Up 5 days', icon: null, managed: 'dockerman', webui: null,
    created: Date.now() / 1000 - 432000,
    ports: [
      { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 80, Type: 'tcp' },
      { IP: '0.0.0.0', PrivatePort: 443, PublicPort: 443, Type: 'tcp' },
    ],
    hostPorts: [
      { hostIp: '0.0.0.0', hostPort: 80, containerPort: 80, type: 'tcp' },
      { hostIp: '0.0.0.0', hostPort: 443, containerPort: 443, type: 'tcp' },
    ],
    // Security advisor fixture: the docker socket, plus SYS_ADMIN to put a
    // container in the critical capability tier.
    capAdd: ['SYS_ADMIN'],
    mounts: [{ Source: '/var/run/docker.sock', Destination: '/tmp/docker.sock', Type: 'bind', RW: true }],
    networkSettings: { bridge: { IPAddress: '172.17.0.6' } },
    labels: {},
  },
  {
    id: 'fgh678ijk901', name: 'mariadb', image: 'linuxserver/mariadb:latest', state: 'running',
    status: 'Up 5 days (healthy)', icon: null, managed: 'dockerman', webui: null,
    created: Date.now() / 1000 - 432000,
    ports: [{ IP: '0.0.0.0', PrivatePort: 3306, PublicPort: 3306, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 3306, containerPort: 3306, type: 'tcp' }],
    // Security advisor fixture: one added capability, the warning tier, and a
    // template that pins the container to root. The image asks for no user, so
    // the uid 0 here came from outside the image and is a real finding.
    capAdd: ['NET_ADMIN'],
    user: '0',
    imageUser: '',
    mounts: [{ Source: '/mnt/user/appdata/mariadb', Destination: '/config', Type: 'bind', RW: true }],
    networkSettings: { bridge: { IPAddress: '172.17.0.7' } },
    labels: { 'com.docker.compose.project': 'db-stack' },
  },
  {
    id: 'ghi789jkl012', name: 'redis', image: 'redis:7-alpine', state: 'exited',
    status: 'Exited (0) 2 hours ago', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 86400,
    ports: [{ IP: '', PrivatePort: 6379, Type: 'tcp' }],
    // Configured for host 6379, but the running valkey uses 6380 — no conflict.
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 6379, containerPort: 6379, type: 'tcp' }],
    mounts: [],
    networkSettings: {},
    labels: { 'com.docker.compose.project': 'db-stack' },
  },
  {
    id: 'hij890klm123', name: 'minecraft', image: 'itzg/minecraft-server:latest', state: 'exited',
    status: 'Exited (0) 1 day ago', icon: null, managed: 'dockerman', webui: null,
    created: Date.now() / 1000 - 604800,
    ports: [{ IP: '0.0.0.0', PrivatePort: 25565, PublicPort: 25565, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 25565, containerPort: 25565, type: 'tcp' }],
    mounts: [{ Source: '/mnt/user/appdata/minecraft', Destination: '/data', Type: 'bind', RW: true }],
    networkSettings: {},
    labels: {},
  },
  {
    id: 'ijk901lmn234', name: 'homeassistant', image: 'ghcr.io/home-assistant/home-assistant:stable', state: 'running',
    status: 'Up 1 day', icon: null, managed: 'dockerman', webui: 'http://[IP]:[PORT:8123]/',
    created: Date.now() / 1000 - 86400,
    // Security advisor fixture: real host networking, so no port bindings at
    // all. 8123 is free, but 3000 is held by grafana — the advisor has to
    // suggest 3001 for that one.
    networkMode: 'host',
    exposedPorts: ['8123/tcp', '3000/tcp', '5353/udp'],
    ports: [{ IP: '0.0.0.0', PrivatePort: 8123, Type: 'tcp' }],
    hostPorts: [],
    mounts: [{ Source: '/mnt/user/appdata/homeassistant', Destination: '/config', Type: 'bind', RW: true }],
    networkSettings: { host: { IPAddress: '' } },
    labels: { 'net.unraid.docker.support': 'https://forums.unraid.net/topic/98822-support-home-assistant/', 'net.unraid.docker.project': 'https://www.home-assistant.io/' },
  },
  {
    // Security advisor fixture: same group as monitoring below, but umask 022
    // leaves the files it writes read-only to that group.
    puid: '472', pgid: '100', umask: '022',
    id: 'jkl012mno345', name: 'grafana', image: 'grafana/grafana:latest', state: 'running',
    status: 'Up 4 days', icon: null, managed: 'dockerman', webui: 'http://[IP]:[PORT:3000]/',
    created: Date.now() / 1000 - 345600,
    ports: [{ IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 3000, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 3000, containerPort: 3000, type: 'tcp' }],
    mounts: [
      { Source: '/mnt/user/appdata/grafana', Destination: '/var/lib/grafana', Type: 'bind', RW: true },
      { Source: '/mnt/user/appdata/monitoring', Destination: '/shared', Type: 'bind', RW: true },
    ],
    networkSettings: { bridge: { IPAddress: '172.17.0.10' } },
    labels: {
      'net.unraid.docker.tailscale.hostname': 'grafana',
      'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/',
    },
    tailscale: {
      dnsName: 'grafana.tailnet.ts.net',
      magicDnsEnabled: true,
      online: true,
    },
  },
  {
    // The other half of the umask fixture: same group as grafana, different
    // user, so grafana's 0644 files are read-only to it.
    id: 'nop456qrs789', name: 'prometheus', image: 'quay.io/prometheus/prometheus:latest',
    state: 'running', status: 'Up 4 days', icon: null, managed: 'dockerman', webui: null,
    created: Date.now() / 1000 - 345600,
    puid: '65534', pgid: '100', umask: '022',
    ports: [{ IP: '0.0.0.0', PrivatePort: 9090, PublicPort: 9090, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 9090, containerPort: 9090, type: 'tcp' }],
    mounts: [{ Source: '/mnt/user/appdata/monitoring', Destination: '/shared', Type: 'bind', RW: true }],
    networkSettings: { bridge: { IPAddress: '172.17.0.14' } },
    labels: {},
  },
  {
    // The counterpart to mariadb above, and the reason imageUser exists. The
    // grafana/mimir image declares USER 0, so Docker reports uid 0 on every
    // container built from it, with nothing in the compose file saying so.
    // This must not raise a forced-root finding.
    id: 'qrs789tuv012', name: 'mimir', image: 'grafana/mimir:latest', state: 'running',
    status: 'Up 4 days', icon: null, managed: 'compose', webui: null,
    created: Date.now() / 1000 - 345600,
    user: '0',
    imageUser: '0',
    ports: [{ IP: '0.0.0.0', PrivatePort: 8080, PublicPort: 9009, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 9009, containerPort: 8080, type: 'tcp' }],
    mounts: [{ Source: '/mnt/user/appdata/mimir', Destination: '/data', Type: 'bind', RW: true }],
    networkSettings: { bridge: { IPAddress: '172.17.0.15' } },
    labels: { 'com.docker.compose.project': 'monitoring' },
  },
  {
    id: 'klm123nop456', name: 'caddy', image: 'caddy:2-alpine', state: 'running',
    status: 'Up 5 days', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 432000,
    ports: [
      { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8880, Type: 'tcp' },
      { IP: '0.0.0.0', PrivatePort: 443, PublicPort: 8443, Type: 'tcp' },
    ],
    hostPorts: [
      { hostIp: '0.0.0.0', hostPort: 8880, containerPort: 80, type: 'tcp' },
      { hostIp: '0.0.0.0', hostPort: 8443, containerPort: 443, type: 'tcp' },
    ],
    mounts: [
      { Source: '/mnt/user/appdata/caddy/Caddyfile', Destination: '/etc/caddy/Caddyfile', Type: 'bind', RW: true },
      { Source: '/mnt/user/appdata/caddy/data', Destination: '/data', Type: 'bind', RW: true },
    ],
    networkSettings: { bridge: { IPAddress: '172.17.0.11' } },
    labels: {},
  },

  // --- Port conflict demonstration scenarios ---
  // CONFLICT (wildcard vs wildcard): stopped, host 3000/tcp collides with the
  // running grafana above → "Port Conflict" badge.
  {
    id: 'lmn234opq567', name: 'grafana-canary', image: 'grafana/grafana:next', state: 'exited',
    status: 'Exited (0) 30 minutes ago', icon: null, managed: 'dockerman', webui: null,
    created: Date.now() / 1000 - 1800,
    ports: [{ IP: '', PrivatePort: 3000, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 3000, containerPort: 3000, type: 'tcp' }],
    mounts: [],
    networkSettings: {},
    labels: {},
  },
  // Running DNS resolver on 53/udp (and 8053/tcp for its web UI).
  {
    id: 'mno345pqr678', name: 'pihole', image: 'pihole/pihole:latest', state: 'running',
    status: 'Up 6 days', icon: null, managed: 'dockerman', webui: 'http://[IP]:[PORT:8053]/admin/',
    created: Date.now() / 1000 - 518400,
    ports: [
      { IP: '0.0.0.0', PrivatePort: 53, PublicPort: 53, Type: 'udp' },
      { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8053, Type: 'tcp' },
    ],
    hostPorts: [
      { hostIp: '0.0.0.0', hostPort: 53, containerPort: 53, type: 'udp' },
      { hostIp: '0.0.0.0', hostPort: 8053, containerPort: 80, type: 'tcp' },
    ],
    mounts: [{ Source: '/mnt/user/appdata/pihole', Destination: '/etc/pihole', Type: 'bind', RW: true }],
    networkSettings: { bridge: { IPAddress: '172.17.0.12' } },
    labels: {},
  },
  // NO CONFLICT (protocol differs): stopped, host 53/TCP — pihole only holds 53/UDP.
  {
    id: 'nop456qrs789', name: 'dnsmasq-old', image: 'jpillora/dnsmasq:latest', state: 'exited',
    status: 'Exited (0) 3 days ago', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 259200,
    ports: [{ IP: '', PrivatePort: 53, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 53, containerPort: 53, type: 'tcp' }],
    mounts: [],
    networkSettings: {},
    labels: {},
  },
  // CONFLICT (udp wildcard): stopped, host 53/UDP collides with running pihole.
  {
    id: 'opq567rst890', name: 'adguard-old', image: 'adguard/adguardhome:latest', state: 'exited',
    status: 'Exited (0) 4 days ago', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 345600,
    ports: [{ IP: '', PrivatePort: 53, Type: 'udp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 53, containerPort: 53, type: 'udp' }],
    mounts: [],
    networkSettings: {},
    labels: {},
  },
  // Running service bound to a SPECIFIC host IP on 9000/tcp.
  {
    id: 'pqr678stu901', name: 'web-a', image: 'nginx:alpine', state: 'running',
    status: 'Up 2 days', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 172800,
    ports: [{ IP: '192.168.1.10', PrivatePort: 80, PublicPort: 9000, Type: 'tcp' }],
    hostPorts: [{ hostIp: '192.168.1.10', hostPort: 9000, containerPort: 80, type: 'tcp' }],
    mounts: [],
    networkSettings: { bridge: { IPAddress: '172.17.0.13' } },
    labels: {},
  },
  // NO CONFLICT (different specific IP): stopped, 9000/tcp on a *different* IP.
  {
    id: 'qrs789tuv012', name: 'web-b', image: 'nginx:alpine', state: 'exited',
    status: 'Exited (0) 5 hours ago', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 18000,
    ports: [{ IP: '', PrivatePort: 80, Type: 'tcp' }],
    hostPorts: [{ hostIp: '192.168.1.11', hostPort: 9000, containerPort: 80, type: 'tcp' }],
    mounts: [],
    networkSettings: {},
    labels: {},
  },
  // CONFLICT (wildcard vs specific): stopped, 9000/tcp on 0.0.0.0 overlaps web-a.
  {
    id: 'rst890uvw123', name: 'web-c', image: 'nginx:alpine', state: 'exited',
    status: 'Exited (0) 6 hours ago', icon: null, managed: null, webui: null,
    created: Date.now() / 1000 - 21600,
    ports: [{ IP: '', PrivatePort: 80, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 9000, containerPort: 80, type: 'tcp' }],
    mounts: [],
    networkSettings: {},
    labels: {},
  },
  // Paused: exercises the Resume action and the warning halo.
  {
    id: 'stu901vwx234', name: 'transmission', image: 'linuxserver/transmission:latest', state: 'paused',
    status: 'Up 2 days (Paused)', icon: null, managed: 'dockerman', webui: 'http://[IP]:[PORT:9091]/',
    created: Date.now() / 1000 - 172800,
    ports: [{ IP: '0.0.0.0', PrivatePort: 9091, PublicPort: 9091, Type: 'tcp' }],
    hostPorts: [{ hostIp: '0.0.0.0', hostPort: 9091, containerPort: 9091, type: 'tcp' }],
    mounts: [],
    networkSettings: { bridge: { IPAddress: '172.17.0.14' } },
    labels: {},
  },
];

const folders: any[] = [
  {
    id: 1,
    name: 'Media',
    icon: '🎬',
    color: '#e91e63',
    position: 0,
    collapsed: false,
    compose_project: null,
    sort_mode: 'manual',
    created_at: Date.now(),
    updated_at: Date.now(),
    containers: [
      { id: 1, container_id: 'abc123def456', container_name: 'plex', folder_id: 1, position: 0 },
    ],
  },
  {
    id: 2,
    name: 'Infrastructure',
    icon: '🔧',
    color: '#2196f3',
    position: 1,
    collapsed: false,
    compose_project: null,
    sort_mode: 'manual',
    created_at: Date.now(),
    updated_at: Date.now(),
    containers: [
      { id: 4, container_id: 'efg567hij890', container_name: 'nginx-proxy', folder_id: 2, position: 0 },
      { id: 8, container_id: 'klm123nop456', container_name: 'caddy', folder_id: 2, position: 1 },
    ],
  },
  {
    id: 3,
    name: 'Downloads',
    icon: '📥',
    color: '#4caf50',
    position: 2,
    collapsed: false,
    compose_project: null,
    sort_mode: 'manual',
    created_at: Date.now(),
    updated_at: Date.now(),
    containers: [
      { id: 6, container_id: 'def456ghi789', container_name: 'sabnzbd', folder_id: 3, position: 0 },
    ],
  },
  {
    id: 4,
    name: 'db-stack',
    icon: 'layer-group',
    color: '#ff8c2f',
    position: 3,
    collapsed: false,
    compose_project: 'db-stack',
    created_at: Date.now(),
    updated_at: Date.now(),
    containers: [
      { id: 5, container_id: 'fgh678ijk901', container_name: 'mariadb', folder_id: 4, position: 0 },
      { id: 7, container_id: 'ghi789jkl012', container_name: 'redis', folder_id: 4, position: 1 },
      { id: 2, container_id: 'bcd234efg567', container_name: 'postgres', folder_id: 4, position: 2 },
      { id: 3, container_id: 'cde345fgh678', container_name: 'valkey', folder_id: 4, position: 3 },
    ],
  },
];

// --- Helpers ---

function json(res: any, data: any, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function parseBody(req: any): Promise<any> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      // Handle form-encoded (csrf_token=...&payload=...) or direct JSON
      if (body.includes('payload=')) {
        const params = new URLSearchParams(body);
        const payload = params.get('payload');
        resolve(payload ? JSON.parse(payload) : {});
      } else if (body.startsWith('{') || body.startsWith('[')) {
        resolve(JSON.parse(body));
      } else {
        resolve({});
      }
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseUrl(url: string) {
  const parsed = new URL(url, 'http://localhost');
  return { path: parsed.pathname, params: Object.fromEntries(parsed.searchParams) };
}

// --- Route handlers ---

function generateMockLogs(name: string, tail: number): string {
  const messages = [
    `[info] ${name} started successfully`,
    `[info] Listening on port 8080`,
    `[debug] Health check passed`,
    `[info] Processing request from 172.17.0.1`,
    `[warn] High memory usage detected`,
    `[info] Connection established to database`,
    `[debug] Cache hit ratio: 94.2%`,
    `[info] Scheduled task completed`,
    `[error] Connection timeout to upstream, retrying...`,
    `[info] Retry successful`,
    `[debug] GC pause: 12ms`,
    `[info] Configuration reloaded`,
    `[warn] Slow query detected (1.2s)`,
    `[info] Backup completed successfully`,
    `[debug] Worker thread pool: 4/8 active`,
  ];
  const lines: string[] = [];
  const now = Date.now();
  for (let i = 0; i < tail; i++) {
    const d = new Date(now - (tail - i) * 30000);
    // Format as YYYY-MM-DD HH:MM:SS (matches backend timestamp simplification)
    const ts = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    const msg = messages[i % messages.length];
    lines.push(`${ts} ${msg}`);
  }
  // Reverse so newest lines appear first (matches backend behavior)
  lines.reverse();
  return lines.join('\n');
}

/**
 * What AdoptBuilder returns for a CLI-created container. Enough shape to review
 * the modal in the dev server — the real values come from `docker inspect`.
 */
function mockAdoptFields(container: any) {
  const port = container.ports?.[0];
  const configs: any[] = [];

  if (port?.PublicPort) {
    configs.push({
      Name: `Port ${port.PrivatePort}`, Target: String(port.PrivatePort),
      Default: String(port.PublicPort), Mode: port.Type || 'tcp', Description: '',
      Type: 'Port', Display: 'always', Required: 'false', Mask: 'false',
      Value: String(port.PublicPort),
    });
  }

  for (const [target, value, mode] of [
    ['/config', `/mnt/user/appdata/${container.name}`, 'rw'],
    ['/data', `/mnt/user/${container.name}-data`, 'ro'],
  ] as const) {
    configs.push({
      Name: target, Target: target, Default: '', Mode: mode, Description: '',
      Type: 'Path', Display: 'always', Required: 'false', Mask: 'false', Value: value,
    });
  }

  for (const [target, value, mask] of [
    ['TZ', 'America/Denver', 'false'],
    ['API_TOKEN', 'not-shown', 'true'],
  ] as const) {
    configs.push({
      Name: target, Target: target, Default: '', Mode: '', Description: '',
      Type: 'Variable', Display: 'always', Required: 'false', Mask: mask, Value: value,
    });
  }

  return {
    fields: {
      contName: container.name,
      contRepository: container.image,
      contNetwork: 'bridge',
      contExtraParams: "--restart=unless-stopped --cap-add='NET_ADMIN'",
      contPostArgs: '',
    },
    configs,
    unmapped: ['--tmpfs (/run)'],
    imageEnvKnown: true,
    portsPublished: true,
    networkDriver: 'bridge',
    managed: container.managed ?? null,
  };
}

async function handleContainers(req: any, res: any, params: Record<string, string>) {
  if (req.method === 'GET') {
    if (params.action === 'logs') {
      const container = containers.find((c) => c.id === params.id || c.name === params.id);
      const name = container?.name || params.id || 'unknown';
      const tail = Math.min(500, Math.max(1, parseInt(params.tail || '50', 10) || 50));
      return json(res, { logs: generateMockLogs(name, tail) });
    }
    if (params.action === 'adopt-fields') {
      const container = containers.find((c) => c.id === params.id || c.name === params.id);
      if (!container) return json(res, { error: 'Container not found' }, 404);
      return json(res, mockAdoptFields(container));
    }
    // Unraid lists autostart only for containers it manages, so an unmanaged one
    // must not claim it. Otherwise the dev server shows an autostart state that
    // cannot exist on a real box.
    // The security fields default here rather than on every literal above, the
    // same way autostart does. Only the containers that are meant to trip a
    // check state them.
    const containersWithAutostart = containers.map(c => ({
      ...c,
      autostart: c.autostart ?? ((c as any).managed === 'dockerman' && (c as any).state === 'running'),
      autostartDelay: (c as any).autostartDelay ?? 0,
      networkMode: (c as any).networkMode ?? 'bridge',
      networkDriver: (c as any).networkDriver ?? ((c as any).networkMode === 'host' ? 'host' : 'bridge'),
      tailscale: (c as any).tailscale ?? null,
      privileged: (c as any).privileged ?? false,
      capAdd: (c as any).capAdd ?? [],
      exposedPorts: (c as any).exposedPorts ?? [],
      user: (c as any).user ?? '',
      imageUser: (c as any).imageUser ?? '',
      imageOutdated: (c as any).imageOutdated ?? false,
      puid: (c as any).puid ?? '',
      pgid: (c as any).pgid ?? '',
      umask: (c as any).umask ?? '',
      oomKilled: (c as any).oomKilled ?? false,
      processExited: (c as any).processExited ?? false,
      closedPorts: (c as any).closedPorts ?? [],
      unpublishedPorts: (c as any).unpublishedPorts ?? [],
    }));
    return json(res, {
      containers: containersWithAutostart,
      count: containersWithAutostart.length,
      cached: false,
      dismissals: securityDismissals,
    });
  }

  if (req.method === 'POST') {
    const { action, id } = params;

    // Dismissals key on container name, not id, so they run before the id
    // lookup below.
    if (action === 'dismiss-finding' || action === 'restore-finding') {
      const data = await parseBody(req);
      const name = String(data?.container_name ?? '');
      const type = String(data?.finding_type ?? '');
      if (!name || !type) return json(res, { error: true, message: 'container_name and finding_type are required' }, 400);

      const matches = (d: { container_name: string; finding_type: string }) =>
        d.container_name === name && d.finding_type === type;

      if (action === 'dismiss-finding') {
        if (!securityDismissals.some(matches)) {
          securityDismissals.push({ container_name: name, finding_type: type });
        }
      } else {
        securityDismissals = securityDismissals.filter((d) => !matches(d));
      }
      return json(res, { success: true, container_name: name, finding_type: type });
    }

    const container = containers.find((c) => c.id === id);
    if (!container) return json(res, { error: true, message: 'Container not found' }, 404);

    const removeBody: any = action === 'remove' ? await parseBody(req) : {};
    switch (action) {
      case 'start':
      case 'resume':
        container.state = 'running';
        container.status = 'Up 1 second';
        break;
      case 'stop':
        container.state = 'exited';
        container.status = 'Exited (0) just now';
        break;
      case 'restart':
        container.status = 'Up 1 second';
        break;
      case 'remove':
        const idx = containers.indexOf(container);
        if (idx !== -1) containers.splice(idx, 1);
        // Also remove from any folder
        for (const f of folders) {
          f.containers = f.containers.filter((c: any) => c.container_id !== id);
        }
        // Its schedules are switched off, or deleted when asked (#62).
        for (let i = mockSchedules.length - 1; i >= 0; i--) {
          const s = mockSchedules[i] as any;
          if (s.target_type !== 'container' || s.target_id !== container.name) continue;
          if (removeBody.delete_schedules) mockSchedules.splice(i, 1);
          else if (s.enabled) { s.enabled = false; s.disabled_reason = 'container_missing'; }
        }
        return json(res, { success: true, message: 'Container removed', container: null });
    }

    return json(res, { success: true, message: `Container ${action}ed`, container });
  }
}

// Manual order of the unfoldered list, by container name (mirrors unfoldered_order).
let unfolderedOrder: string[] = [];

async function handleFolders(req: any, res: any, params: Record<string, string>) {
  if (req.method === 'GET') {
    return json(res, { folders, count: folders.length, unfoldered_order: unfolderedOrder });
  }

  const data = await parseBody(req);
  const { action, id } = params;

  if (req.method === 'POST') {
    if (action === 'add_container' && id) {
      const folder = folders.find((f) => f.id === parseInt(id));
      if (!folder) return json(res, { error: true, message: 'Folder not found' }, 404);
      // Mirrors FolderManager::addContainerToFolder: a container already in this
      // folder keeps its row, otherwise it leaves every other folder first.
      const existing = folder.containers.find((c: any) => c.container_name === data.container_name);
      if (existing) {
        existing.container_id = data.container_id;
        return json(res, { success: true, folder });
      }
      for (const f of folders) {
        f.containers = f.containers.filter((c: any) => c.container_name !== data.container_name);
      }
      const maxPosition = Math.max(-1, ...folder.containers.map((c: any) => c.position));
      folder.containers.push({
        id: Date.now(),
        container_id: data.container_id,
        container_name: data.container_name,
        folder_id: folder.id,
        position: maxPosition + 1,
      });
      return json(res, { success: true, folder });
    }

    if (action === 'remove_container') {
      // The store sends container_name; container_id is the legacy field.
      const name = data.container_name ?? data.container_id;
      for (const f of folders) {
        f.containers = f.containers.filter((c: any) => c.container_name !== name);
      }
      return json(res, { success: true });
    }

    if (action === 'reorder_unfoldered') {
      unfolderedOrder = data.container_names ?? [];
      return json(res, { success: true, unfoldered_order: unfolderedOrder });
    }

    if (action === 'reorder_containers' && id) {
      const folder = folders.find((f) => f.id === parseInt(id));
      if (!folder) return json(res, { error: true, message: 'Folder not found' }, 404);
      const reordered = data.container_ids.map((cid: string, i: number) => {
        const existing = folder.containers.find((c: any) => c.container_id === cid);
        return existing ? { ...existing, position: i } : null;
      }).filter(Boolean);
      folder.containers = reordered;
      return json(res, { success: true, folder });
    }

    if (action === 'reorder_folders') {
      data.folder_ids.forEach((fid: number, i: number) => {
        const folder = folders.find((f) => f.id === fid);
        if (folder) folder.position = i;
      });
      return json(res, { success: true });
    }

    // Default: create folder
    const newFolder = {
      id: nextFolderId++,
      name: data.name || 'New Folder',
      icon: data.icon || '📁',
      color: data.color || '#ff8c2f',
      position: folders.length,
      collapsed: false,
      sort_mode: 'manual',
      created_at: Date.now(),
      updated_at: Date.now(),
      containers: [],
    };
    folders.push(newFolder);
    return json(res, { success: true, folder: newFolder }, 201);
  }

  if (req.method === 'PUT' && id) {
    const folder = folders.find((f) => f.id === parseInt(id));
    if (!folder) return json(res, { error: true, message: 'Folder not found' }, 404);
    Object.assign(folder, data, { updated_at: Date.now() });
    return json(res, { success: true, folder });
  }

  if (req.method === 'DELETE' && id) {
    const idx = folders.findIndex((f) => f.id === parseInt(id));
    if (idx === -1) return json(res, { error: true, message: 'Folder not found' }, 404);
    folders.splice(idx, 1);
    return json(res, { success: true });
  }
}

// --- Settings mock ---

const settings: Record<string, string> = {
  version: '1.0.0',
  default_view: 'folders',
  auto_collapse: '0',
  show_stats: '1',
  theme: 'auto',
  distinguish_healthy: '1',
  enable_security_advisor: '1',
  memory_calculation: 'docker',
  memory_percent_basis: 'limit',
  enable_update_checks: '1',
  update_check_schedule: 'disabled',
  notify_on_updates: '0',
  update_check_exclude: '',
  post_pull_action: 'pull_only',
  update_concurrency: '3',
  replace_docker_section: '1',
  show_legacy_containers: '0',
  show_legacy_buttons: '0',
  sort_mode: 'manual',
  sort_folders: '0',
  use_tailscale_webui: '0',
  non_tailscale_webui_host: 'auto',
  tailscale_enabled: '1',
  tailscale_host_fqdn: 'tower.tailnet.ts.net',
  tailscale_host_ip: '100.64.0.10',
  tailscale_magicdns: 'tailnet.ts.net',
  server_lan_ip: '192.168.1.10',
};

const READONLY_MOCK_SETTINGS = new Set([
  'server_timezone',
  'tailscale_enabled',
  'tailscale_host_fqdn',
  'tailscale_host_ip',
  'tailscale_magicdns',
  'server_lan_ip',
]);

async function handleSettings(req: any, res: any) {
  if (req.method === 'GET') {
    return json(res, { settings });
  }

  if (req.method === 'POST') {
    const data = await parseBody(req);
    if (data.key && data.value !== undefined) {
      if (READONLY_MOCK_SETTINGS.has(data.key)) {
        return json(res, { error: true, message: 'Invalid settings key' }, 400);
      }
      if (data.key === 'use_tailscale_webui' && data.value !== '0' && data.value !== '1') {
        return json(res, { error: true, message: 'use_tailscale_webui must be "0" or "1"' }, 400);
      }
      if (data.key === 'non_tailscale_webui_host' && !['auto', 'tailscale', 'lan'].includes(data.value)) {
        return json(res, { error: true, message: 'Invalid non_tailscale_webui_host' }, 400);
      }
      if (data.key === 'quick_actions' && !/^(most-used|favorites):([a-z-]+(,[a-z-]+){0,2})?$/.test(data.value)) {
        return json(res, { error: true, message: 'Invalid quick_actions' }, 400);
      }
      settings[data.key] = data.value;
      return json(res, { success: true, key: data.key, value: data.value });
    }
    return json(res, { error: true, message: 'Missing key or value' }, 400);
  }
}

// --- Stats mock ---

const EXITED_IDS = new Set(['ghi789jkl012', 'hij890klm123']);

const mockStatsProfiles: Record<string, { cpuBase: number; memBase: number; memLimit: number; pids: number; restarts: number; startedHoursAgo: number; imageSizeMB: number; logSizeMB: number }> = {
  abc123def456: { cpuBase: 15, memBase: 2048, memLimit: 8192, pids: 45, restarts: 0, startedHoursAgo: 72, imageSizeMB: 350, logSizeMB: 8 },
  bcd234efg567: { cpuBase: 3, memBase: 256, memLimit: 4096, pids: 20, restarts: 0, startedHoursAgo: 72, imageSizeMB: 85, logSizeMB: 25 },
  cde345fgh678: { cpuBase: 1, memBase: 64, memLimit: 2048, pids: 5, restarts: 0, startedHoursAgo: 72, imageSizeMB: 35, logSizeMB: 2 },
  klm123nop456: { cpuBase: 2, memBase: 48, memLimit: 2048, pids: 8, restarts: 0, startedHoursAgo: 120, imageSizeMB: 45, logSizeMB: 1 },
  def456ghi789: { cpuBase: 8, memBase: 768, memLimit: 4096, pids: 8, restarts: 0, startedHoursAgo: 48, imageSizeMB: 180, logSizeMB: 45 },
  efg567hij890: { cpuBase: 2, memBase: 128, memLimit: 2048, pids: 4, restarts: 1, startedHoursAgo: 120, imageSizeMB: 55, logSizeMB: 3 },
  fgh678ijk901: { cpuBase: 3, memBase: 256, memLimit: 2048, pids: 15, restarts: 0, startedHoursAgo: 120, imageSizeMB: 420, logSizeMB: 120 },
  ijk901lmn234: { cpuBase: 12, memBase: 1024, memLimit: 4096, pids: 30, restarts: 2, startedHoursAgo: 24, imageSizeMB: 1200, logSizeMB: 1200 },
  jkl012mno345: { cpuBase: 6, memBase: 384, memLimit: 65536, pids: 18, restarts: 0, startedHoursAgo: 96, imageSizeMB: 310, logSizeMB: 5 },
};

function generateMockStats(id: string) {
  if (EXITED_IDS.has(id)) return null;

  const profile = mockStatsProfiles[id];
  if (!profile) return null;

  const jitter = () => (Math.random() - 0.5) * 0.3 + 1; // 0.85 - 1.15
  const MB = 1024 * 1024;

  const memUsage = Math.round(profile.memBase * MB * jitter());
  const memLimit = profile.memLimit * MB;

  return {
    cpuPercent: Math.round(profile.cpuBase * jitter() * 10) / 10,
    memoryUsage: memUsage,
    memoryLimit: memLimit,
    memoryPercent: Math.round((memUsage / memLimit) * 10000) / 100,
    blockRead: Math.round(50 * MB * jitter()),
    blockWrite: Math.round(20 * MB * jitter()),
    netRx: Math.round(200 * MB * jitter()),
    netTx: Math.round(50 * MB * jitter()),
    pids: profile.pids,
    restartCount: profile.restarts,
    startedAt: new Date(Date.now() - profile.startedHoursAgo * 3600_000).toISOString(),
    imageSize: Math.round(profile.imageSizeMB * MB),
    logSize: Math.round(profile.logSizeMB * MB),
    hostCpus: 16,
    hostMemory: 64 * 1024 * MB,
  };
}

function handleStats(_req: any, res: any, params: Record<string, string>) {
  const idsParam = params.ids || '';
  const ids = idsParam.split(',').filter(Boolean);
  const stats: Record<string, any> = {};
  for (const id of ids) {
    stats[id] = generateMockStats(id);
  }
  return json(res, { stats });
}

// --- Updates mock ---

/**
 * Single source of truth for update/release fixtures.
 *
 * GET and POST both derive from this. They used to diverge — POST rebuilt
 * rows from an `image.includes(...)` heuristic — which meant a manual check
 * silently dropped whatever the seeded rows carried. The real API returns the
 * same shape from both, so the mock must too.
 *
 * `hasUpdate` and `release` are independent on purpose: an image can carry a
 * cached release without being flagged for an update (redis below), which is
 * what proves the confirm modal only shows notes for what it will actually pull.
 */
const MOCK_IMAGE_FIXTURES: Record<
  string,
  { hasUpdate: boolean; source_url: string | null; source_repo: string | null; release: any }
> = {
  // Happy path: GitHub source, short one-line summary.
  'linuxserver/plex:latest': {
    hasUpdate: true,
    source_url: 'https://github.com/linuxserver/docker-plex',
    source_repo: 'linuxserver/docker-plex',
    release: {
      tag: 'v1.41.2.9200',
      name: '1.41.2.9200',
      published_at: Math.floor(Date.now() / 1000) - 172800,
      url: 'https://github.com/linuxserver/docker-plex/releases/tag/v1.41.2.9200',
      summary: 'Rebase to Ubuntu Noble. Fixes a transcoder crash on HDR content.',
      fetched_at: Math.floor(Date.now() / 1000) - 3600,
    },
  },
  // Long body, already truncated to the server-side cap so the row's ellipsis
  // and the hover title are both exercised.
  'grafana/grafana:latest': {
    hasUpdate: true,
    source_url: 'https://github.com/grafana/grafana',
    source_repo: 'grafana/grafana',
    release: {
      tag: 'v11.3.0',
      name: '11.3.0',
      published_at: Math.floor(Date.now() / 1000) - 432000,
      url: 'https://github.com/grafana/grafana/releases/tag/v11.3.0',
      summary:
        'Alerting: the rule editor has been rebuilt around a simplified query and condition step, ' +
        'so simple threshold rules no longer require configuring a reduce expression by hand. ' +
        'Dashboards: panel edit now keeps the visualization suggestions pane open while you type. ' +
        'Explore: logs volume histograms render for all datasources implementing the logs volume ' +
        'API. Plugins: the plugin catalog surfaces signature status inline. Breaking: the legacy ' +
        'alerting endpoints removed in 10.x n…',
      fetched_at: Math.floor(Date.now() / 1000) - 3600,
    },
  },
  // No source label at all — the row shows no notes line.
  'pihole/pihole:latest': {
    hasUpdate: true,
    source_url: null,
    source_repo: null,
    release: null,
  },
  // Non-GitHub source: parsed to no repo, never fetched, falls back to the
  // existing "/releases" link-out on the container card.
  'caddy:2-alpine': {
    hasUpdate: true,
    source_url: 'https://gitea.example.com/caddy/caddy-docker',
    source_repo: null,
    release: null,
  },
  // GitHub repo that publishes tags but no Releases — the not_found negative
  // cache. Repo is known, notes are not.
  'itzg/minecraft-server:latest': {
    hasUpdate: true,
    source_url: 'https://github.com/itzg/docker-minecraft-server',
    source_repo: 'itzg/docker-minecraft-server',
    release: null,
  },

  // --- db-stack compose project: multiple images in one unit ---
  'postgres:16-alpine': {
    hasUpdate: true,
    source_url: 'https://github.com/postgres/postgres',
    source_repo: 'postgres/postgres',
    release: {
      tag: 'REL_16_4',
      name: 'PostgreSQL 16.4',
      published_at: Math.floor(Date.now() / 1000) - 604800,
      url: 'https://github.com/postgres/postgres/releases/tag/REL_16_4',
      summary: 'Fixes for VACUUM and a planner regression on partitioned tables.',
      fetched_at: Math.floor(Date.now() / 1000) - 3600,
    },
  },
  'valkey/valkey:8-alpine': {
    hasUpdate: true,
    source_url: 'https://github.com/valkey-io/valkey',
    source_repo: 'valkey-io/valkey',
    release: {
      tag: '8.0.2',
      name: '8.0.2',
      published_at: Math.floor(Date.now() / 1000) - 259200,
      url: 'https://github.com/valkey-io/valkey/releases/tag/8.0.2',
      summary: 'Fixes a replica desync under heavy AOF rewrite load.',
      fetched_at: Math.floor(Date.now() / 1000) - 3600,
    },
  },
  'linuxserver/mariadb:latest': {
    hasUpdate: true,
    source_url: 'https://github.com/linuxserver/docker-mariadb',
    source_repo: 'linuxserver/docker-mariadb',
    release: {
      tag: '11.4.3',
      name: '11.4.3',
      published_at: Math.floor(Date.now() / 1000) - 86400,
      url: 'https://github.com/linuxserver/docker-mariadb/releases/tag/11.4.3',
      summary: 'Bump MariaDB to 11.4.3 and rebase the base image.',
      fetched_at: Math.floor(Date.now() / 1000) - 3600,
    },
  },
  // Same stack, but NOT flagged for an update. Its cached release must stay
  // out of the db-stack row.
  'redis:7-alpine': {
    hasUpdate: false,
    source_url: 'https://github.com/redis/redis',
    source_repo: 'redis/redis',
    release: {
      tag: '7.4.1',
      name: '7.4.1',
      published_at: Math.floor(Date.now() / 1000) - 1209600,
      url: 'https://github.com/redis/redis/releases/tag/7.4.1',
      summary: 'This release should not appear in the confirm modal.',
      fetched_at: Math.floor(Date.now() / 1000) - 3600,
    },
  },
};

function buildUpdateCheck(image: string, checkedAt: number) {
  const fixture = MOCK_IMAGE_FIXTURES[image];
  const hasUpdate = fixture?.hasUpdate ?? false;
  return {
    image,
    local_digest: `${image}@sha256:abc123old`,
    remote_digest: hasUpdate ? 'sha256:def456new' : 'sha256:abc123old',
    update_available: hasUpdate,
    checked_at: checkedAt,
    error: null,
    source_url: fixture?.source_url ?? null,
    source_repo: fixture?.source_repo ?? null,
    release: fixture?.release ?? null,
  };
}

const mockUpdateChecks: Record<string, any> = Object.fromEntries(
  Object.keys(MOCK_IMAGE_FIXTURES).map((image) => [
    image,
    buildUpdateCheck(image, Math.floor(Date.now() / 1000) - 3600),
  ]),
);

async function handleUpdates(req: any, res: any, params: Record<string, string>) {
  if (req.method === 'GET') {
    return json(res, { updates: mockUpdateChecks });
  }

  if (req.method === 'POST' && params.action === 'check') {
    // A payload of {images: [...]} restricts the check (targeted mode).
    const body = await parseBody(req);
    // A real check hits a registry per image; without latency here the
    // in-progress indicators are impossible to see in dev.
    await sleep(900);
    const allImages = [...new Set(containers.map((c) => c.image))];
    const imagesToCheck = Array.isArray(body?.images)
      ? allImages.filter((img) => body.images.includes(img))
      : allImages;
    const now = Math.floor(Date.now() / 1000);

    const results: Record<string, (typeof mockUpdateChecks)[string]> = {};
    for (const image of imagesToCheck) {
      // Re-stamp what's already known rather than rebuilding from fixtures:
      // the fixtures are the seed, and rebuilding would resurrect an update a
      // pull just cleared, which the real backend never does.
      const prev = mockUpdateChecks[image];
      mockUpdateChecks[image] = prev ? { ...prev, checked_at: now } : buildUpdateCheck(image, now);
      results[image] = mockUpdateChecks[image];
    }

    // Like the real API: return only what was checked this round
    return json(res, { updates: results });
  }
}

// --- Pull mock (SSE) ---

function handlePull(req: any, res: any, params: Record<string, string>) {
  if (req.method !== 'POST') {
    return json(res, { error: true, message: 'Method not allowed' }, 405);
  }

  const image = params.image;
  if (!image) {
    return json(res, { error: true, message: 'Image parameter required' }, 400);
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    'Connection': 'keep-alive',
  });

  const layers = ['a1b2c3d4e5f6', 'b2c3d4e5f6a1', 'c3d4e5f6a1b2'];
  const statuses = ['Pulling fs layer', 'Downloading', 'Downloading', 'Download complete', 'Extracting', 'Pull complete'];
  let step = 0;

  // Stagger pull speed per image (deterministically, so runs are repeatable).
  // Uniform timings would make a broken concurrency pool look fine — units
  // need to finish out of order for the shared cursor to be exercised.
  let hash = 0;
  for (let i = 0; i < image.length; i++) {
    hash = (hash * 31 + image.charCodeAt(i)) >>> 0;
  }
  const stepMs = 150 + (hash % 8) * 70; // ~2.7s to ~12.4s per image

  function sendEvent(event: string, data: any) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  sendEvent('status', { message: `Pulling ${image}...` });

  const interval = setInterval(() => {
    const layerIdx = Math.floor(step / statuses.length);
    const statusIdx = step % statuses.length;

    if (layerIdx >= layers.length) {
      clearInterval(interval);
      // Clear update flag
      if (mockUpdateChecks[image]) {
        mockUpdateChecks[image].update_available = false;
        mockUpdateChecks[image].local_digest = mockUpdateChecks[image].remote_digest;
      }
      sendEvent('complete', { message: 'Pull complete', image });
      sendEvent('done', { finished: true });
      res.end();
      return;
    }

    const status = statuses[statusIdx];
    const data: any = { id: layers[layerIdx], status };

    if (status === 'Downloading') {
      const progress = statusIdx === 1 ? 0.5 : 1.0;
      data.current = Math.round(50_000_000 * progress);
      data.total = 50_000_000;
    }

    sendEvent('progress', data);
    step++;
  }, stepMs);

  req.on('close', () => clearInterval(interval));
}

// --- Mock Compose Data ---

const mockComposeStacks = [
  {
    project_name: 'db-stack',
    working_dir: '/mnt/user/appdata/db-stack',
    source: null,
    compose_file: '/mnt/user/appdata/db-stack/docker-compose.yml',
    env_file: null,
    autostart: true,
    autostart_force_recreate: false,
    description: 'Database stack',
    imported_from: null,
    services_running: 4,
    services_total: 4,
    created_at: Date.now() / 1000,
    updated_at: Date.now() / 1000,
  },
  // A stack in the plugin's own folder (checkbox shown), no container.
  {
    project_name: 'own_stack',
    working_dir: '/boot/config/plugins/unraid-docker-folders-modern/compose-stacks/own_stack',
    own_files: true,
    source: null,
    compose_file: '/boot/config/plugins/unraid-docker-folders-modern/compose-stacks/own_stack/docker-compose.yml',
    env_file: null,
    autostart: false,
    autostart_force_recreate: false,
    description: 'Own folder',
    imported_from: null,
    services_running: 0,
    services_total: 0,
    created_at: Date.now() / 1000,
    updated_at: Date.now() / 1000,
  },
  // A stack with no running container, as an import leaves it. Remove Stack
  // works on this one; db-stack has containers and is refused (409).
  {
    project_name: 'nginx_test',
    working_dir: '/boot/config/plugins/compose.manager/projects/Nginx.Test',
    own_files: false,
    source: 'compose_manager',
    compose_file: '/boot/config/plugins/compose.manager/projects/Nginx.Test/docker-compose.yml',
    env_file: null,
    autostart: false,
    autostart_force_recreate: false,
    description: 'Nginx.Test',
    imported_from: 'compose_plugin',
    services_running: 0,
    services_total: 0,
    created_at: Date.now() / 1000,
    updated_at: Date.now() / 1000,
  },
  // Another stack that runs from the Compose Manager folder, so the pane
  // shows that group with more than one row.
  {
    project_name: 'media',
    working_dir: '/boot/config/plugins/compose.manager/projects/Media',
    own_files: false,
    source: 'compose_manager',
    compose_file: '/boot/config/plugins/compose.manager/projects/Media/docker-compose.yml',
    env_file: null,
    autostart: false,
    autostart_force_recreate: false,
    description: 'Media',
    imported_from: 'compose_plugin',
    services_running: 0,
    services_total: 0,
    created_at: Date.now() / 1000,
    updated_at: Date.now() / 1000,
  },
];

async function handleCompose(req: any, res: any, params: Record<string, string>) {
  const action = params.action;
  const project = params.project;

  if (req.method === 'GET') {
    if (action === 'status') {
      return json(res, {
        compose_available: true,
        compose_version: '2.32.4',
        compose_plugin_installed: false,
        management_enabled: true,
        compose_plugin_data_exists: true,
      });
    }

    if (action === 'list') {
      return json(res, { stacks: mockComposeStacks, count: mockComposeStacks.length });
    }

    if (action === 'file' && project) {
      return json(res, {
        success: true,
        content: 'version: "3.8"\nservices:\n  app:\n    image: nginx:latest\n    ports:\n      - "8080:80"\n',
        path: `/mnt/user/appdata/${project}/docker-compose.yml`,
      });
    }

    if (action === 'env' && project) {
      return json(res, {
        success: true,
        content: 'TZ=America/New_York\nPUID=1000\nPGID=1000\n',
        path: `/mnt/user/appdata/${project}/.env`,
      });
    }

    if (action === 'logs' && project) {
      return json(res, {
        success: true,
        output: `${project}-app-1  | 2024-01-01 12:00:00 Starting application...\n${project}-app-1  | 2024-01-01 12:00:01 Listening on port 8080\n`,
      });
    }

    if (project) {
      const stack = mockComposeStacks.find((s) => s.project_name === project);
      return stack ? json(res, { stack }) : json(res, { error: true, message: 'Stack not found' }, 404);
    }
  }

  if (req.method === 'POST') {
    if (action === 'install_binary') {
      return json(res, {
        success: true,
        status: { compose_available: true, compose_version: '2.32.4', compose_plugin_installed: false, management_enabled: true },
      });
    }

    if (action === 'up' || action === 'down' || action === 'restart' || action === 'pull') {
      return json(res, { success: true, output: `Stack ${project} ${action} completed`, error: null });
    }

    if (action === 'save_file' || action === 'save_env') {
      return json(res, { success: true });
    }

    if (action === 'autostart' || action === 'set_env_path') {
      return json(res, { success: true });
    }

    if (action === 'import') {
      return json(res, { success: true, stacks_imported: 0, stacks_skipped: 0, errors: [] });
    }

    if (action === 'remove') {
      const index = mockComposeStacks.findIndex((st) => st.project_name === project);
      if (index < 0) return json(res, { error: true, message: 'Stack not found' }, 404);
      const body = await parseBody(req);
      if (project === 'db-stack' && body.stop_containers) {
        // Leaves the mock containers in place, so the stack comes back on reload.
        return json(res, {
          success: true, schedules_removed: 0, folder: 'none', files_removed: [], directory_removed: false, files_note: null,
          teardown: {
            containers_removed: ['mariadb', 'redis', 'postgres', 'valkey'],
            containers_left: [],
            images_removed: ['linuxserver/mariadb:latest', 'postgres:16-alpine', 'valkey/valkey:8-alpine'],
            images_kept: [{ image: 'redis:7-alpine', reason: 'Used by cache' }],
            output: '',
          },
        });
      }
      if (project === 'db-stack') {
        return json(res, { error: true, message: 'Containers of "db-stack" still exist. Run Stack Down first, or the stack comes back on the next refresh.' }, 409);
      }
      mockComposeStacks.splice(index, 1);
      return json(res, { success: true, schedules_removed: 0, folder: 'none', files_removed: [], directory_removed: false, files_note: null });
    }
  }

  json(res, { error: true, message: 'Not found' }, 404);
}

// --- Mock Schedules ---

let nextScheduleId = 5;
const mockSchedules = [
  {
    id: 1, name: 'Nightly Plex Backup', target_type: 'container', target_id: 'plex',
    action: 'backup', cron_expression: '0 3 * * *', enabled: true,
    backup_config: { paths: ['/config'], destination: null, retention_count: null },
    last_run_at: Math.floor(Date.now() / 1000) - 86400, last_run_status: 'success',
    last_run_message: 'Backup created: plex.2026-04-10_030000.tar.gz',
    next_run_at: Math.floor(Date.now() / 1000) + 3600,
    created_at: Math.floor(Date.now() / 1000) - 604800, updated_at: Math.floor(Date.now() / 1000) - 86400,
  },
  // Two more on plex so manage mode's bulk enable/disable and multi-delete are
  // exercisable in the dev server, and so a disabled row and a failed run each
  // have a representative.
  {
    id: 3, name: 'Weekly Plex Restart', target_type: 'container', target_id: 'plex',
    action: 'restart', cron_expression: '0 4 * * 0', enabled: false,
    backup_config: null,
    last_run_at: Math.floor(Date.now() / 1000) - 172800, last_run_status: 'error',
    last_run_message: 'Container did not come back up',
    next_run_at: Math.floor(Date.now() / 1000) + 259200,
    created_at: Math.floor(Date.now() / 1000) - 1209600, updated_at: Math.floor(Date.now() / 1000) - 172800,
  },
  {
    id: 4, name: 'Pause Plex overnight', target_type: 'container', target_id: 'plex',
    action: 'pause', cron_expression: '0 2 * * *', enabled: true,
    backup_config: null,
    last_run_at: null, last_run_status: null, last_run_message: null,
    next_run_at: Math.floor(Date.now() / 1000) + 93600,
    created_at: Math.floor(Date.now() / 1000) - 7200, updated_at: Math.floor(Date.now() / 1000) - 7200,
  },
  {
    id: 2, name: 'Stop postgres weeknights', target_type: 'container', target_id: 'postgres',
    action: 'stop', cron_expression: '0 22 * * 1-5', enabled: true,
    backup_config: null,
    last_run_at: null, last_run_status: null, last_run_message: null,
    next_run_at: Math.floor(Date.now() / 1000) + 7200,
    created_at: Math.floor(Date.now() / 1000) - 3600, updated_at: Math.floor(Date.now() / 1000) - 3600,
  },
];

async function handleSchedules(req: any, res: any, params: Record<string, string>) {
  // parseUrl hands every handler a plain object, not URLSearchParams.
  const action = params.action;
  const id = params.id ? parseInt(params.id) : null;

  if (req.method === 'GET') {
    if (action === 'history' && id) {
      return json(res, { history: [
        { id: 1, schedule_id: id, started_at: Math.floor(Date.now() / 1000) - 86400, finished_at: Math.floor(Date.now() / 1000) - 86395, status: 'success', message: 'Completed', backup_file: null, backup_size: null },
      ]});
    }
    if (action === 'backups') {
      return json(res, { backups: [] });
    }
    if (action === 'orphans') {
      return json(res, { docker_available: true, orphans: [] });
    }
    if (id) {
      const s = mockSchedules.find(s => s.id === id);
      return s ? json(res, { schedule: s }) : json(res, { error: true, message: 'Not found' }, 404);
    }
    const targetType = params.target_type;
    const targetId = params.target_id;
    let filtered = mockSchedules;
    if (targetType) filtered = filtered.filter(s => s.target_type === targetType);
    if (targetId) filtered = filtered.filter(s => s.target_id === targetId);
    // A fresh heartbeat, so the dev server does not show the "runner stalled"
    // warning. Set last_tick to 0 to exercise that path by hand.
    return json(res, {
      schedules: filtered,
      runner: { last_tick: Math.floor(Date.now() / 1000), stale: false, stale_after: 300, cron_installed: true, repaired: false },
    });
  }

  if (req.method === 'POST') {
    if (action === 'toggle' && id) {
      const s = mockSchedules.find(s => s.id === id) as any;
      if (s) { s.enabled = !s.enabled; s.disabled_reason = null; }
      return json(res, { success: true });
    }
    if (action === 'bulk_toggle') {
      const body = await parseBody(req);
      let changed = 0;
      for (const u of body.updates || []) {
        const s = mockSchedules.find(s => s.id === u.id);
        if (!s) continue;
        s.enabled = !!u.enabled;
        // Mirrors the backend: enabling recomputes the next run.
        if (s.enabled) s.next_run_at = Math.floor(Date.now() / 1000) + 3600;
        changed++;
      }
      return json(res, { success: true, changed });
    }
    if (action === 'bulk_delete') {
      const body = await parseBody(req);
      let deleted = 0;
      for (const rawId of body.ids || []) {
        const idx = mockSchedules.findIndex(s => s.id === rawId);
        if (idx >= 0) { mockSchedules.splice(idx, 1); deleted++; }
      }
      return json(res, { success: true, deleted });
    }
    if (action === 'run' && id) {
      return json(res, { success: true, schedule_id: id, status: 'success', message: 'Executed' });
    }
    if (action === 'delete_backup') {
      return json(res, { success: true });
    }
    // Create — echo the submitted schedule so the list and the edit form
    // round-trip like they do against the real API.
    const body = await parseBody(req);
    const newId = nextScheduleId++;
    mockSchedules.push({
      id: newId,
      name: body.name || 'New Schedule',
      target_type: body.target_type || 'container',
      target_id: body.target_id || 'plex',
      action: body.action || 'backup',
      cron_expression: body.cron_expression || '0 3 * * *',
      enabled: body.enabled ?? true,
      backup_config: body.backup_config || null,
      last_run_at: null, last_run_status: null, last_run_message: null,
      next_run_at: Math.floor(Date.now() / 1000) + 3600,
      created_at: Math.floor(Date.now() / 1000), updated_at: Math.floor(Date.now() / 1000),
    });
    return json(res, { success: true, id: newId }, 201);
  }

  if (req.method === 'PUT' && id) {
    const body = await parseBody(req);
    const s = mockSchedules.find(s => s.id === id);
    if (s) Object.assign(s, body, { id, updated_at: Math.floor(Date.now() / 1000) });
    return json(res, { success: true });
  }

  if (req.method === 'DELETE' && id) {
    const idx = mockSchedules.findIndex(s => s.id === id);
    if (idx >= 0) mockSchedules.splice(idx, 1);
    return json(res, { success: true });
  }

  json(res, { error: true, message: 'Not found' }, 404);
}

// --- Compose stream mock (SSE) ---

function handleComposeStream(req: any, res: any, params: Record<string, string>) {
  if (req.method !== 'POST') {
    return json(res, { error: true, message: 'Method not allowed' }, 405);
  }

  const action = params.action;
  const project = params.project;
  if ((action !== 'up' && action !== 'pull') || !project) {
    return json(res, { error: true, message: 'Missing or invalid action/project' }, 400);
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    'Connection': 'keep-alive',
  });

  function sendEvent(event: string, data: any) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  const services = ['web', 'db', 'cache'];
  const steps: { event: string; data: any }[] = [
    { event: 'phase', data: { phase: 'pulling', message: 'Pulling images...' } },
    ...services.flatMap((svc) => [
      { event: 'log', data: { line: `${svc} Pulling`, stream: 'stdout' } },
      { event: 'log', data: { line: `${svc} Downloading  12.3MB/45.1MB`, stream: 'stdout' } },
      { event: 'log', data: { line: `${svc} Pulled`, stream: 'stdout' } },
    ]),
  ];

  if (action === 'up') {
    steps.push(
      { event: 'phase', data: { phase: 'starting', message: 'Starting containers...' } },
      ...services.map((svc) => ({
        event: 'log',
        data: { line: `Container ${project}-${svc}-1  Started`, stream: 'stdout' },
      })),
    );
  }

  sendEvent('status', {
    message: action === 'pull' ? `Pulling images for ${project}...` : `Starting ${project}...`,
  });

  let i = 0;
  const interval = setInterval(() => {
    if (i >= steps.length) {
      clearInterval(interval);
      sendEvent('complete', {
        message: action === 'pull'
          ? `Images for ${project} pulled successfully`
          : `${project} started successfully`,
        project,
      });
      sendEvent('done', { finished: true });
      res.end();
      return;
    }
    const step = steps[i++];
    sendEvent(step.event, step.data);
  }, 250);

  req.on('close', () => clearInterval(interval));
}

// --- Vite plugin ---

/**
 * A small fake directory tree, keyed by the parent path.
 *
 * Host paths and container paths live in the same map, because the dev server
 * has no mounts to translate between them.
 */
const MOCK_TREE: Record<string, string[]> = {
  '/mnt': ['user', 'cache', 'disk1'],
  '/mnt/user': ['appdata', 'backups', 'domains', 'isos'],
  '/mnt/user/appdata': ['plex', 'sonarr', 'radarr', 'nginx'],
  '/mnt/user/backups': ['docker-folders'],
  '/boot/config/plugins': ['unraid-docker-folders-modern'],
  '/config': ['databases', 'logs', 'cache'],
  '/config/databases': [],
  '/data': ['media', 'downloads'],
};

// Folders the mock says hold a database, so the quiesce warning can be seen.
const MOCK_SQLITE_DIRS = ['/config', '/config/databases', '/mnt/user/appdata/sonarr'];

function handlePaths(_req: any, res: any, params: Record<string, string>) {
  const scope = params.scope || 'host';
  const typed = params.path || '';
  const roots = ['/mnt', '/boot/config/plugins'];

  if (scope === 'host') {
    const matching = roots.filter((r) => !typed || r.toLowerCase().startsWith(typed.toLowerCase()));
    if (matching.length) {
      json(res, { base: '', entries: matching.map((p) => ({ name: p, path: p })), has_sqlite: false });
      return;
    }
  }

  const slash = typed.lastIndexOf('/');
  const endsWithSlash = typed.endsWith('/');
  const parent = endsWithSlash ? typed.replace(/\/+$/, '') : slash <= 0 ? '' : typed.slice(0, slash);
  const prefix = endsWithSlash || slash < 0 ? '' : typed.slice(slash + 1);

  // Still above every mount: offer the container's own top level paths.
  if (scope === 'container' && !MOCK_TREE[parent]) {
    const mounts = ['/config', '/data'].filter(
      (p) => !typed || p.toLowerCase().startsWith(typed.toLowerCase()),
    );
    json(res, { base: '', entries: mounts.map((p) => ({ name: p, path: p })), has_sqlite: false });
    return;
  }

  const names = (MOCK_TREE[parent] || []).filter(
    (n) => !prefix || n.toLowerCase().startsWith(prefix.toLowerCase()),
  );

  json(res, {
    base: parent,
    entries: names.map((n) => ({ name: n, path: `${parent}/${n}` })),
    has_sqlite: MOCK_SQLITE_DIRS.includes(parent),
  });
}

export function mockApiPlugin(): Plugin {
  return {
    name: 'mock-api',
    configureServer(server) {
      const API_PREFIX = '/plugins/unraid-docker-folders-modern/api';

      // The real include/frameSrc.js, so dev/iframe-test.html exercises the file
      // that ships instead of a copy of it.
      server.middlewares.use((req, res, next) => {
        if (req.url?.split('?')[0] !== '/include/frameSrc.js') return next();
        res.setHeader('Content-Type', 'text/javascript');
        res.end(
          readFileSync(
            resolve(__dirname, '../../backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/frameSrc.js'),
          ),
        );
      });

      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith(API_PREFIX)) return next();

        const { path, params } = parseUrl(req.url);
        const endpoint = path.replace(API_PREFIX + '/', '');

        try {
          if (endpoint === 'containers.php') {
            await handleContainers(req, res, params);
          } else if (endpoint === 'folders.php') {
            await handleFolders(req, res, params);
          } else if (endpoint === 'settings.php') {
            await handleSettings(req, res);
          } else if (endpoint === 'stats.php') {
            handleStats(req, res, params);
          } else if (endpoint === 'updates.php') {
            await handleUpdates(req, res, params);
          } else if (endpoint === 'pull.php') {
            handlePull(req, res, params);
          } else if (endpoint === 'compose.php') {
            await handleCompose(req, res, params);
          } else if (endpoint === 'compose-stream.php') {
            handleComposeStream(req, res, params);
          } else if (endpoint === 'schedules.php') {
            await handleSchedules(req, res, params);
          } else if (endpoint === 'paths.php') {
            handlePaths(req, res, params);
          } else {
            json(res, { error: true, message: 'Not found' }, 404);
          }
        } catch (e: any) {
          console.error('Mock API error:', e);
          json(res, { error: true, message: e.message }, 500);
        }
      });

      console.log('\n  Mock API enabled — serving fake container/folder data\n');
    },
  };
}
