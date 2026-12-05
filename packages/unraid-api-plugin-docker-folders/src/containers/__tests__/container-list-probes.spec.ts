import { describe, expect, it } from 'vitest';

import type { DockerClient, DockerListContainer } from '../docker-client.js';
import { ContainerListService } from '../container-list.service.js';
import type { ContainerWatchService } from '../container-watch.service.js';

function listed(id: string, name: string, labels: Record<string, string>): DockerListContainer {
    return { Id: id, Names: [`/${name}`], Image: 'app:1', State: 'running', Status: 'Up', Labels: labels };
}

describe('ContainerListService: volume probes', () => {
    it('leaves a probe of a recreate out of the list', async () => {
        const docker = {
            listContainers: async () => [
                listed('a', 'app', { x: 'y' }),
                listed('p', 'app-dfm-probe-1700000000', { 'net.dfm.probe': '1' }),
            ],
            getContainer: () => ({ inspect: () => Promise.reject(new Error('not used here')) }),
        } as unknown as DockerClient;
        const watch = { findings: () => ({}) } as unknown as ContainerWatchService;

        const list = await new ContainerListService(docker, watch).listContainers();

        expect(list.map((c) => c.name)).toEqual(['app']);
    });
});
