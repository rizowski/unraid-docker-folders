import { describe, expect, it } from 'vitest';

import { listWithoutProbes } from '../docker-client.js';
import type { DockerListContainer } from '../docker-client.js';

function listed(id: string, name: string, labels: Record<string, string>, state = 'running'): DockerListContainer {
    return { Id: id, Names: [`/${name}`], Image: 'app:1', State: state, Status: 'Up', Labels: labels };
}

const RUN = { 'net.dfm.probe': '1', 'net.dfm.probe.run': '000000000001' };

const all = [
    listed('a', 'app', { x: 'y' }),
    listed('p', 'app-dfm-probe-000000000001', RUN, 'created'),
    listed('old-release', 'app-dfm-probe-1700000000', {}, 'created'),
    // a real container that merely carries the label, or a probe's name, is not a probe
    listed('labelled', 'real', RUN),
    listed('labelled-created', 'real-created', { 'net.dfm.probe': '1' }, 'created'),
    listed('started', 'app-dfm-probe-000000000009', RUN, 'running'),
    listed('no-run-label', 'app-dfm-probe-000000000008', {}, 'created'),
    listed('exited-probe', 'app-dfm-probe-000000000010', RUN, 'exited'),
    listed('exited-old-form', 'app-dfm-probe-1700000001', {}, 'exited'),
];

describe('listWithoutProbes', () => {
    it('hides a volume probe, and only by the rule, from every ordinary list', async () => {
        const list = await listWithoutProbes(async () => all, { all: true });
        expect(list.map((c) => c.Id)).toEqual(['a', 'labelled', 'labelled-created', 'started', 'no-run-label', 'exited-old-form']);
    });

    it('hides a probe from a list that filters on a label', async () => {
        const list = await listWithoutProbes(async () => all, { all: true, filters: { label: ['x=y'] } });
        expect(list.map((c) => c.Id)).not.toContain('p');
        expect(list.map((c) => c.Id)).not.toContain('old-release');
    });

    it('shows probes to the sweep that asks for the probe name', async () => {
        const list = await listWithoutProbes(async () => [all[1], all[2]], { all: true, filters: { status: ['created'], name: ['-dfm-probe-'] } });
        expect(list.map((c) => c.Id)).toEqual(['p', 'old-release']);
    });

    it('does not show probes to a caller whose name filter only looks similar', async () => {
        const list = await listWithoutProbes(async () => all, { all: true, filters: { name: ['-dfm-probe'] } });
        expect(list.map((c) => c.Id)).not.toContain('p');
    });
});
