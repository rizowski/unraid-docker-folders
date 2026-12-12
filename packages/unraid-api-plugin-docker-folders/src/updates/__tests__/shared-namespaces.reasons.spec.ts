import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { planSharedNamespaces } from '../shared-namespaces.js';

const OLD = 'a'.repeat(64);

// The refusal reasons are checked against PHP's text in shared-namespaces.php-parity.spec.ts.
describe('planSharedNamespaces: the parent chosen through compose config', () => {
    const withStack = async <T>(run: (child: Record<string, any>) => Promise<T>): Promise<T> => {
        const dir = mkdtempSync(join(tmpdir(), 'dfm-reasons-'));
        try {
            writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
            return await run({
                Id: 'cccc',
                Name: '/stack-app-1',
                HostConfig: { NetworkMode: `container:${OLD}` },
                Config: {
                    Labels: {
                        'com.docker.compose.project': 'stack',
                        'com.docker.compose.service': 'app',
                        'com.docker.compose.project.working_dir': dir,
                        'com.docker.compose.project.config_files': join(dir, 'compose.yaml'),
                    },
                },
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    };

    it('logs the parent it chose through compose config', async () => {
        const logged: string[] = [];
        const plan = await withStack((child) =>
            planSharedNamespaces(
                child,
                async () => null,
                async () => [{ id: 'bbbb', name: 'stack-vpn-1' }],
                {},
                async () => ({ services: { app: { network_mode: 'service:vpn' } } }),
                (m) => logged.push(m),
            ),
        );

        expect(plan.modes).toEqual({ NetworkMode: 'container:stack-vpn-1' });
        expect(logged).toHaveLength(1);
        expect(logged[0]).toContain('will join stack-vpn-1');
    });
});
