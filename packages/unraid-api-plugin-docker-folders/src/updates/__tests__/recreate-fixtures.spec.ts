import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type Dockerode from 'dockerode';
import { describe, expect, it } from 'vitest';

import { buildCreateBody, buildProbeBody, explicitVolumeNames, probeNeeded, probeOwnPaths } from '../recreate.service.js';

/**
 * The same fixtures `tests/php/DockerClientRecreateBodyTest.php` reads: for
 * the same inspect data, both backends must build the same create body.
 * NetworkingConfig is left out of the comparison: PHP's depends on the daemon
 * API version (below 1.44 it creates with the primary network and connects the
 * rest). The endpoint MACs have their own fixtures below.
 */
interface Case {
    name: string;
    inspect: Dockerode.ContainerInspectInfo;
    oldImageConfig: Record<string, unknown> | null;
    newImageConfig: Record<string, unknown> | null;
    image: string;
    probeMounts?: { Type: string; Name: string; Destination: string }[];
    /** Volume names the volumes-from sources show; null when a source cannot be inspected. */
    sourceMounts?: string[] | null;
    /** The probe cannot answer (a source cannot be inspected): the recreate fails before anything is stopped. */
    expectedProbeError?: boolean;
    expected?: Record<string, unknown>;
}

const fixturePath = resolve(fileURLToPath(import.meta.url), '../../../../../../tests/fixtures/recreate/cases.json');
const cases = JSON.parse(readFileSync(fixturePath, 'utf8')) as Case[];

const ownPaths = (c: Case): string[] =>
    probeOwnPaths(
        c.probeMounts ?? [],
        c.sourceMounts === undefined ? [] : c.sourceMounts,
        explicitVolumeNames(buildProbeBody(c.inspect as never, c.oldImageConfig, c.image))
    );

describe('recreate create body: fixtures shared with PHP', () => {
    it('has fixtures', () => {
        expect(cases.length).toBeGreaterThan(0);
    });

    it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        if (c.expectedProbeError) {
            expect(() => ownPaths(c)).toThrow(/could not be inspected/);
            return;
        }
        const body = buildCreateBody(c.inspect, 'app', c.oldImageConfig, c.newImageConfig, ownPaths(c));
        delete body.NetworkingConfig;
        expect(body).toEqual(c.expected);
    });
});

describe('recreate probe: skipping it loses no own path', () => {
    it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        const body = buildProbeBody(c.inspect as never, c.oldImageConfig, c.image);
        if (c.expectedProbeError) {
            expect(probeNeeded(body, c.newImageConfig)).toBe(true);
        } else if (!probeNeeded(body, c.newImageConfig)) {
            expect(ownPaths(c)).toEqual([]);
        }
    });
});

interface ProbeCase {
    name: string;
    inspect: Dockerode.ContainerInspectInfo;
    oldImageConfig: Record<string, unknown> | null;
    newImageConfig: Record<string, unknown> | null;
    image: string;
    expectedBody: Record<string, unknown>;
    needed: boolean;
}

const probePath = resolve(fileURLToPath(import.meta.url), '../../../../../../tests/fixtures/recreate/probe.json');
const probeCases = JSON.parse(readFileSync(probePath, 'utf8')) as ProbeCase[];

describe('recreate probe body and need: fixtures shared with PHP', () => {
    it.each(probeCases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        const body = buildProbeBody(c.inspect as never, c.oldImageConfig, c.image);
        expect(body).toEqual(c.expectedBody);
        expect(probeNeeded(body, c.newImageConfig)).toBe(c.needed);
    });
});

describe('buildCreateBody', () => {
    it('takes the own paths as an argument: a default of [] would drop every anonymous volume', () => {
        // tsc (yarn type-check) fails here when the argument is optional again
        // @ts-expect-error the own paths are required
        const call = () => buildCreateBody({} as Dockerode.ContainerInspectInfo, 'app', null, null);
        expect(typeof call).toBe('function');
    });
});

interface MacCase {
    name: string;
    inspect: Dockerode.ContainerInspectInfo;
    macs: Record<string, string | null>;
    derivedMacs?: boolean;
}

const macPath = resolve(fileURLToPath(import.meta.url), '../../../../../../tests/fixtures/recreate/macs.json');
const macCases = JSON.parse(readFileSync(macPath, 'utf8')) as MacCase[];

describe('recreate endpoint MACs: fixtures shared with PHP', () => {
    it.each(macCases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        const body = buildCreateBody(c.inspect, 'app', null, null, [], c.derivedMacs ?? false, true);
        const endpoints = (body.NetworkingConfig as { EndpointsConfig: Record<string, { MacAddress?: string }> })
            .EndpointsConfig;
        const macs = Object.fromEntries(Object.entries(endpoints).map(([n, e]) => [n, e.MacAddress ?? null]));
        expect(macs).toEqual(c.macs);
        expect(body.MacAddress).toBeUndefined();
    });
});
