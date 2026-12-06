import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { recreateWithDependents } from '../recreate-dependents.js';

interface Scenario {
    name: string;
    tree: Record<string, string[]>;
    dies: Record<string, string[]>;
    fail: string[];
    throw: string[];
    success: boolean;
    events: string[];
    keep: Record<string, boolean>;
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
    const keep: Record<string, boolean> = {};
    const client = {
        inspectOrNull: async (id: string) => ({ Id: id, State: { Running: running[id] ?? false } }) as never,
        findDependents: async (parents: { id: string; name: string }[]) =>
            Object.fromEntries(
                parents.map((p) => [p.id, (s.tree[p.id] ?? []).map((kid) => ({ id: kid, name: `n-${kid}`, running: running[kid] }))])
            ),
        recreateContainer: async (id: string, _renames: Record<string, string> = {}, keepImage = false) => {
            events.push(`recreate ${id}`);
            keep[id] = keepImage;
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
    return { client, events, keep };
}

describe('recreateWithDependents: shared scenarios', () => {
    it.each(scenarios.map((s) => [s.name, s] as const))('%s', async (_name, s) => {
        const { client, events, keep } = chain(s);

        const result = await recreateWithDependents(client, () => {}, 'parent', 'P');

        expect(result.success).toBe(s.success);
        expect(events).toEqual(s.events);
        for (const [id, expected] of Object.entries(s.keep)) expect(keep[id], `keepImage of ${id}`).toBe(expected);
        expect(result.dependents.map((d) => d.name)).toEqual(s.dependents.map((d) => d.name));
        expect(result.dependents.map((d) => d.success)).toEqual(s.dependents.map((d) => d.success));
        s.dependents.forEach((expected, i) => {
            if (expected.error) expect(result.dependents[i].error).toBe(expected.error);
        });
    });
});
