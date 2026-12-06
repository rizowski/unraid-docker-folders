import { describe, expect, it } from 'vitest';

import { ContainerListService } from '../container-list.service.js';
import type { ContainerWatchService } from '../container-watch.service.js';
import type { DockerClient } from '../docker-client.js';

describe('ContainerListService ipcMode and pidMode', () => {
    it('reports the join modes from inspect, next to the list networkMode', async () => {
        const docker = {
            listContainers: async () => [
                {
                    Id: 'id-app',
                    Names: ['/app'],
                    Image: 'img-app:latest',
                    State: 'running',
                    Status: 'Up 1 hour',
                    HostConfig: { NetworkMode: 'container:id-vpn' },
                },
            ],
            getContainer: () => ({
                inspect: async () => ({
                    Image: 'sha256:abc',
                    Config: { Image: 'img-app:latest' },
                    HostConfig: { IpcMode: 'container:id-vpn', PidMode: 'container:id-vpn' },
                }),
            }),
        } as unknown as DockerClient;
        const watch = { findings: () => ({}) } as unknown as ContainerWatchService;

        const [app] = await new ContainerListService(docker, watch).listContainers();

        expect(app.networkMode).toBe('container:id-vpn');
        expect(app.ipcMode).toBe('container:id-vpn');
        expect(app.pidMode).toBe('container:id-vpn');
    });
});
