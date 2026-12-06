import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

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
        labelMatches: { id: string; name: string; created: number; oneoff?: boolean }[];
        templateModes: Raw;
        compose: Raw | false;
        expected: { modes: Raw; error: string | null };
        labelsAsked: Raw[];
        composeAsked: Raw[];
    }[];
    dependentsByParent: { name: string; parents: { id: string; name: string }[]; inspects: Raw[]; expected: Raw }[];
    orderParentsFirst: { name: string; targets: { id: string; name: string }[]; inspects: Raw[]; expected: string[] }[];
}

const path = resolve(fileURLToPath(import.meta.url), '../php-dependents.fixture.json');
const fixture = JSON.parse(readFileSync(path, 'utf8')) as Fixture;

// Compose cases name files under {TMP}: a real directory with the two files.
const tmp = mkdtempSync(resolve(tmpdir(), 'dfm-parity-'));
writeFileSync(resolve(tmp, 'compose.yaml'), 'services: {}\n');
writeFileSync(resolve(tmp, 'override.yaml'), 'services: {}\n');
writeFileSync(resolve(tmp, 'app.env'), 'KEY=1\n');
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const withTmp = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll('{TMP}', JSON.stringify(tmp).slice(1, -1)));

describe('shared namespaces: fixtures from PHP', () => {
    it.each(fixture.parseSharedModes.map((c) => [c.extraParams || '(empty)', c] as const))('parses %s', (_n, c) => {
        expect(parseSharedModes(c.extraParams)).toEqual(c.modes);
    });

    it.each(fixture.plan.map((c) => [c.name, withTmp(c)] as const))('preflight: %s', async (_n, c) => {
        const asked: Raw[] = [];
        const composeAsked: Raw[] = [];
        const result = await planSharedNamespaces(
            c.inspect,
            async (ref) => c.known[ref] ?? null,
            async (labels) => {
                asked.push(labels);
                return c.labelMatches;
            },
            c.templateModes,
            async (request) => {
                composeAsked.push(request);
                return c.compose === false ? null : c.compose;
            },
        );
        expect(result).toEqual(c.expected);
        expect(asked).toEqual(c.labelsAsked);
        expect(composeAsked).toEqual(c.composeAsked);
    });

    it.each(fixture.dependentsByParent.map((c) => [c.name, c] as const))('dependents: %s', (_n, c) => {
        expect(dependentsByParent(c.parents, c.inspects)).toEqual(c.expected);
    });

    it.each(fixture.orderParentsFirst.map((c) => [c.name, c] as const))('batch order: %s', (_n, c) => {
        expect(orderParentsFirst(c.targets, c.inspects).map((t) => t.name)).toEqual(c.expected);
    });
});
