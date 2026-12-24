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
        /** Containers that are not the stack's. */
        outside: [] as { id: string; name: string; imageId: string; image: string }[],
        configImages: [] as string[],
        profileBreaks: false,
        vanishOnce: false,
        imageInspectFails: false,
        downFails: false,
        /** With downFails: the containers are gone all the same. */
        downRemoves: false,
        stuck: false,
        rmFails: false,
        rmiFails: new Set<string>(),
        psAllFails: false,
        /** image id -> its tags */
        tags: new Map<string, string[]>([
            ['sha-web', ['nginx:1']],
            ['sha-db', ['postgres:16']],
        ]),
        inspectFailsAfterDown: false,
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

    const downRan = () => calls.some((c) => c.args.includes('down'));

    const runner: ComposeRunner = {
        async exec(args, options) {
            calls.push({ args, options });
            switch (args[0]) {
                case 'compose':
                    if (args.at(-1) === '--images') return state.downFails ? fail('broken file') : ok(state.configImages.join('\n'));
                    if (state.profileBreaks && args.includes('--profile')) return fail('env file not found');
                    if (state.downFails) {
                        if (state.downRemoves) state.containers = [];
                        return fail('container will not stop');
                    }
                    if (!state.stuck) {
                        state.containers = [];
                        state.networks = state.networks.filter((n) => n.project !== 'shop');
                    }
                    return ok();
                case 'ps': {
                    const all = !args.includes('--filter');
                    if (state.psFailsAfterDown && downRan()) return fail('daemon not answering');
                    if (all && state.psAllFails) return fail('daemon not answering');
                    return ok([...state.containers, ...(all ? state.outside : [])].map((c) => c.id).join('\n'));
                }
                case 'inspect': {
                    if (state.vanishOnce && downRan()) {
                        state.vanishOnce = false;
                        return fail('No such container');
                    }
                    if (state.inspectFailsAfterDown && downRan()) return fail('daemon not answering');
                    const picked = [...state.containers, ...state.outside].filter((c) => args.slice(5).includes(c.id));
                    return ok(picked.map((c) => `/${c.name}|${c.imageId}|${c.image}`).join('\n'));
                }
                case 'rm':
                    if (state.rmFails) return fail('cannot remove');
                    state.containers = [];
                    return ok();
                case 'image':
                    if (args[3] === '{{.Id}}') {
                        const found = [...state.tags].find(([, tags]) => tags.includes(normalizeImageRef(args[4])));
                        return found ? ok(`${found[0]}\n`) : fail('No such image');
                    }
                    if (state.imageInspectFails) return fail('Cannot connect to the Docker daemon');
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
                        else {
                            for (const [id, tags] of state.tags) {
                                if (!tags.includes(ref)) continue;
                                state.tags.set(id, tags.filter((tag) => tag !== ref));
                                // The last tag takes the image with it.
                                if (tags.length === 1) state.images.delete(id);
                            }
                        }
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

/** The `rm` and `rmi` commands that ran, in order. */
const removals = (fake: ReturnType<typeof fakeDocker>) => fake.calls.map((c) => c.args.join(' ')).filter((c) => c.startsWith('rm'));

const options = (force: boolean) => ({ projectName: 'shop', composeArgs: COMPOSE_ARGS, hasComposeFile: true, cwd: '/s', force, timeoutMs: 600_000 });

describe('teardownComposeStack', () => {
    let fake: ReturnType<typeof fakeDocker>;
    beforeEach(() => {
        fake = fakeDocker();
    });

    it('soft: one compose down with the usual arguments, cwd and no -v or -t', async () => {
        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(true);
        const downs = fake.calls.filter((c) => c.args.includes('down'));
        expect(downs).toHaveLength(1);
        expect(downs[0].args).toEqual(['compose', ...COMPOSE_ARGS, '--profile', '*', 'down', '--remove-orphans']);
        expect(downs[0].options?.cwd).toBe('/s');
        expect(removals(fake)).toEqual(['rmi nginx:1', 'rmi postgres:16']);
        expect(result.containersRemoved).toEqual(['shop-web-1', 'shop-db-1']);
        expect(result.imagesRemoved).toEqual(['nginx:1', 'postgres:16']);
        expect(result.imagesKept).toEqual([]);
    });

    it('soft: keeps an image another container uses and says why', async () => {
        fake.state.outside = [{ id: 'o1', name: 'other-db', imageId: 'sha-db', image: 'postgres:16' }];

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(true);
        expect(result.imagesRemoved).toEqual(['nginx:1']);
        expect(result.imagesKept).toEqual([{ image: 'postgres:16', reason: 'Used by other-db' }]);
    });

    /** A pull that was not applied: the tag moved to a newer image, the container still runs the old one. */
    function pullWithoutApply() {
        fake.state.images.add('sha-web-new');
        fake.state.tags.set('sha-web', []).set('sha-web-new', ['nginx:1']);
    }

    it.each([false, true])('removes both the old and the pulled image (force %s)', async (force) => {
        pullWithoutApply();

        const result = await teardownComposeStack(fake.runner, options(force));

        expect(result.imagesRemoved).toEqual(['nginx:1', 'postgres:16', 'nginx:1 (older build)']);
        expect(fake.state.images.size).toBe(0);
        if (!force) expect(removals(fake)).toEqual(['rmi nginx:1', 'rmi postgres:16', 'rmi sha-web']);
    });

    it('keeps a pulled image whose name a container outside the stack needs', async () => {
        pullWithoutApply();
        fake.state.outside = [{ id: 'o1', name: 'other-web', imageId: 'sha-web', image: 'nginx:1' }];

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.imagesKept).toEqual([
            { image: 'nginx:1', reason: 'Used by other-web' },
            { image: 'nginx:1 (older build)', reason: 'Used by other-web' },
        ]);
        expect([...fake.state.images]).toEqual(['sha-web', 'sha-web-new']);
    });

    it('soft: reports an image Docker will not remove without force', async () => {
        fake.state.rmiFails.add('nginx:1');

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.imagesKept).toEqual([{ image: 'nginx:1', reason: 'conflict: image in use' }]);
    });

    it('soft: only takes the stack\'s tag off an image that has another', async () => {
        fake.state.tags.set('sha-web', ['nginx:1', 'nginx:latest']);

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(removals(fake)).toEqual(['rmi nginx:1', 'rmi postgres:16']);
        expect(result.imagesKept).toEqual([{ image: 'nginx:1', reason: 'Other tags remain: nginx:latest' }]);
        expect(fake.state.tags.get('sha-web')).toEqual(['nginx:latest']);
    });

    it('soft: keeps the tags of an image an outside container uses', async () => {
        fake.state.tags.set('sha-web', ['nginx:1', 'nginx:latest']);
        fake.state.outside = [{ id: 'o1', name: 'other-web', imageId: 'sha-web', image: 'nginx:1' }];

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.imagesKept).toEqual([{ image: 'nginx:1', reason: 'Used by other-web' }]);
        expect(fake.state.tags.get('sha-web')).toEqual(['nginx:1', 'nginx:latest']);
    });

    it('soft: a down that failed after it removed the containers still cleans up', async () => {
        fake.state.downFails = true;
        fake.state.downRemoves = true;

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(true);
        expect(result.containersRemoved).toEqual(['shop-web-1', 'shop-db-1']);
        expect(result.imagesRemoved).toEqual(['nginx:1', 'postgres:16']);
        expect(fake.state.networks).toEqual([{ id: 'net-other', project: 'other' }]);
        expect(result.output.startsWith('Note: docker compose down failed')).toBe(true);
    });

    it('a retry with no containers left removes the images the compose file names', async () => {
        fake.state.containers = [];
        fake.state.configImages = ['nginx:1', 'postgres:16'];

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(true);
        expect(result.imagesRemoved).toEqual(['nginx:1', 'postgres:16']);
    });

    it('leaves images only the compose file names alone while the stack has containers', async () => {
        fake.state.images.add('sha-other');
        fake.state.tags.set('sha-other', ['alpine:3']);
        fake.state.configImages = ['nginx:1', 'alpine:3'];

        await teardownComposeStack(fake.runner, options(true));

        expect([...fake.state.images]).toEqual(['sha-other']);
    });

    it('a retry does not read a file the record does not name', async () => {
        fake.state.containers = [];
        fake.state.configImages = ['nginx:1'];

        const result = await teardownComposeStack(fake.runner, { ...options(false), hasComposeFile: false });

        expect(result.imagesRemoved).toEqual([]);
        expect(removals(fake)).toEqual([]);
    });

    it('a retry says when it cannot read which images the stack had', async () => {
        fake.state.containers = [];
        fake.state.downFails = true;

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.success).toBe(true);
        expect(result.imagesKept).toEqual([{ image: 'Images the compose file names', reason: 'Could not read the compose file' }]);
    });

    it('soft: runs down again without the profile flag when it fails with it', async () => {
        fake.state.profileBreaks = true;

        expect((await teardownComposeStack(fake.runner, options(false))).success).toBe(true);
        const downs = fake.calls.filter((c) => c.args.includes('down'));
        expect(downs.map((c) => c.args)).toEqual([
            ['compose', ...COMPOSE_ARGS, '--profile', '*', 'down', '--remove-orphans'],
            ['compose', ...COMPOSE_ARGS, 'down', '--remove-orphans'],
        ]);
    });

    it('treats a digest the image store lists as a tag as the stack\'s own', async () => {
        fake.state.containers = [{ id: 'c1', name: 'shop-web-1', imageId: 'sha-web', image: 'docker.io/library/nginx:1@sha256:abc' }];
        fake.state.tags.set('sha-web', ['nginx@sha256:abc']);

        const result = await teardownComposeStack(fake.runner, options(true));

        expect(result.imagesKept).toEqual([]);
        expect(removals(fake).filter((c) => c.startsWith('rmi'))).toEqual(['rmi -f sha-web']);
    });

    it('a container that goes away during the image check does not keep the images', async () => {
        fake.state.outside = [{ id: 'o1', name: 'job', imageId: 'sha-job', image: 'job:1' }];
        fake.state.vanishOnce = true;

        expect((await teardownComposeStack(fake.runner, options(false))).imagesRemoved).toEqual(['nginx:1', 'postgres:16']);
    });

    it('does not report an image Docker cannot read as removed', async () => {
        fake.state.imageInspectFails = true;

        const result = await teardownComposeStack(fake.runner, options(false));

        expect(result.imagesRemoved).toEqual([]);
        expect(result.imagesKept[0].reason).toBe('Could not read it from Docker');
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
        other.state.inspectFailsAfterDown = true;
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
        const down = fake.calls.findIndex((c) => c.args.includes('down'));
        const rm = names.indexOf('rm -f');
        const rmi = names.indexOf('rmi -f');
        expect(fake.calls[down].args).toEqual(['compose', ...COMPOSE_ARGS, '--profile', '*', 'down', '-t', '0', '--remove-orphans']);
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
        expect(result.output.startsWith("Note: docker compose down failed, but the stack's containers are gone.")).toBe(true);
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
        fake.state.outside = [{ id: 'o1', name: 'other-web', imageId: 'sha-web', image: 'nginx:latest' }];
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
        fake.state.psAllFails = true;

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
