import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { dependentImageNote, recreatedDependentIds, recreateWithDependents } from '../recreate-dependents.js';

interface Scenario {
    name: string;
    tree: Record<string, string[]>;
    dies: Record<string, string[]>;
    fail: string[];
    throw: string[];
    success: boolean;
    events: string[];
    renames?: Record<string, string[]>;
    dependents: { name: string; success: boolean; error?: string }[];
}

// The same scenarios tests/php/RecreateDependentsTest.php runs.
const scenarios: Scenario[] = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../../../tests/fixtures/dependents-scenarios.json', import.meta.url)), 'utf8')
);

/**
 * A stateful fake: a recreate of X leaves `new-X` running when X ran, and kills
 * the containers in `dies[X]`, as stopping a PID-namespace parent does.
 * `findDependents` reports each child's state as it is at that moment.
 */
function chain(s: Scenario) {
    const running: Record<string, boolean> = {};
    for (const [parent, kids] of Object.entries(s.tree)) {
        running[parent] ??= true;
        for (const kid of kids) running[kid] = true;
    }
    const events: string[] = [];
    const argc: Record<string, number> = {};
    const renamed: Record<string, string[]> = {};
    const client = {
        inspectOrNull: async (id: string) => ({ Id: id, State: { Running: running[id] ?? false } }) as never,
        findDependents: async (parents: { id: string; name: string }[]) =>
            Object.fromEntries(
                parents.map((p) => [p.id, (s.tree[p.id] ?? []).map((kid) => ({ id: kid, name: `n-${kid}`, running: running[kid] }))])
            ),
        recreateContainer: async (id: string, ...rest: unknown[]) => {
            events.push(`recreate ${id}`);
            argc[id] = 1 + rest.length;
            renamed[id] = Object.keys((rest[0] ?? {}) as Record<string, string>).sort();
            if (s.throw.includes(id)) throw new Error(`list failed ${id}`);
            const wasRunning = running[id] ?? false;
            for (const dead of s.dies[id] ?? []) running[dead] = false;
            if (s.fail.includes(id)) return { success: false, newId: null, error: `boom ${id}` };
            running[`new-${id}`] = wasRunning;
            return { success: true, newId: `new-${id}`, error: null };
        },
        startContainer: async (id: string) => {
            events.push(`start ${id}`);
            running[id] = true;
        },
    };
    return { client, events, argc, renamed };
}

describe('recreateWithDependents: shared scenarios', () => {
    it.each(scenarios.map((s) => [s.name, s] as const))('%s', async (_name, s) => {
        const { client, events, argc, renamed } = chain(s);

        const result = await recreateWithDependents(client, () => {}, 'parent', 'P');

        expect(result.success).toBe(s.success);
        expect(events).toEqual(s.events);
        // A dependent is recreated on its tag's current build: nothing else is passed.
        for (const [id, n] of Object.entries(argc)) expect(n, `recreateContainer arguments for ${id}`).toBeLessThanOrEqual(2);
        for (const [id, parents] of Object.entries(s.renames ?? {})) expect(renamed[id], `parents renamed for ${id}`).toEqual(parents);
        expect(result.dependents.map((d) => d.name)).toEqual(s.dependents.map((d) => d.name));
        expect(result.dependents.map((d) => d.success)).toEqual(s.dependents.map((d) => d.success));
        s.dependents.forEach((expected, i) => {
            if (expected.error) expect(result.dependents[i].error).toBe(expected.error);
        });
    });
});

describe('recreateWithDependents: the image a dependent moved to', () => {
    it('reports the image reference, and whether the build changed', async () => {
        const images: Record<string, { Image: string; Config: { Image: string } }> = {
            C: { Image: 'sha256:old', Config: { Image: 'c:1' } },
            'new-C': { Image: 'sha256:new', Config: { Image: 'c:1' } },
        };
        const client = {
            inspectOrNull: async (id: string) => ({ Id: id, State: { Running: true }, ...(images[id] ?? { Image: 'sha256:p' }) }) as never,
            findDependents: async (parents: { id: string }[]) => ({
                [parents[0].id]: parents[0].id === 'P' ? [{ id: 'C', name: 'child', running: true }] : [],
            }),
            recreateContainer: async (id: string) => ({ success: true, newId: `new-${id}`, error: null }),
            startContainer: async () => {},
        };

        const result = await recreateWithDependents(client, () => {}, 'parent', 'P');

        expect(result.dependents[0]).toMatchObject({ name: 'child', image: 'c:1', imageChanged: true });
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
