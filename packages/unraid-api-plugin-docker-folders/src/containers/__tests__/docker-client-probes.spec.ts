import { describe, expect, it } from 'vitest';

import { listWithoutProbes } from '../docker-client.js';
import type { DockerListContainer } from '../docker-client.js';

function listed(id: string, name: string, labels: Record<string, string>): DockerListContainer {
    return { Id: id, Names: [`/${name}`], Image: 'app:1', State: 'running', Status: 'Up', Labels: labels };
}

const all = [listed('a', 'app', { x: 'y' }), listed('p', 'app-dfm-probe-1700000000', { 'net.dfm.probe': '1' })];

describe('listWithoutProbes', () => {
    it('hides a volume probe from every ordinary list', async () => {
        const list = await listWithoutProbes(async () => all, { all: true });
        expect(list.map((c) => c.Id)).toEqual(['a']);
    });

    it('hides a probe from a list that filters on another label', async () => {
        const list = await listWithoutProbes(async () => all, { all: true, filters: { label: ['x=y'] } });
        expect(list.map((c) => c.Id)).toEqual(['a']);
    });

    it('shows probes to the sweep that asks for the probe label', async () => {
        const list = await listWithoutProbes(async () => [all[1]], { all: true, filters: { label: ['net.dfm.probe=1'] } });
        expect(list.map((c) => c.Id)).toEqual(['p']);
    });

    it('does not show probes to a caller whose label only starts like the probe label', async () => {
        const list = await listWithoutProbes(async () => all, { all: true, filters: { label: ['net.dfm.probe.run=1'] } });
        expect(list.map((c) => c.Id)).toEqual(['a']);
    });
});
