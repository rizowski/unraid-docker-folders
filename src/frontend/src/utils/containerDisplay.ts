/**
 * Container display and hand-off helpers shared by the Folders page card and
 * the dashboard widget, so the two can never disagree about a container.
 */

import type { Container } from '@/stores/docker';

/**
 * The generic Docker whale, shown when a container's template names no icon.
 * BASE_URL differs between the dev server and the plugin path on Unraid, so the
 * URL has to be built rather than written as a literal.
 */
export const FALLBACK_CONTAINER_ICON = `${import.meta.env.BASE_URL}docker.svg`;

export interface ContainerStatus {
  /** Halo state class for ContainerIcon, e.g. `status-halo-success`. */
  halo: string;
  tooltip: string;
  /** Died on its own (isCrashedContainer), so the card can mark it. */
  crashed: boolean;
}

/**
 * The exit code in Docker's status line, "Exited (1) 12 hours ago" or
 * "Restarting (1) 5 seconds ago", or null when it has none. That line is the
 * only place the container list carries the code: /containers/json has no
 * ExitCode, and the inspect facts are cached per id, so they would go stale
 * on the next exit. A backend field would replace this one function.
 */
export function containerExitCode(container: Pick<Container, 'status'>): number | null {
  const match = /^(?:Exited|Restarting) \((-?\d+)\)/.exec(container.status ?? '');
  return match ? Number(match[1]) : null;
}

/**
 * The exit codes a `docker stop` gives: 0 for a clean exit, and 128 + the
 * signal for a process that died of it. 143 is SIGTERM, the default stop
 * signal, 137 SIGKILL after the stop timeout, and 130 / 131 SIGINT / SIGQUIT,
 * which some images set as STOPSIGNAL. 137 is also a kill for running out of
 * memory: the backends read State.OOMKilled for those (`oomKilled`). Docker
 * sets that when any process in the container ran out of memory during the
 * run, so a stop that timed out after a worker was killed for memory reads
 * as an out-of-memory crash too. An app that exits 1 from its own SIGTERM
 * handler still reads as a crash.
 */
// The backends' container watches keep the same set; stop-exit-codes.spec.ts
// in the plugin checks all three.
const STOP_EXIT_CODES = new Set([0, 130, 131, 137, 143]);

type CrashInput = Pick<Container, 'state' | 'status' | 'oomKilled' | 'processExited'>;
type StatusInput = CrashInput & Pick<Container, 'closedPorts' | 'unpublishedPorts'>;

/**
 * The process died on its own. Exited with a code no stop gives, or killed
 * for running out of memory; or restarting, which a restart policy only does
 * after an exit nobody asked for, so any code counts; or dead, which Docker
 * reports for a container it could not remove or clean up; or listed as
 * running after its process exited, which only the backends' container
 * watch can see. A container stopped from Unraid or `docker stop` is not one.
 */
export function isCrashedContainer(container: CrashInput): boolean {
  return crashKind(container) !== null;
}

/**
 * How the container crashed: its exit code when the status has one, and
 * whether that was a kill for memory. Null when it did not crash.
 */
function crashKind(container: CrashInput): { code: number | null; oom?: true; ghost?: true } | null {
  const { state } = container;
  if (state === 'running') return container.processExited ? { code: null, ghost: true } : null;
  if (state === 'dead') return { code: null };
  if (state !== 'exited' && state !== 'restarting') return null;
  const code = containerExitCode(container);
  if (code === 137 && container.oomKilled) return { code, oom: true };
  if (state === 'restarting') return { code };
  return code !== null && !STOP_EXIT_CODES.has(code) ? { code } : null;
}

/**
 * Kept in view while "Hide stopped" is on: running, paused, or crashed. A
 * crash is what the user most needs to see, so hiding it with the stopped
 * containers would defeat marking it.
 */
export function isShownWhenHidingStopped(container?: CrashInput): boolean {
  return !!container && (isAliveContainer(container) || isCrashedContainer(container));
}

// Health/state is carried by a feathered halo around the container icon (see
// .status-halo in main.css). Halo and tooltip resolve together so a newly
// handled state can't land in one and be forgotten in the other — they were
// once two parallel branch chains.
export function containerStatus(container: StatusInput, distinguishHealthy: boolean): ContainerStatus {
  const state = container.state;
  const ok = (halo: string, tooltip: string): ContainerStatus => ({ halo, tooltip, crashed: false });
  const crash = crashKind(container);
  if (crash) {
    const verb = state === 'restarting' ? 'Crashing, restarting' : state === 'dead' ? 'Dead' : 'Crashed';
    const detail = crash.ghost
      ? ', though Docker still lists it as running'
      : crash.oom
        ? ' (out of memory)'
        : crash.code === null
          ? ''
          : ` (exit code ${crash.code})`;
    return { halo: 'status-halo-error', tooltip: `${verb}${detail}`, crashed: true };
  }
  if (state === 'running') {
    const portProblem = containerPortProblem(container);
    if (portProblem) return ok('status-halo-warning', `Running, but ${portProblem}`);
    if (!distinguishHealthy) return ok('status-halo-success', 'Running');
    return container.status?.toLowerCase().includes('(healthy)')
      ? ok('status-halo-success', 'Running (healthy)')
      : ok('status-halo-info', 'Running (no health check)');
  }
  if (state === 'paused') return ok('status-halo-warning', 'Paused');
  if (state === 'exited') return ok('status-halo-error', 'Exited');
  if (state === 'stopped') return ok('status-halo-error', 'Stopped');
  if (state === 'created') return ok('status-halo-muted', 'Created');
  return ok('status-halo-muted', state.charAt(0).toUpperCase() + state.slice(1));
}

/**
 * What the backends' container watch found wrong with a running container's
 * ports, in words, or null. Each kind shows only after two sweeps in a row.
 */
export function containerPortProblem(container: Pick<Container, 'state' | 'closedPorts' | 'unpublishedPorts'>): string | null {
  if (container.state !== 'running') return null;
  const parts: string[] = [];
  const list = (noun: string, ports: number[]) => `${ports.length === 1 ? noun : `${noun}s`} ${ports.join(', ')}`;
  if (container.closedPorts?.length) parts.push(`nothing listens on ${list('port', container.closedPorts)}`);
  if (container.unpublishedPorts?.length) parts.push(`${list('host port', container.unpublishedPorts)} not published`);
  return parts.length ? parts.join('; ') : null;
}

/** Controls which host replaces `[IP]` on non-Serve container WebUIs. */
export type NonTailscaleWebuiHost = 'auto' | 'tailscale' | 'lan';

export const NON_TAILSCALE_WEBUI_HOSTS: readonly NonTailscaleWebuiHost[] = ['auto', 'tailscale', 'lan'];

export function parseNonTailscaleWebuiHost(value: string | null | undefined): NonTailscaleWebuiHost {
  return value === 'tailscale' || value === 'lan' ? value : 'auto';
}

export interface WebuiUrlOptions {
  /** Prefer each container's Tailscale Serve/Funnel URL when available. */
  useTailscaleWebui?: boolean;
  /** Host used to replace `[IP]` on non-Serve containers. */
  nonTailscaleHost?: NonTailscaleWebuiHost;
  /** Server's Tailscale address (MagicDNS FQDN preferred, fallback IPv4). */
  tailscaleHost?: string | null;
  /** Server's detected LAN IPv4 address. */
  lanIp?: string | null;
  /** Container whose network this one joins (`networkOwnerOf`), or null when it has its own. */
  networkOwner?: NetworkSource | null;
}

type NetworkSource = Pick<Container, 'ports'> &
  Partial<Pick<Container, 'networkMode' | 'networkDriver' | 'networkSettings'>>;

type WebuiContainerInput = Pick<Container, 'webui' | 'ports'> &
  Partial<Pick<Container, 'name' | 'labels' | 'tailscale' | 'networkMode' | 'networkDriver' | 'networkSettings'>>;

function validateSafeHttpUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? candidate : null;
  } catch {
    return null;
  }
}

function formatUrlHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) return trimmed;
  return trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed;
}

function fillWebuiPorts(template: string, ports?: Container['ports']): string {
  return template.replace(/\[PORT:(\d+)\]/g, (_match, privatePort) => {
    const portNum = parseInt(privatePort, 10);
    // Prefer a published TCP mapping, then any published mapping, so unpublished
    // entries sorted ahead by withStableOrder() never mask a published port.
    const mapped =
      ports?.find((p) => p.PrivatePort === portNum && Boolean(p.PublicPort) && p.Type === 'tcp') ??
      ports?.find((p) => p.PrivatePort === portNum && Boolean(p.PublicPort));
    return mapped?.PublicPort ? String(mapped.PublicPort) : privatePort;
  });
}

/**
 * Dedicated container IP on an L2 network (`macvlan` / `ipvlan`, such as
 * Unraid's `br0`). On those networks the container owns its own LAN IP rather
 * than sharing the Unraid host IP. User-created Docker `bridge` networks use
 * internal NAT IPs (`172.x.x.x`) and must NOT be treated as dedicated L2 IPs.
 */
function dedicatedL2ContainerIp(container: NetworkSource): string | null {
  const driver = container.networkDriver;
  if (driver !== 'macvlan' && driver !== 'ipvlan') return null;
  const mode = container.networkMode;
  if (!mode) return null;
  const ip = container.networkSettings?.[mode]?.IPAddress?.trim();
  return ip || null;
}

/**
 * The container whose network a `container:<id or name>` container uses,
 * followed through a chain of joins. Null when the container has its own
 * network, or when the owner is not in the list.
 */
export function networkOwnerOf(container: Container, all: Container[]): Container | null {
  const seen = new Set<string>();
  let current = container;
  while (current.networkMode?.startsWith('container:')) {
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    const ref = current.networkMode.slice('container:'.length);
    const next = all.find((c) => c.id === ref || c.name === ref);
    if (!next) return null;
    current = next;
  }
  return current === container ? null : current;
}

/** Dot separated LDH labels: no userinfo, port, path or whitespace may reach the URL authority. */
const DNS_HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

const UNREPLACED_TS_TOKEN = /\[(hostname|magicdns|noserve)\]/i;

/**
 * Resolve a container's Tailscale Serve/Funnel WebUI URL
 * (`https://<container>.<tailnet>.ts.net/...`), matching Unraid's
 * `DockerClient::getAllInfo()` rules for `[hostname][magicdns]` templates.
 *
 * Scoped strictly to Serve/Funnel containers: `[noserve]` containers,
 * incomplete placeholders, non-HTTP(S) schemes, and containers without an
 * active MagicDNS name (or with a name that is not a valid hostname) return null so they fall through to `resolveLocalWebuiUrl()`.
 */
export function resolveTailscaleWebuiUrl(container: WebuiContainerInput): string | null {
  const tsTpl = container.labels?.['net.unraid.docker.tailscale.webui']?.trim();
  if (!container.webui?.trim() || !tsTpl || !tsTpl.includes('[hostname][magicdns]')) return null;

  const ts = container.tailscale;
  if (!ts?.magicDnsEnabled) return null;

  const dns = ts.dnsName?.trim().replace(/\.+$/, '');
  if (!dns || !DNS_HOSTNAME.test(dns)) return null;

  const resolved = tsTpl
    .replace(/\[hostname\]\[magicdns\]/g, dns)
    .replace(/\[IP\]/g, dns)
    .replace(/\[PORT:(\d{1,5})\]/g, '443');

  if (UNREPLACED_TS_TOKEN.test(resolved)) return null;
  return validateSafeHttpUrl(resolved);
}

/**
 * Resolve the container's standard WebUI link, filling `[IP]` according to
 * `opts.nonTailscaleHost` (defaulting to `window.location.hostname`) and
 * `[PORT:n]` from published ports. Non-templated literal URLs (e.g.
 * `https://app.example.com`) pass through unchanged after scheme validation.
 *
 * A container that joins another container's network has no address or ports
 * of its own, so both come from `opts.networkOwner`.
 */
export function resolveLocalWebuiUrl(container: WebuiContainerInput, opts: WebuiUrlOptions = {}): string | null {
  const tpl = container.webui?.trim();
  if (!tpl) return null;

  const network = opts.networkOwner ?? container;
  const dedicatedIp = dedicatedL2ContainerIp(network);
  let rawHost: string;
  if (dedicatedIp) {
    rawHost = dedicatedIp;
  } else if (opts.nonTailscaleHost === 'tailscale') {
    rawHost = opts.tailscaleHost?.trim() || window.location.hostname;
  } else if (opts.nonTailscaleHost === 'lan') {
    rawHost = opts.lanIp?.trim() || window.location.hostname;
  } else {
    rawHost = window.location.hostname;
  }

  const host = formatUrlHost(rawHost);
  const withHost = tpl.replace(/\[IP\]/g, host);
  // Published ports exist only on the server's address. On its own IP the
  // container answers on the container port, even when a second bridge network
  // publishes that port on the server. A template can also name the server
  // itself, and then the published port is the right one.
  const onOwnIp = !!dedicatedIp && withHost.includes(host);
  const resolved = fillWebuiPorts(withHost, onOwnIp ? [] : network.ports);
  return validateSafeHttpUrl(resolved);
}

/**
 * The container's primary WebUI link: when `opts.useTailscaleWebui` is on and
 * the container exposes a Tailscale Serve/Funnel URL and its node is not
 * known to be offline, returns that URL;
 * otherwise resolves `container.webui` via `resolveLocalWebuiUrl()`.
 */
export function containerWebuiUrl(container: WebuiContainerInput, opts: WebuiUrlOptions = {}): string | null {
  // An offline Tailscale node cannot serve the page, so it never becomes the
  // primary link. `online: null` (unknown) still counts as usable.
  if (opts.useTailscaleWebui && container.tailscale?.online !== false) {
    const tsUrl = resolveTailscaleWebuiUrl(container);
    if (tsUrl) return tsUrl;
  }
  return resolveLocalWebuiUrl(container, opts);
}

/**
 * Tooltip for a disabled WebUI icon: distinguishes a configured container that
 * is simply stopped from one whose WebUI is not a usable link, and from one
 * with no WebUI configured at all.
 */
export function containerWebuiDisabledTitle(
  container: WebuiContainerInput & Pick<Container, 'name'>,
  opts: WebuiUrlOptions = {},
): string {
  if (containerWebuiUrl(container, opts)) return `${container.name} is not running, so its WebUI is unavailable.`;
  return container.webui?.trim()
    ? 'The WebUI address is not a valid link. It must start with http:// or https://.'
    : "No WebUI configured. Set the WebUI field in the container's Unraid template to enable this.";
}

/**
 * Running, and not a process that exited while Docker still lists it as
 * running. What the running counts count: a dead database must not make its
 * folder read as fully running next to its own crashed pill.
 */
export function isRunningContainer(container: Pick<Container, 'state' | 'processExited'>): boolean {
  return container.state === 'running' && !container.processExited;
}

/** Running or paused. "Hide stopped" keeps these, because both are alive. */
export function isAliveContainer(container?: Pick<Container, 'state'>): boolean {
  return container?.state === 'running' || container?.state === 'paused';
}

/** Unraid's edit form, or null when Unraid does not manage the container. */
export function containerEditUrl(container: Pick<Container, 'managed' | 'name'>): string | null {
  if (container.managed !== 'dockerman') return null;
  return `/Docker/UpdateContainer?xmlTemplate=edit:/boot/config/plugins/dockerMan/templates-user/my-${container.name}.xml`;
}

/**
 * Open Unraid's console or log terminal. `openTerminal` comes from dockerMan's
 * docker.js, which both the Docker page and the Dashboard load.
 */
export function openContainerTerminal(name: string, mode: 'console' | 'logs'): void {
  const more = mode === 'logs' ? '.log' : 'sh';
  const parentWindow = window.parent as typeof window & { openTerminal?: (tag: string, name: string, more: string) => void };
  if (parentWindow?.openTerminal) {
    parentWindow.openTerminal('docker', name, more);
  } else {
    // Fallback: open directly (dev mode or not in iframe)
    const suffix = mode === 'logs' ? `${encodeURIComponent(name)}.log` : encodeURIComponent(name);
    window.open(`/logterminal/${suffix}/`, '_blank');
  }
}
