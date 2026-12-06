import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { dependentFailureMessage, dependentImageNote, recreatedDependentIds, recreateWithDependents, type DependentResult } from '../recreate-dependents.js';
import { orderParentsFirst } from '../shared-namespaces.js';

type Field = 'NetworkMode' | 'IpcMode' | 'PidMode';
const FIELDS: Field[] = ['NetworkMode', 'IpcMode', 'PidMode'];

interface Scenario {
    name: string;
    /** name => the parent each mode joins, by name, and whether it runs (default true) */
    containers: Record<string, Partial<Record<Field, string>> & { running?: boolean }>;
    /** stopping X kills these, as stopping a PID-namespace parent does */
    dies?: Record<string, string[]>;
    fail?: string[];
    throw?: string[];
    /** a batch of targets, in the order given; default: just P */
    batch?: string[];
    expect: {
        success: boolean;
        targetsRecreated?: string[];
        containers: Record<string, Partial<Record<Field, string>> & { generation: number; running: boolean }>;
        dependents: { name: string; parent: string; success: boolean; error?: string }[];
    };
}

// The same scenarios tests/php/RecreateDependentsTest.php runs.
const scenarios: Scenario[] = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../../../tests/fixtures/dependents-scenarios.json', import.meta.url)), 'utf8')
);

interface Box {
    id: string;
    name: string;
    gen: number;
    running: boolean;
    modes: Partial<Record<Field, string>>;
}

/**
 * A fake Docker that behaves like the real one where it matters: a container
 * stores its parent's id, a recreate gives a new id, the preflight fails on a
 * parent that is gone, a stop kills the containers in `dies`, and a failed
 * recreate rolls back.
 */
function fakeDocker(s: Scenario) {
    const boxes: Box[] = Object.entries(s.containers).map(([name, c]) => ({ id: `${name}-0`, name, gen: 0, running: c.running ?? true, modes: {} }));
    const find = (ref: string) => boxes.find((b) => b.id === ref || b.name === ref);
    for (const [name, c] of Object.entries(s.containers)) {
        for (const f of FIELDS) if (c[f]) find(name)!.modes[f] = `${c[f]}-0`;
    }
    const inspect = (b: Box) => ({
        Id: b.id,
        Name: `/${b.name}`,
        Image: `sha256:${b.name}`,
        Config: { Image: `${b.name}:latest` },
        HostConfig: Object.fromEntries(Object.entries(b.modes).map(([f, id]) => [f, `container:${id}`])),
        State: { Running: b.running },
    });
    const client = {
        inspectOrNull: async (ref: string) => {
            const b = find(ref);
            return (b ? inspect(b) : null) as never;
        },
        inspectAll: async () => boxes.map(inspect) as never,
        recreateContainer: async (id: string, renames: Record<string, string> = {}) => {
            const b = find(id);
            if (!b) return { success: false, newId: null, error: `no such container ${id}` };
            if (s.throw?.includes(b.name)) throw new Error(`list failed ${b.name}`);
            const modes: Box['modes'] = {};
            for (const [f, ref] of Object.entries(b.modes) as [Field, string][]) {
                const parent = find(renames[ref] ?? ref);
                if (!parent) return { success: false, newId: null, error: `${f} parent gone` };
                modes[f] = parent.id;
            }
            const wasRunning = b.running;
            b.running = false;
            for (const name of s.dies?.[b.name] ?? []) find(name)!.running = false;
            if (s.fail?.includes(b.name)) {
                b.running = wasRunning;
                return { success: false, newId: null, error: `boom ${b.name}` };
            }
            Object.assign(b, { id: `${b.name}-${b.gen + 1}`, gen: b.gen + 1, modes, running: wasRunning });
            return { success: true, newId: b.id, error: null };
        },
        startContainer: async (id: string) => {
            find(id)!.running = true;
        },
    };
    return { client, boxes, find };
}

describe('recreateWithDependents: shared scenarios', () => {
    it.each(scenarios.map((s) => [s.name, s] as const))('%s', async (_name, s) => {
        const { client, boxes, find } = fakeDocker(s);
        const targets = (s.batch ?? ['P']).map((name) => ({ id: find(name)!.id, name }));
        const ordered = orderParentsFirst(targets, await client.inspectAll());
        const done = new Set<string>();
        const recreatedTargets: string[] = [];
        const dependents: DependentResult[] = [];
        let success = true;
        for (const t of ordered) {
            if (done.has(t.id)) continue; // the batch loop in updates.service.ts
            recreatedTargets.push(t.name);
            const result = await recreateWithDependents(client, () => {}, t.name, t.id);
            success &&= result.success;
            dependents.push(...result.dependents);
            for (const id of recreatedDependentIds(result.dependents)) done.add(id);
        }

        expect(success).toBe(s.expect.success);
        if (s.expect.targetsRecreated) expect(recreatedTargets).toEqual(s.expect.targetsRecreated);
        const state = Object.fromEntries(
            boxes.map((b) => [
                b.name,
                {
                    generation: b.gen,
                    running: b.running,
                    ...Object.fromEntries(Object.entries(b.modes).map(([f, id]) => [f, boxes.find((p) => p.id === id)?.name ?? '(gone)'])),
                },
            ])
        );
        expect(state).toEqual(s.expect.containers);
        expect(dependents.map(({ name, parent, success, error }) => ({ name, parent, success, ...(error ? { error } : {}) }))).toEqual(
            s.expect.dependents
        );
    });
});

describe('recreateWithDependents: the image a dependent moved to', () => {
    it('reports the image reference, and whether the build changed', async () => {
        const images: Record<string, { Image: string; Config: { Image: string } }> = {
            C: { Image: 'sha256:old', Config: { Image: 'c:1' } },
            'new-C': { Image: 'sha256:new', Config: { Image: 'c:1' } },
        };
        const inspect = (id: string) => ({ Id: id, Name: `/${id}`, State: { Running: true }, ...(images[id] ?? { Image: 'sha256:p' }) });
        const client = {
            inspectOrNull: async (id: string) => inspect(id) as never,
            inspectAll: async () => [inspect('P'), { ...inspect('C'), Name: '/child', HostConfig: { NetworkMode: 'container:P' } }] as never,
            recreateContainer: async (id: string) => ({ success: true, newId: `new-${id}`, error: null }),
            startContainer: async () => {},
        };

        const result = await recreateWithDependents(client, () => {}, 'parent', 'P');

        expect(result.dependents[0]).toMatchObject({ name: 'child', image: 'c:1', imageChanged: true });
    });
});

describe('recreateWithDependents: a dependent whose inspect fails after its recreate', () => {
    it('starts one that ran before, since a missing inspect proves nothing, and leaves a stopped one alone', async () => {
        const started: string[] = [];
        const kids = [
            { id: 'A', name: 'ran', running: true },
            { id: 'B', name: 'stopped', running: false },
        ];
        const client = {
            // The recreated dependents cannot be inspected; the parent and the old ones can.
            inspectOrNull: async (id: string) =>
                (id === 'new-A' || id === 'new-B'
                    ? null
                    : { Id: id, Name: '/parent', Image: 'sha256:p', State: { Running: true } }) as never,
            inspectAll: async () =>
                [
                    { Id: 'P', Name: '/parent', State: { Running: true } },
                    ...kids.map((k) => ({
                        Id: k.id,
                        Name: `/${k.name}`,
                        HostConfig: { NetworkMode: 'container:P' },
                        State: { Running: k.running },
                    })),
                ] as never,
            recreateContainer: async (id: string) => ({ success: true, newId: `new-${id}`, error: null }),
            startContainer: async (id: string) => {
                started.push(id);
            },
        };

        const result = await recreateWithDependents(client, () => {}, 'parent', 'P');

        expect(started).toEqual(['new-A']);
        expect(result.dependents.map((d) => d.success)).toEqual([true, true]);
    });
});

describe('recreatedDependentIds', () => {
    it('lists every dependent the recreate tried, so a batch does not retry one without its parent renames', () => {
        const dep = (id: string, recreated: boolean, success: boolean) => ({
            id,
            name: id,
            parent: 'p',
            recreated,
            success,
            error: null,
        });
        expect(
            recreatedDependentIds([dep('ok', true, true), dep('nostart', true, false), dep('failed', false, false), dep('', false, false)])
        ).toEqual(['ok', 'nostart', 'failed']);
    });
});

describe('dependentImageNote', () => {
    const dep = (recreated: boolean, imageChanged: boolean) => ({
        id: 'c',
        name: 'c',
        parent: 'p',
        recreated,
        success: recreated,
        error: null,
        imageChanged,
    });
    it('says a recreated dependent also moved to a newer build, and only then', () => {
        expect(dependentImageNote(dep(true, false))).toBe('');
        expect(dependentImageNote(dep(false, true))).toBe('');
        expect(dependentImageNote(dep(true, true))).toContain('newer build');
    });
});

describe('recreateWithDependents: a parent whose recreate fails', () => {
    function build(startFails: boolean) {
        const started: string[] = [];
        const logged: string[] = [];
        const client = {
            // The dependent cannot be inspected: no proof it still runs.
            inspectOrNull: async (id: string) => (id === 'A' ? null : { Id: id, Name: '/parent', State: { Running: true } }) as never,
            inspectAll: async () =>
                [
                    { Id: 'P', Name: '/parent', State: { Running: true } },
                    { Id: 'A', Name: '/ran', HostConfig: { NetworkMode: 'container:P' }, State: { Running: true } },
                ] as never,
            recreateContainer: async () => ({ success: false, newId: null, error: 'boom' }),
            startContainer: async (id: string) => {
                started.push(id);
                if (startFails) throw new Error('cannot start');
            },
        };
        return { client, started, logged };
    }

    it('starts a dependent that ran before even when its inspect fails', async () => {
        const { client, started, logged } = build(false);
        await recreateWithDependents(client, (l) => logged.push(l), 'parent', 'P');
        expect(started).toEqual(['A']);
        expect(logged.some((l) => l.includes('WARN'))).toBe(false);
    });

    it('logs a RECREATE WARN when that start fails', async () => {
        const { client, logged } = build(true);
        await recreateWithDependents(client, (l) => logged.push(l), 'parent', 'P');
        expect(logged.some((l) => l.startsWith('RECREATE WARN ran') && l.includes('cannot start'))).toBe(true);
    });
});

describe('dependentFailureMessage', () => {
    it('names a dependent that was not recreated', () => {
        const dep = { id: 'A', name: 'child', parent: 'parent', recreated: false, success: false, error: 'boom' };
        expect(dependentFailureMessage(dep)).toBe('parent was updated, but child (it joins parent) was not recreated: boom');
    });

    it('says the lookup failed, without a blank name, for the entry with no id', async () => {
        const client = {
            inspectOrNull: async (id: string) => ({ Id: id, Name: '/parent', State: { Running: true } }) as never,
            inspectAll: async () => {
                throw new Error('daemon busy');
            },
            recreateContainer: async () => ({ success: true, newId: 'new-P', error: null }),
            startContainer: async () => {},
        };
        const result = await recreateWithDependents(client, () => {}, 'parent', 'P');
        expect(result.dependents.map(dependentFailureMessage)).toEqual(['parent was updated, but its dependents could not be looked up: daemon busy']);
    });
});
