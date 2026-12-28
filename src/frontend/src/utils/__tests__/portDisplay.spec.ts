import { describe, expect, it } from 'vitest';
import type { ContainerPort } from '@/stores/docker';
import { compactHostPorts, formatPortMapping, portMappings } from '../portDisplay';

const port = (IP: string, PrivatePort: number, PublicPort?: number, Type = 'tcp'): ContainerPort => ({ IP, PrivatePort, PublicPort, Type });
const bind = (hostIp: string, hostPort: number, containerPort: number, type = 'tcp') => ({ hostIp, hostPort, containerPort, type });
const lines = (source: Parameters<typeof portMappings>[0]) => portMappings(source).map(formatPortMapping);

describe('portMappings', () => {
  it('joins the IPv4 and IPv6 halves of one published port', () => {
    expect(lines({ ports: [port('0.0.0.0', 8080, 8081), port('::', 8080, 8081)], hostPorts: [bind('', 8081, 8080)] }))
      .toEqual(['8080/tcp -> 0.0.0.0:8081, [::]:8081']);
  });

  it('lists IPv4 first whatever order Docker used', () => {
    expect(lines({ ports: [port('::', 80, 80), port('0.0.0.0', 80, 80)] })).toEqual(['80/tcp -> 0.0.0.0:80, [::]:80']);
  });

  it('names the one address family a port is bound on', () => {
    expect(lines({ ports: [port('0.0.0.0', 80, 80), port('::', 81, 81)] })).toEqual(['80/tcp -> 0.0.0.0:80', '81/tcp -> [::]:81']);
  });

  it('keeps specific addresses, host ports and protocols apart', () => {
    expect(
      lines({
        ports: [port('127.0.0.1', 53, 53), port('192.0.2.10', 53, 53), port('0.0.0.0', 53, 5353), port('0.0.0.0', 53, 53, 'udp')],
        hostPorts: [bind('127.0.0.1', 53, 53), bind('192.0.2.10', 53, 53), bind('', 5353, 53), bind('', 53, 53, 'udp')],
      }),
    ).toEqual(['53/tcp -> 127.0.0.1:53', '53/tcp -> 192.0.2.10:53', '53/tcp -> 0.0.0.0:5353', '53/udp -> 0.0.0.0:53']);
  });

  it('marks an exposed port with no binding as unpublished', () => {
    expect(portMappings({ ports: [port('', 8000)] })).toEqual([{ containerPort: 8000, type: 'tcp', hostPort: null, hostIps: [], live: false }]);
  });

  it('tells a live binding from one that is only configured', () => {
    const source = { ports: [port('0.0.0.0', 80, 80), port('', 81)], hostPorts: [bind('', 80, 80), bind('', 8181, 81)] };
    expect(portMappings(source).map((m) => [m.hostPort, m.live])).toEqual([[80, true], [8181, false]]);
  });

  it('uses the configured bindings of a stopped container', () => {
    expect(lines({ ports: [port('', 80)], hostPorts: [bind('', 8080, 80), bind('', 8443, 443)] }))
      .toEqual(['80/tcp -> 0.0.0.0:8080', '443/tcp -> 0.0.0.0:8443']);
    expect(lines({ ports: [], hostPorts: [bind('', 8080, 80)] })).toEqual(['80/tcp -> 0.0.0.0:8080']);
  });
});

describe('compactHostPorts', () => {
  it('counts a port once and says how many more there are', () => {
    const ports = [6262, 8081, 8090, 8112, 8118].flatMap((p) => [port('0.0.0.0', p, p), port('::', p, p)]);
    expect(compactHostPorts(ports)).toBe('6262, 8081, 8090 +2');
    expect(compactHostPorts(ports.slice(0, 6))).toBe('6262, 8081, 8090');
  });

  it('is empty without published ports', () => {
    expect(compactHostPorts(undefined)).toBe('');
    expect(compactHostPorts([port('', 8000)])).toBe('');
  });
});
