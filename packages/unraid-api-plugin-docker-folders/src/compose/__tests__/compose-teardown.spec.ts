import { beforeEach, describe, expect, it } from 'vitest';

import type { ComposeExecResult, ComposeRunOptions, ComposeRunner } from '../compose-runner.js';
import { normalizeImageRef, teardownComposeStack } from '../compose-teardown.js';

const COMPOSE_ARGS = ['-p', 'shop', '-f', '/s/docker-compose.yml', '--env-file', '/s/.env'];

/** A runner that keeps a tiny Docker state, so the order and arguments of every call can be checked. */
function fakeDocker() {
    const state = {
        containers: [
            { id: 'c1', name: 'shop-web-1', imageId: 'sha-web', image: 'nginx:1' },
            { id: 'c2', name: 'shop-db-1', imageId: 'sha-db', image: 'postgres:16' },
        ],
        images: new Set(['sha-web', 'sha-db']),
        consumers: new Map<string, string[]>(),
        downFails: false,
        stuck: false,
        rmFails: false,
        rmiFails: new Set<string>(),
        ancestorFails: false,
        untagged: new Set<string>(),
        /** image id -> its tags */
        tags: new Map<string, string[]>([
            ['sha-web', ['nginx:1']],
            ['sha-db', ['postgres:16']],
        ]),
        nameInspectFails: false,
        psFailsAfterDown: false,
        networks: [
            { id: 'net-shop-default', project: 'shop' },
            { id: 'net-shop-back', project: 'shop' },
            { id: 'net-other', project: 'other' },
        ],
        networkLsFails: false,
        networkRmFails: new Set<string>(),
    };
    const calls: { args: string[]; options?: ComposeRunOptions }[] = [];
    const ok = (stdout = ''): ComposeExecResult => ({ success: true, stdout, stderr: '', exitCode: 0, timedOut: false });
    const fail = (stderr: string): ComposeExecResult => ({ success: false, stdout: '', stderr, exitCode: 1, timedOut: false });

    const runner: ComposeRunner = {
        async exec(args, options) {
            calls.push({ args, options });
            switch (args[0]) {
                case 'compose':
                    if (state.downFails) return fail('container will not stop');
                    // --rmi all untags each tag the stack's containers name; an image goes once no tag
                    // is left. An image a pull untagged stays (compose removes the newer one).
                    if (args.includes('--rmi')) {
                        const refs = state.containers.map((c) => c.image);
                        for (const id of [...state.images]) {
                            if (state.consumers.has(id)) continue;
                            const left = (state.tags.get(id) ?? []).filter((tag) => !refs.includes(tag));
                            state.tags.set(id, left);
                            if (left.length === 0 && !state.untagged.has(id)) state.images.delete(id);
                        }
                    }
                    if (!state.stuck) {
                        state.containers = [];
                        state.networks = state.networks.filter((n) => n.project !== 'shop');
                    }
                    return ok();
                case 'ps': {
                    const ancestor = args.find((a) => a.startsWith('ancestor='));
                    if (!ancestor && state.psFailsAfterDown && calls.some((c) => c.args[0] === 'compose')) return fail('daemon not answering');
                    if (ancestor && state.ancestorFails) return fail('daemon not answering');
                    if (ancestor) return ok((state.consumers.get(ancestor.slice(9)) ?? []).join('\n'));
                    return ok(state.containers.map((c) => c.id).join('\n'));
                }
                case 'inspect': {
                    const format = args[2];
                    if (state.nameInspectFails && !format.includes('|')) return fail('daemon not answering');
                    const picked = state.containers.filter((c) => args.slice(3).includes(c.id));
                    return ok(picked.map((c) => (format.includes('|') ? `/${c.name}|${c.imageId}|${c.image}` : `/${c.name}`)).join('\n'));
                }
                case 'rm':
                    if (state.rmFails) return fail('cannot remove');
                    state.containers = [];
                    return ok();
                case 'image':
                    return state.images.has(args[4]) ? ok(JSON.stringify(state.tags.get(args[4]) ?? [])) : fail('No such image');
                case 'network': {
                    if (args[1] === 'ls') {
                        if (state.networkLsFails) return fail('daemon not answering');
                        const label = args.find((a) => a.startsWith('label=com.docker.compose.project='));
                        const project = label?.split('=')[2];
                        return ok(state.networks.filter((n) => n.project === project).map((n) => n.id).join('\n'));
                    }
                    if (args[1] === 'rm') {
                        if (state.networkRmFails.has(args[2])) return fail(`error: network ${args[2]} has active endpoints`);
                        state.networks = state.networks.filter((n) => n.id !== args[2]);
                        return ok();
                    }
                    return fail('unexpected network command');
                }
                case 'rmi': {
                    // By id: the image and all its tags go. By tag: only that tag goes (an untag).
                    if (state.rmiFails.has(args[args.length - 1])) return fail('conflict: image in use');
                    for (const ref of args.slice(1).filter((a) => a !== '-f')) {
                        if (state.images.delete(ref)) state.tags.delete(ref);
                        else for (const [id, tags] of state.tags) state.tags.set(id, tags.filter((tag) => tag !== ref));
                    }
                    return ok();
                }
            }
            return ok();
        },
        execStreaming() {
            throw new Error('not used');
        },
    };
    return { runner, state, calls };
}

const options = (force: boolean) => ({ projectName: 'shop', composeArgs: COMPOSE_ARGS, cwd: '/s', force, timeoutMs: 600_000 });

describe('teardownComposeStack', () => {
    let fake: ReturnType<typeof fakeDocker>;
    beforeEach(() => {
        fake = fakeDocker();
    });

    it('soft: one compose down --rmi all with the usual arguments, cwd and no -v or -t', async () => {
        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(true);
        const downs = fake.calls.filter((c) => c.args[0] === 'compose');
        expect(downs).toHaveLength(1);
        expect(downs[0].args).toEqual(['compose', ...COMPOSE_ARGS, 'down', '--rmi', 'all', '--remove-orphans']);
        expect(downs[0].options?.cwd).toBe('/s');
        expect(fake.calls.some((c) => c.args[0] === 'rm' || c.args[0] === 'rmi')).toBe(false);
        expect(result.containersRemoved).toEqual(['shop-web-1', 'shop-db-1']);
        expect(result.imagesRemoved).toEqual(['nginx:1', 'postgres:16']);
        expect(result.imagesKept).toEqual([]);
    });

    it('soft: keeps an image another container uses and says why', async () => {
        fake.state.consumers.set('sha-db', ['other-db']);

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(true);
        expect(result.imagesRemoved).toEqual(['nginx:1']);
        expect(result.imagesKept).toEqual([{ image: 'postgres:16', reason: 'Used by other-db' }]);
    });

    it('soft: removes by id, without -f, an image compose left because a pull untagged it', async () => {
        fake.state.untagged.add('sha-web');

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(true);
        expect(fake.calls.filter((c) => c.args[0] === 'rmi').map((c) => c.args)).toEqual([['rmi', 'sha-web']]);
        expect(result.imagesRemoved).toEqual(['nginx:1', 'postgres:16']);
        expect(result.imagesKept).toEqual([]);
    });

    it('soft: reports an image Docker will not remove without force', async () => {
        fake.state.untagged.add('sha-web');
        fake.state.rmiFails.add('sha-web');

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.imagesKept).toEqual([{ image: 'nginx:1', reason: 'conflict: image in use' }]);
    });

    it('soft: keeps an image that still has another tag', async () => {
        fake.state.tags.set('sha-web', ['nginx:1', 'nginx:latest']);

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(fake.calls.some((c) => c.args[0] === 'rmi')).toBe(false);
        expect(result.imagesKept).toEqual([{ image: 'nginx:1', reason: 'Other tags remain: nginx:latest' }]);
        expect(fake.state.tags.get('sha-web')).toEqual(['nginx:latest']);
    });

    it('counts no container removed when it cannot tell which are left', async () => {
        fake.state.downFails = true;
        fake.state.stuck = true;
        fake.state.psFailsAfterDown = true;
        const unknown = await teardownComposeStack(fake.runner, options(false));
        expect(unknown.success).toBe(false);
        expect(unknown.containersRemoved).toEqual([]);

        const other = fakeDocker();
        other.state.downFails = true;
        other.state.stuck = true;
        other.state.nameInspectFails = true;
        const unnamed = await teardownComposeStack(other.runner, options(false));
        expect(unnamed.containersRemoved).toEqual([]);
    });

    it('soft: a failed down reports what is left, touches no image, never force-removes', async () => {
        fake.state.downFails = true;
        fake.state.stuck = true;

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(false);
        expect(result.error).toContain('container will not stop');
        expect(result.error).toContain('Containers left: shop-web-1, shop-db-1');
        expect(result.containersLeft).toEqual(['shop-web-1', 'shop-db-1']);
        expect(result.imagesRemoved).toEqual([]);
        expect(fake.calls.some((c) => c.args[0] === 'rm' || c.args[0] === 'rmi')).toBe(false);
    });

    it('force: kill-down first, then rm -f by label, then rmi -f for each image, in that order', async () => {
        fake.state.stuck = true;

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        const names = fake.calls.map((c) => c.args.slice(0, 2).join(' '));
        const down = fake.calls.findIndex((c) => c.args[0] === 'compose');
        const rm = names.indexOf('rm -f');
        const rmi = names.indexOf('rmi -f');
        expect(fake.calls[down].args).toEqual(['compose', ...COMPOSE_ARGS, 'down', '-t', '0', '--remove-orphans']);
        expect(down).toBeLessThan(rm);
        expect(rm).toBeLessThan(rmi);
        expect(fake.calls[rm].args).toEqual(['rm', '-f', 'c1', 'c2']);
        expect(fake.calls.filter((c) => c.args[0] === 'rmi').map((c) => c.args)).toEqual([
            ['rmi', '-f', 'sha-web'],
            ['rmi', '-f', 'sha-db'],
        ]);
        expect(result.imagesRemoved).toEqual(['nginx:1', 'postgres:16']);
    });

    it('force: goes on to rm -f even when compose down fails', async () => {
        fake.state.downFails = true;

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        expect(fake.calls.some((c) => c.args[0] === 'rm')).toBe(true);
    });

    it('force fallback: removes the project networks by id, after the containers, by label only', async () => {
        fake.state.downFails = true; // a broken compose file: down removes nothing, networks included

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        const rm = fake.calls.findIndex((c) => c.args[0] === 'rm');
        const netRm = fake.calls.flatMap((c, i) => (c.args[0] === 'network' && c.args[1] === 'rm' ? [i] : []));
        expect(netRm.map((i) => fake.calls[i].args)).toEqual([
            ['network', 'rm', 'net-shop-default'],
            ['network', 'rm', 'net-shop-back'],
        ]);
        expect(Math.min(...netRm)).toBeGreaterThan(rm);
        expect(fake.state.networks).toEqual([{ id: 'net-other', project: 'other' }]);
        for (const { args } of fake.calls.filter((c) => c.args[0] === 'network' && c.args[1] !== 'rm')) {
            expect(args).toEqual(['network', 'ls', '-q', '--filter', 'label=com.docker.compose.project=shop']);
        }
    });

    it('force fallback: a network still in use is a note in the output, not a failure', async () => {
        fake.state.downFails = true;
        fake.state.networkRmFails.add('net-shop-back');

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        expect(result.error).toBeNull();
        expect(fake.calls.some((c) => c.args.join(' ') === 'network rm net-shop-default')).toBe(true);
        expect(result.output).toContain('Network net-shop-back was kept: error: network net-shop-back has active endpoints');
        expect(result.imagesRemoved).toEqual(['nginx:1', 'postgres:16']);
    });

    it('force fallback: still succeeds when it cannot list networks', async () => {
        fake.state.downFails = true;
        fake.state.networkLsFails = true;

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        expect(fake.calls.some((c) => c.args[0] === 'network' && c.args[1] === 'rm')).toBe(false);
    });

    it('force fallback: a success labels the failed down instead of leading with its error', async () => {
        fake.state.downFails = true;

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        expect(result.output.startsWith('Note: docker compose down failed, so force removal took the stack down directly.')).toBe(true);
        expect(result.output).toContain('docker compose down said:\ncontainer will not stop');
    });

    it('soft: runs no network command', async () => {
        await teardownComposeStack(fake.runner, options(false));

        expect(fake.calls.some((c) => c.args[0] === 'network')).toBe(false);
    });

    it('force: only untags an image that carries another tag, and keeps it', async () => {
        fake.state.tags.set('sha-web', ['nginx:1', 'nginx:latest']);

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        expect(fake.calls.filter((c) => c.args[0] === 'rmi').map((c) => c.args)).toEqual([
            ['rmi', 'nginx:1'],
            ['rmi', '-f', 'sha-db'],
        ]);
        expect(result.imagesKept).toEqual([{ image: 'nginx:1', reason: 'Other tags remain: nginx:latest' }]);
        expect(result.imagesRemoved).toEqual(['postgres:16']);
        expect([...fake.state.images]).toEqual(['sha-web']);
        expect(fake.state.tags.get('sha-web')).toEqual(['nginx:latest']);
    });

    it('force: removes by id an image whose only tags are the stack\'s, however the services spell them', async () => {
        fake.state.containers = [
            { id: 'c1', name: 'shop-web-1', imageId: 'sha-web', image: 'nginx' },
            { id: 'c2', name: 'shop-db-1', imageId: 'sha-web', image: 'docker.io/library/nginx:1' },
        ];
        fake.state.tags.set('sha-web', ['nginx:latest', 'nginx:1']);

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(fake.calls.filter((c) => c.args[0] === 'rmi').map((c) => c.args)).toEqual([['rmi', '-f', 'sha-web']]);
        expect(result.imagesKept).toEqual([]);
        expect(fake.state.images.has('sha-web')).toBe(false);
    });

    it('force: reports an untag Docker refused', async () => {
        fake.state.tags.set('sha-web', ['nginx:1', 'nginx:latest']);
        fake.state.rmiFails.add('nginx:1');

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.imagesKept).toEqual([{ image: 'nginx:1', reason: 'conflict: image in use' }]);
        expect(fake.calls.some((c) => c.args.join(' ') === 'rmi -f sha-web')).toBe(false);
    });

    it('normalizeImageRef matches how Docker lists tags', () => {
        expect(normalizeImageRef('nginx')).toBe('nginx:latest');
        expect(normalizeImageRef('docker.io/library/nginx:1')).toBe('nginx:1');
        expect(normalizeImageRef('docker.io/me/app')).toBe('me/app:latest');
        expect(normalizeImageRef('reg:5000/app')).toBe('reg:5000/app:latest');
        expect(normalizeImageRef('ghcr.io/library/app:2')).toBe('ghcr.io/library/app:2');
        expect(normalizeImageRef('nginx@sha256:abc')).toBe('nginx@sha256:abc');
        expect(normalizeImageRef('nginx:1.25@sha256:abc')).toBe('nginx:1.25');
        expect(normalizeImageRef('reg:5000/app@sha256:abc')).toBe('reg:5000/app@sha256:abc');
        expect(normalizeImageRef('registry-1.docker.io/me/app:3')).toBe('me/app:3');
    });

    it('force: keeps an image a container outside the stack uses and an image Docker refuses', async () => {
        fake.state.consumers.set('sha-web', ['other-web']);
        fake.state.tags.set('sha-web', ['nginx:1', 'nginx:latest']);
        fake.state.rmiFails.add('sha-db');

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        expect(fake.calls.filter((c) => c.args[0] === 'rmi').map((c) => c.args)).toEqual([['rmi', '-f', 'sha-db']]);
        expect(result.imagesKept).toEqual([
            { image: 'nginx:1', reason: 'Used by other-web' },
            { image: 'postgres:16', reason: 'conflict: image in use' },
        ]);
        expect(result.imagesRemoved).toEqual([]);
    });

    it('force: keeps every image when it cannot check which containers use it', async () => {
        fake.state.ancestorFails = true;

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(true);
        expect(fake.calls.some((c) => c.args[0] === 'rmi')).toBe(false);
        expect(result.imagesRemoved).toEqual([]);
        expect(result.imagesKept).toEqual([
            { image: 'nginx:1', reason: 'Could not check which containers use it' },
            { image: 'postgres:16', reason: 'Could not check which containers use it' },
        ]);
    });

    it('force: never passes a volume flag or runs a volume command', async () => {
        fake.state.stuck = true;

        await teardownComposeStack(fake.runner, options(true));

        for (const { args } of fake.calls) {
            expect(args).not.toContain('-v');
            expect(args).not.toContain('--volumes');
            expect(args[0]).not.toBe('volume');
        }
    });

    it('force: fails and leaves images alone when a container cannot be removed', async () => {
        fake.state.stuck = true;
        fake.state.rmFails = true;

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.success).toBe(false);
        expect(result.containersLeft).toEqual(['shop-web-1', 'shop-db-1']);
        expect(fake.calls.some((c) => c.args[0] === 'rmi')).toBe(false);
    });
});
