import type { ContainerPort, HostPortBinding } from '@/stores/docker';

export interface PortMapping {
  containerPort: number;
  type: string;
  /** Null when the port is exposed by the image but not published on the host. */
  hostPort: number | null;
  /** Host addresses the port is bound on, IPv4 first. Empty when unpublished. */
  hostIps: string[];
}

interface PortSource {
  ports?: ContainerPort[];
  hostPorts?: HostPortBinding[];
}

const ANY_IPV4 = '0.0.0.0';
const ANY_IPV6 = '::';

/**
 * Every port of a container, one entry per mapping.
 *
 * Docker lists a port published on all addresses twice, once for `0.0.0.0` and
 * once for `::`. Those two are one mapping, so they share an entry. Bindings on
 * specific addresses stay apart.
 *
 * The live list says where a port is really bound. A stopped container has no
 * live bindings, so its configured ones (`hostPorts`) are used instead.
 */
export function portMappings({ ports = [], hostPorts = [] }: PortSource): PortMapping[] {
  const mappings = new Map<string, PortMapping>();

  const add = (containerPort: number, type: string, hostPort: number | null, hostIp: string) => {
    const ip = hostIp || ANY_IPV4;
    const scope = ip === ANY_IPV4 || ip === ANY_IPV6 ? 'any' : ip;
    const key = `${containerPort}/${type}/${hostPort ?? ''}/${hostPort === null ? '' : scope}`;
    let mapping = mappings.get(key);
    if (!mapping) {
      mapping = { containerPort, type, hostPort, hostIps: [] };
      mappings.set(key, mapping);
    }
    if (hostPort === null || mapping.hostIps.includes(ip)) return;
    if (ip === ANY_IPV4) mapping.hostIps.unshift(ip);
    else mapping.hostIps.push(ip);
  };

  const portKey = (port: number, type: string) => `${port}/${type}`;
  const live = new Set(ports.filter((p) => p.PublicPort).map((p) => portKey(p.PrivatePort, p.Type)));
  const listed = new Set(ports.map((p) => portKey(p.PrivatePort, p.Type)));

  for (const p of ports) {
    if (p.PublicPort) {
      add(p.PrivatePort, p.Type, p.PublicPort, p.IP);
      continue;
    }
    if (live.has(portKey(p.PrivatePort, p.Type))) continue;
    const configured = hostPorts.filter((b) => b.containerPort === p.PrivatePort && b.type === p.Type);
    if (configured.length === 0) add(p.PrivatePort, p.Type, null, '');
    for (const b of configured) add(b.containerPort, b.type, b.hostPort, b.hostIp);
  }

  for (const b of hostPorts) {
    if (!listed.has(portKey(b.containerPort, b.type))) add(b.containerPort, b.type, b.hostPort, b.hostIp);
  }

  return [...mappings.values()];
}

/** `8080/tcp -> 0.0.0.0:8081, [::]:8081`, or just `8080/tcp` when unpublished. */
export function formatPortMapping(m: PortMapping): string {
  const target = `${m.containerPort}/${m.type}`;
  if (m.hostPort === null) return target;
  const hosts = m.hostIps.map((ip) => `${ip.includes(':') ? `[${ip}]` : ip}:${m.hostPort}`);
  return `${target} -> ${hosts.join(', ')}`;
}

/** The distinct host ports in list order, cut to `max` with a `+N` for the rest. */
export function compactHostPorts(ports: ContainerPort[] | undefined, max = 3): string {
  const unique = [...new Set((ports ?? []).flatMap((p) => (p.PublicPort ? [p.PublicPort] : [])))];
  const shown = unique.slice(0, max).join(', ');
  return unique.length > max ? `${shown} +${unique.length - max}` : shown;
}
