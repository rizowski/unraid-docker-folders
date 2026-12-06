import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
    dependentsByParent,
    orderParentsFirst,
    parseSharedModes,
    planSharedNamespaces,
} from '../shared-namespaces.js';

/**
 * PHP's answers for the shared-namespace code, produced by
 * `scripts/dependents-oracle.php` from `DockerClient` and `config.php`. The
 * plugin's port must give the same answer for the same input.
 */
type Raw = Record<string, any>;

interface Fixture {
    parseSharedModes: { extraParams: string; modes: Raw }[];
    plan: {
        name: string;
        inspect: Raw;
        known: Record<string, Raw>;
        labelMatches: { id: string; name: string }[];
        templateModes: Raw;
        expected: { modes: Raw; error: string | null };
        labelsAsked: Raw[];
    }[];
    dependentsByParent: { name: string; parents: { id: string; name: string }[]; inspects: Raw[]; expected: Raw }[];
    orderParentsFirst: { name: string; targets: { id: string; name: string }[]; inspects: Raw[]; expected: string[] }[];
}

const path = resolve(fileURLToPath(import.meta.url), '../php-dependents.fixture.json');
const fixture = JSON.parse(readFileSync(path, 'utf8')) as Fixture;

describe('shared namespaces: fixtures from PHP', () => {
    it.each(fixture.parseSharedModes.map((c) => [c.extraParams || '(empty)', c] as const))('parses %s', (_n, c) => {
        expect(parseSharedModes(c.extraParams)).toEqual(c.modes);
    });

    it.each(fixture.plan.map((c) => [c.name, c] as const))('preflight: %s', async (_n, c) => {
        const asked: Raw[] = [];
        const result = await planSharedNamespaces(
            c.inspect,
            async (ref) => c.known[ref] ?? null,
            async (labels) => {
                asked.push(labels);
                return c.labelMatches;
            },
            c.templateModes,
        );
        expect(result).toEqual(c.expected);
        expect(asked).toEqual(c.labelsAsked);
    });

    it.each(fixture.dependentsByParent.map((c) => [c.name, c] as const))('dependents: %s', (_n, c) => {
        expect(dependentsByParent(c.parents, c.inspects)).toEqual(c.expected);
    });

    it.each(fixture.orderParentsFirst.map((c) => [c.name, c] as const))('batch order: %s', (_n, c) => {
        expect(orderParentsFirst(c.targets, c.inspects).map((t) => t.name)).toEqual(c.expected);
    });
});
