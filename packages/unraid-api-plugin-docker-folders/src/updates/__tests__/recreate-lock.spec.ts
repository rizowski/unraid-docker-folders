import { afterEach, describe, expect, it, vi } from 'vitest';

import { KeyedMutex, withRecreateGroupLock } from '../recreate-lock.js';
import { RecreateService } from '../recreate.service.js';

afterEach(() => vi.useRealTimers());

/** A task that records when it starts and ends, and ends when `finish()` is called. */
function task(log: string[], label: string) {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => (finish = resolve));
    const fn = async () => {
        log.push(`start ${label}`);
        await done;
        log.push(`end ${label}`);
        return label;
    };
    return { fn, finish };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('KeyedMutex', () => {
    it('runs one key at a time, in order, and other keys in parallel', async () => {
        const mutex = new KeyedMutex();
        const log: string[] = [];
        const a1 = task(log, 'a1');
        const a2 = task(log, 'a2');
        const b = task(log, 'b');
        const p = [mutex.run('a', a1.fn), mutex.run('a', a2.fn), mutex.run('b', b.fn)];
        await tick();
        expect(log).toEqual(['start a1', 'start b']);
        a1.finish();
        await tick();
        expect(log).toEqual(['start a1', 'start b', 'end a1', 'start a2']);
        a2.finish();
        b.finish();
        expect(await Promise.all(p)).toEqual(['a1', 'a2', 'b']);
    });

    it('releases the key when a task throws', async () => {
        const mutex = new KeyedMutex();
        await expect(mutex.run('a', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
        await expect(mutex.run('a', async () => 'ok')).resolves.toBe('ok');
    });

    it('tells a waiter at once and on every heartbeat, and not one that did not wait', async () => {
        vi.useFakeTimers();
        const mutex = new KeyedMutex();
        const log: string[] = [];
        const first = task(log, 'first');
        const waits: number[] = [];
        const noWait: number[] = [];
        const p1 = mutex.run('a', first.fn, (s) => noWait.push(s));
        const p2 = mutex.run('a', async () => 'second', (s) => waits.push(s), { heartbeatMs: 1000 });
        await vi.advanceTimersByTimeAsync(3500);
        expect(waits).toEqual([0, 1, 2, 3]);
        expect(noWait).toEqual([]);
        first.finish();
        await vi.advanceTimersByTimeAsync(10);
        await expect(p2).resolves.toBe('second');
        await p1;
        // No heartbeat after it got the lock.
        await vi.advanceTimersByTimeAsync(5000);
        expect(waits).toEqual([0, 1, 2, 3]);
    });

    it('gives up after the timeout without breaking the line behind it', async () => {
        vi.useFakeTimers();
        const mutex = new KeyedMutex();
        const log: string[] = [];
        const first = task(log, 'first');
        const p1 = mutex.run('a', first.fn);
        const quitterResult = mutex
            .run('a', async () => 'never', undefined, { timeoutMs: 1000 })
            .catch((e: Error) => e.message);
        const third = mutex.run('a', async () => 'third');
        await vi.advanceTimersByTimeAsync(1500);
        await expect(quitterResult).resolves.toContain('Gave up after 1s');
        first.finish();
        await vi.advanceTimersByTimeAsync(10);
        await expect(third).resolves.toBe('third');
        await p1;
    });
});

describe('withRecreateGroupLock', () => {
    const client = (groups: Record<string, string[] | string>) => ({
        namespaceGroupRoot: async (id: string) => {
            const g = groups[id];
            return Array.isArray(g) ? (g.length > 1 ? g.shift()! : g[0]) : g;
        },
    });

    it('makes a parent and its child take turns, but not an unrelated container', async () => {
        const mutex = new KeyedMutex();
        const c = client({ parent: 'web', child: 'web', other: 'db' });
        const log: string[] = [];
        const parent = task(log, 'parent');
        const child = task(log, 'child');
        const other = task(log, 'other');
        const waited: string[] = [];
        const runs = [
            withRecreateGroupLock(c, 'parent', parent.fn, undefined, mutex),
            withRecreateGroupLock(c, 'child', child.fn, (group) => waited.push(group), mutex),
            withRecreateGroupLock(c, 'other', other.fn, undefined, mutex),
        ];
        await tick();
        expect(log).toEqual(['start parent', 'start other']);
        expect(waited).toEqual(['web']);
        parent.finish();
        await tick();
        expect(log).toContain('start child');
        expect(log.indexOf('start child')).toBeGreaterThan(log.indexOf('end parent'));
        child.finish();
        other.finish();
        await Promise.all(runs);
    });

    it('looks the container up again by the current reference each time', async () => {
        const mutex = new KeyedMutex();
        const asked: string[] = [];
        const c = {
            namespaceGroupRoot: async (ref: string) => {
                asked.push(ref);
                return 'web';
            },
        };
        const refs = ['oldid', 'kid'];
        await withRecreateGroupLock(c, async () => refs.shift() ?? 'kid', async () => 'ok', undefined, mutex);
        // The id was gone by the second look: the name is used instead.
        expect(asked).toEqual(['oldid', 'kid']);
    });

    it('locks the new group when it moved while waiting', async () => {
        const mutex = new KeyedMutex();
        // The dead parent id first, the parent's name once the lock is held.
        const c = client({ c: ['deadid', 'web'] });
        const ran: string[] = [];
        await withRecreateGroupLock(c, 'c', async () => void ran.push('ran'), undefined, mutex);
        expect(ran).toEqual(['ran']);
    });
});

describe('RecreateService.namespaceGroupRoot', () => {
    type Raw = { Id: string; Name: string; HostConfig: Record<string, string> };
    const inspects: Record<string, Raw> = {
        child: { Id: 'c1', Name: '/child', HostConfig: { NetworkMode: 'container:mid' } },
        mid: { Id: 'm1', Name: '/mid-recreating-1700000000', HostConfig: { PidMode: 'container:top' } },
        'mid-recreating-1700000000': { Id: 'm1', Name: '/mid-recreating-1700000000', HostConfig: { PidMode: 'container:top' } },
        top: { Id: 't1', Name: '/top', HostConfig: { NetworkMode: 'bridge' } },
        solo: { Id: 's1', Name: '/solo', HostConfig: {} },
        lost: { Id: 'l1', Name: '/lost', HostConfig: { NetworkMode: 'container:gone' } },
    };
    class Fake extends RecreateService {
        constructor() {
            super({ listContainers: async () => [] } as never);
        }
        async inspectOrNull(id: string) {
            return (inspects[id] ?? null) as never;
        }
        protected templateSharedModes() {
            return {};
        }
    }
    const svc = new Fake();

    it('climbs to the topmost parent and drops a mid-recreate suffix', async () => {
        expect(await svc.namespaceGroupRoot('child')).toBe('top');
        expect(await svc.namespaceGroupRoot('mid')).toBe('top');
    });

    it('a container that joins nothing, or whose parent is gone, or is unknown, is its own root', async () => {
        expect(await svc.namespaceGroupRoot('solo')).toBe('solo');
        expect(await svc.namespaceGroupRoot('lost')).toBe('lost');
        expect(await svc.namespaceGroupRoot('unknown')).toBe('unknown');
    });
});

describe('a container that joins two parents', () => {
    const client = {
        namespaceGroupRoot: async (ref: string) => ({ x: 'a', pa: 'a', pb: 'b' })[ref] as string,
        namespaceGroupRoots: async (ref: string) => (ref === 'x' ? ['b', 'a'] : [({ pa: 'a', pb: 'b' } as Record<string, string>)[ref]]),
    };

    it('holds the lock of each root, so a recreate of either parent waits', async () => {
        const mutex = new KeyedMutex();
        const log: string[] = [];
        const both = task(log, 'x');
        const pa = task(log, 'pa');
        const pb = task(log, 'pb');
        const runs = [
            withRecreateGroupLock(client, 'x', both.fn, undefined, mutex),
            withRecreateGroupLock(client, 'pa', pa.fn, undefined, mutex),
            withRecreateGroupLock(client, 'pb', pb.fn, undefined, mutex),
        ];
        await tick();
        expect(log).toEqual(['start x']);
        both.finish();
        await tick();
        expect(log).toContain('start pa');
        expect(log).toContain('start pb');
        pa.finish();
        pb.finish();
        await Promise.all(runs);
    });

    it('waits one timeout for all the locks, not one per lock', async () => {
        vi.useFakeTimers();
        const mutex = new KeyedMutex();
        const log: string[] = [];
        const heldA = task(log, 'a');
        const heldB = task(log, 'b');
        void mutex.run('a', heldA.fn);
        void mutex.run('b', heldB.fn);
        let outcome = 'pending';
        const run = withRecreateGroupLock(client, 'x', async () => 'ran', undefined, mutex, { timeoutMs: 1000 }).then(
            () => (outcome = 'ran'),
            (e: Error) => (outcome = e.message)
        );
        await vi.advanceTimersByTimeAsync(600);
        heldA.finish(); // the first lock frees after 0.6s, the second never does
        await vi.advanceTimersByTimeAsync(500); // 1.1s in: past the one timeout
        expect(outcome).toContain('Gave up');
        heldB.finish();
        await vi.advanceTimersByTimeAsync(10);
        await run;
        vi.useRealTimers();
    });

    it('takes the roots in sorted order, so two such containers cannot deadlock', async () => {
        const mutex = new KeyedMutex();
        const flipped = {
            ...client,
            namespaceGroupRoots: async () => ['b', 'a'],
        };
        const straight = { ...client, namespaceGroupRoots: async () => ['a', 'b'] };
        const log: string[] = [];
        const one = task(log, 'one');
        const two = task(log, 'two');
        const runs = [
            withRecreateGroupLock(flipped, 'x', one.fn, undefined, mutex),
            withRecreateGroupLock(straight, 'x', two.fn, undefined, mutex),
        ];
        await tick();
        one.finish();
        await tick();
        two.finish();
        await Promise.all(runs);
        expect(log).toEqual(['start one', 'end one', 'start two', 'end two']);
    });
});

describe('RecreateService.namespaceGroupRoots', () => {
    const inspects: Record<string, { Id: string; Name: string; HostConfig: Record<string, string> }> = {
        x: { Id: 'x1', Name: '/x', HostConfig: { NetworkMode: 'container:a', PidMode: 'container:b' } },
        a: { Id: 'a1', Name: '/a', HostConfig: { NetworkMode: 'bridge' } },
        b: { Id: 'b1', Name: '/b-recreating-1700000000', HostConfig: { IpcMode: 'container:top' } },
        'b-recreating-1700000000': { Id: 'b1', Name: '/b-recreating-1700000000', HostConfig: { IpcMode: 'container:top' } },
        top: { Id: 't1', Name: '/top', HostConfig: {} },
        solo: { Id: 's1', Name: '/solo', HostConfig: {} },
        dx: { Id: 'dx1', Name: '/dx', HostConfig: { NetworkMode: 'container:db', PidMode: 'container:dc' } },
        db: { Id: 'db1', Name: '/db', HostConfig: { NetworkMode: 'container:dtop' } },
        dc: { Id: 'dc1', Name: '/dc', HostConfig: { NetworkMode: 'container:dtop' } },
        dtop: { Id: 'dt1', Name: '/dtop', HostConfig: {} },
    };
    class Fake extends RecreateService {
        constructor() {
            super({ listContainers: async () => [] } as never);
        }
        async inspectOrNull(id: string) {
            return (inspects[id] ?? null) as never;
        }
        protected templateSharedModes() {
            return {};
        }
    }
    const svc = new Fake();

    it('finds each root a container reaches, sorted', async () => {
        expect(await svc.namespaceGroupRoots('x')).toEqual(['a', 'top']);
        expect(await svc.namespaceGroupRoots('solo')).toEqual(['solo']);
        expect(await svc.namespaceGroupRoots('unknown')).toEqual(['unknown']);
    });

    it('a diamond has one root, not the container in the middle', async () => {
        expect(await svc.namespaceGroupRoots('dx')).toEqual(['dtop']);
    });
});

