import { describe, expect, it, vi } from 'vitest';

import type { ComposeExecResult, ComposeRunner } from '../../compose/compose-runner.js';
import { composeConfigReader } from '../shared-namespaces.js';

const request = { project: 'stack', workingDir: '/srv/stack', files: ['/srv/stack/a.yaml', '/srv/stack/b.yaml'] };

const runnerAnswering = (result: Partial<ComposeExecResult>) => {
    const exec = vi.fn(async () => ({ success: true, stdout: '', stderr: '', exitCode: 0, timedOut: false, ...result }));
    return { runner: { exec } as unknown as ComposeRunner, exec };
};

describe('composeConfigReader', () => {
    it('runs docker compose config with an argv array and a timeout', async () => {
        const { runner, exec } = runnerAnswering({ stdout: '{"services":{"app":{"network_mode":"service:vpn"}}}' });
        expect(await composeConfigReader(runner)(request)).toEqual({ services: { app: { network_mode: 'service:vpn' } } });
        expect(exec).toHaveBeenCalledWith(
            ['compose', '-p', 'stack', '--project-directory', '/srv/stack', '-f', '/srv/stack/a.yaml', '-f', '/srv/stack/b.yaml', 'config', '--format', 'json'],
            { timeoutMs: 30_000 },
        );
    });

    it.each([
        ['a non-zero exit', { success: false, exitCode: 1 }],
        ['a timeout', { success: false, timedOut: true, exitCode: null }],
        ['invalid JSON', { stdout: 'not json' }],
        ['a JSON array', { stdout: '[]' }],
        ['JSON null', { stdout: 'null' }],
        ['empty output', { stdout: '' }],
    ])('gives null for %s', async (_name, result) => {
        const { runner } = runnerAnswering(result);
        expect(await composeConfigReader(runner)(request)).toBeNull();
    });
});
