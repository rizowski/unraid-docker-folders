import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    COMPOSE_ERROR_CODES,
    COMPOSE_ERROR_PATTERNS,
    COMPOSE_SERVICE_REGEXES,
    explainComposeError,
    variablesSetIn,
} from '../compose-errors.js';

// The same fixture tests/php/ComposeErrorExplainerTest.php reads.
const fixturePath = resolve(fileURLToPath(import.meta.url), '../../../../../../tests/fixtures/compose-errors/patterns.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    codes: unknown;
    patterns: unknown;
    serviceRegexes: unknown;
    cases: { name: string; text: string; expect: { code: string; subject: string | null; service: string | null } | null }[];
    envCases: { name: string; composeFile: string; environment: string[]; expect: string[] }[];
};

describe('compose error explanations', () => {
    it('keeps its tables identical to the shared fixture', () => {
        expect(COMPOSE_ERROR_CODES).toEqual(fixture.codes);
        expect(COMPOSE_ERROR_PATTERNS).toEqual(fixture.patterns);
        expect(COMPOSE_SERVICE_REGEXES).toEqual(fixture.serviceRegexes);
    });

    it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        const got = explainComposeError(c.text);
        if (c.expect === null) {
            expect(got).toBeNull();
            return;
        }
        expect(got).toMatchObject({
            code: c.expect.code,
            subject: c.expect.subject,
            service: c.expect.service,
            summary: COMPOSE_ERROR_CODES[c.expect.code].summary,
            hint: COMPOSE_ERROR_CODES[c.expect.code].hint,
        });
    });

    it.each(fixture.envCases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        expect(variablesSetIn(c.composeFile, (n) => c.environment.includes(n))).toEqual(c.expect);
    });
});
