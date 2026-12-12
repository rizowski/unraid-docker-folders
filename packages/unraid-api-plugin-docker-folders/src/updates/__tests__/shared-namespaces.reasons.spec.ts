import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { planSharedNamespaces } from '../shared-namespaces.js';

const OLD = 'a'.repeat(64);

describe('planSharedNamespaces: why a Compose child is refused', () => {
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

    it('names the project when compose config fails, and points at compose up', async () => {
        const plan = await withStack((child) => planSharedNamespaces(child, async () => null, async () => [], {}, async () => null));

        expect(plan.error).toContain('(docker compose config failed for project stack)');
        expect(plan.error).toContain('Run `docker compose up -d` for the stack stack');
        expect(plan.error).not.toContain('from its template');
    });

    it('gives a reason when the service has no usable mode', async () => {
        const plan = await withStack((child) => planSharedNamespaces(child, async () => null, async () => [], {}, async () => ({ services: { app: {} } })));

        expect(plan.error).toContain('(docker compose config for project stack gives app no usable network_mode parent)');
        expect(plan.error).toContain('docker compose up -d');
    });

    const refusal = (config: Record<string, any>, found: Array<{ id: string; name: string; oneoff?: boolean }> = []) =>
        withStack((child) => planSharedNamespaces(child, async () => null, async () => found, {}, async () => config));

    it('blames the service when it has no container', async () => {
        const plan = await refusal({ services: { app: { network_mode: 'service:vpn' } } });

        expect(plan.error).toContain('(service vpn has no container)');
        expect(plan.error).not.toContain('no usable');
        expect(plan.error).toContain('Run `docker compose up -d` for the stack stack');
    });

    it('says how many containers a service has when there are several', async () => {
        const plan = await refusal({ services: { app: { network_mode: 'service:vpn' } } }, [
            { id: 'b1', name: 'stack-vpn-1' },
            { id: 'b2', name: 'stack-vpn-2' },
        ]);

        expect(plan.error).toContain('(service vpn has 2 containers)');
    });

    it('says so when a service has only a one-off container', async () => {
        const plan = await refusal({ services: { app: { network_mode: 'service:vpn' } } }, [
            { id: 'b1', name: 'stack-vpn-run-1', oneoff: true },
        ]);

        expect(plan.error).toContain('(service vpn has only a one-off container)');
    });

    it('names a container that does not exist', async () => {
        const plan = await refusal({ services: { app: { network_mode: 'container:ext' } } });

        expect(plan.error).toContain('(container ext does not exist)');
    });

    it('points at the managing tool when the Compose files are not on this host', async () => {
        const plan = await planSharedNamespaces(
            {
                Id: 'cccc',
                HostConfig: { NetworkMode: `container:${OLD}` },
                Config: {
                    Labels: {
                        'com.docker.compose.project': 'stack',
                        'com.docker.compose.service': 'app',
                        'com.docker.compose.project.working_dir': '/data/compose/3',
                        'com.docker.compose.project.config_files': '/data/compose/3/docker-compose.yml',
                    },
                },
            },
            async () => null,
            async () => [],
            {},
            async () => null,
        );

        expect(plan.error).toContain('Recreate the stack stack from the tool that manages it');
        expect(plan.error).not.toContain('docker compose up -d');
    });

    it('still points a child that is not from Compose at its template', async () => {
        const plan = await planSharedNamespaces(
            { Id: 'cccc', HostConfig: { NetworkMode: `container:${OLD}` }, Config: { Labels: {} } },
            async () => null,
            async () => [],
            {},
            async () => null,
        );

        expect(plan.error).toContain('Recreate this container from its template');
    });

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
