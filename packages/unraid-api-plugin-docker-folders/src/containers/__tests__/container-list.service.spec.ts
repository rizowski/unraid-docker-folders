import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../unraid-templates.js', () => ({
    readAutostartMap: vi.fn(() => new Map()),
}));

vi.mock('../../util/tailscale.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../util/tailscale.js')>();
    return {
        ...actual,
        readContainerTailscaleMap: vi.fn(() => ({ valid: false, map: new Map() })),
        getHostTailscalePeers: vi.fn(async () => new Map()),
    };
});

import { getHostTailscalePeers, readContainerTailscaleMap } from '../../util/tailscale.js';
import { ContainerListService } from '../container-list.service.js';
import type { ContainerWatchService } from '../container-watch.service.js';
import type { DockerClient, DockerListContainer } from '../docker-client.js';

const mockReadCache = vi.mocked(readContainerTailscaleMap);
const mockGetPeers = vi.mocked(getHostTailscalePeers);

function makeDocker(
    containers: DockerListContainer[],
    networks: { Name: string; Id?: string; Driver: string }[] = [{ Name: 'bridge', Driver: 'bridge' }]
): DockerClient {
    return {
        listContainers: async () => containers,
        listNetworks: async () => networks,
        getContainer: () => ({
            inspect: async () => ({
                Image: 'sha256:abc',
                Config: { Image: 'img-app:latest' },
                HostConfig: { IpcMode: 'container:id-vpn', PidMode: 'container:id-vpn' },
            }),
        }),
    } as unknown as DockerClient;
}

const watch = { findings: () => ({}) } as unknown as ContainerWatchService;

describe('ContainerListService', () => {
    beforeEach(() => {
        mockReadCache.mockReset().mockReturnValue({ valid: false, map: new Map() });
        mockGetPeers.mockReset().mockResolvedValue(new Map());
    });

    it('reports ipcMode, pidMode, and networkDriver alongside networkMode', async () => {
        const docker = makeDocker(
            [
                {
                    Id: 'id-app',
                    Names: ['/app'],
                    Image: 'img-app:latest',
                    State: 'running',
                    Status: 'Up 1 hour',
                    HostConfig: { NetworkMode: 'container:id-vpn' },
                },
                {
                    Id: 'id-br0',
                    Names: ['/pihole'],
                    Image: 'pihole/pihole:latest',
                    State: 'running',
                    Status: 'Up 1 hour',
                    HostConfig: { NetworkMode: 'br0' },
                },
            ],
            [
                { Name: 'bridge', Driver: 'bridge' },
                { Name: 'br0', Driver: 'macvlan' },
            ]
        );

        const [app, pihole] = await new ContainerListService(docker, watch).listContainers();

        expect(app.networkMode).toBe('container:id-vpn');
        expect(app.networkDriver).toBe('');
        expect(app.ipcMode).toBe('container:id-vpn');
        expect(app.pidMode).toBe('container:id-vpn');
        expect(pihole.networkMode).toBe('br0');
        expect(pihole.networkDriver).toBe('macvlan');
    });

    it('reports the network name and driver of a container attached by network id', async () => {
        const id = '598ced5d99ed1f7be6b0d87d8314714e188171475bbf4d3221fc6c11136c9047';
        const attachedBy = (mode: string) => ({
            Id: `id-${mode}`,
            Names: ['/app'],
            Image: 'nginx:alpine',
            State: 'running',
            Status: 'Up 1 hour',
            HostConfig: { NetworkMode: mode },
        });
        const docker = makeDocker(
            [attachedBy(id), attachedBy(id.slice(0, 12))],
            [{ Name: 'br0', Id: id, Driver: 'macvlan' }]
        );

        for (const container of await new ContainerListService(docker, watch).listContainers()) {
            expect(container.networkMode).toBe('br0');
            expect(container.networkDriver).toBe('macvlan');
        }
    });

    it('falls back to empty networkDriver when docker.listNetworks() rejects', async () => {
        const docker = makeDocker([
            {
                Id: 'id-br0',
                Names: ['/pihole'],
                Image: 'pihole/pihole:latest',
                State: 'running',
                Status: 'Up 1 hour',
                HostConfig: { NetworkMode: 'br0' },
            },
        ]);
        docker.listNetworks = async () => {
            throw new Error('networks endpoint unavailable');
        };

        const [pihole] = await new ContainerListService(docker, watch).listContainers();

        expect(pihole.networkMode).toBe('br0');
        expect(pihole.networkDriver).toBe('');
    });

    it('attaches Tailscale status from Unraid cache without calling host peers', async () => {
        mockReadCache.mockReturnValue({
            valid: true,
            map: new Map([['grafana', { dnsName: 'grafana.example.ts.net', magicDnsEnabled: true, online: true }]]),
        });

        const docker = makeDocker([
            {
                Id: 'c1',
                Names: ['/grafana'],
                Image: 'grafana/grafana:latest',
                State: 'running',
                Status: 'Up 1 hour',
                Labels: { 'net.unraid.docker.tailscale.hostname': 'grafana' },
            },
            {
                Id: 'c2',
                Names: ['/absent'],
                Image: 'nginx:latest',
                State: 'running',
                Status: 'Up 1 hour',
                Labels: { 'net.unraid.docker.tailscale.hostname': 'absent' },
            },
        ]);

        const [grafana, absent] = await new ContainerListService(docker, watch).listContainers();

        expect(grafana.tailscale).toEqual({
            dnsName: 'grafana.example.ts.net',
            magicDnsEnabled: true,
            online: true,
        });
        expect(absent.tailscale).toBeNull();
        expect(mockGetPeers).not.toHaveBeenCalled();
    });

    it('falls back lazily to host peers once across multiple labeled containers when cache is invalid', async () => {
        mockReadCache.mockReturnValue({ valid: false, map: new Map() });
        mockGetPeers.mockResolvedValue(
            new Map([
                ['grafana', { dnsName: 'grafana.example.ts.net', magicDnsEnabled: true, online: true }],
                ['sonarr', { dnsName: 'sonarr.example.ts.net', magicDnsEnabled: true, online: true }],
            ])
        );

        const docker = makeDocker([
            {
                Id: 'c1',
                Names: ['/my-grafana'],
                Image: 'grafana/grafana:latest',
                State: 'running',
                Status: 'Up 1 hour',
                Labels: { 'net.unraid.docker.tailscale.hostname': 'Grafana' },
            },
            {
                Id: 'c2',
                Names: ['/sonarr'],
                Image: 'lscr.io/linuxserver/sonarr:latest',
                State: 'running',
                Status: 'Up 1 hour',
                Labels: {
                    'net.unraid.docker.tailscale.hostname': 'sonarr',
                    'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/',
                },
            },
            {
                Id: 'c3',
                Names: ['/missing'],
                Image: 'nginx:latest',
                State: 'running',
                Status: 'Up 1 hour',
                Labels: { 'net.unraid.docker.tailscale.hostname': 'unknown' },
            },
        ]);

        const [grafana, sonarr, missing] = await new ContainerListService(docker, watch).listContainers();

        expect(mockGetPeers).toHaveBeenCalledTimes(1);
        expect(grafana.tailscale?.dnsName).toBe('grafana.example.ts.net');
        expect(sonarr.tailscale?.dnsName).toBe('sonarr.example.ts.net');
        expect(missing.tailscale).toBeNull();
    });

    it('never calls getHostTailscalePeers when no containers have Tailscale labels', async () => {
        mockReadCache.mockReturnValue({ valid: false, map: new Map() });
        const docker = makeDocker([
            { Id: 'c1', Names: ['/plain'], Image: 'nginx:latest', State: 'running', Status: 'Up 1 hour', Labels: {} },
        ]);

        const [plain] = await new ContainerListService(docker, watch).listContainers();
        expect(plain.tailscale).toBeNull();
        expect(mockGetPeers).not.toHaveBeenCalled();
    });
});
