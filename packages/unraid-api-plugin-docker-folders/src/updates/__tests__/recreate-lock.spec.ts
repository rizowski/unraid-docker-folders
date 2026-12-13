import { afterEach, describe, expect, it, vi } from 'vitest';

import { KeyedMutex, withRecreateLock } from '../recreate-lock.js';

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

    it('counts the timeout from the last time the queue moved, so a long queue does not time out', async () => {
        vi.useFakeTimers();
        const mutex = new KeyedMutex();
        const log: string[] = [];
        const heads = [task(log, 'h1'), task(log, 'h2'), task(log, 'h3')];
        const runs = heads.map((h) => mutex.run('a', h.fn));
        const last = mutex.run('a', async () => 'last', undefined, { timeoutMs: 1000 });
        // Each earlier run holds for 800ms: 2.4s in all, over the 1s timeout, but the queue moves inside it.
        for (const h of heads) {
            await vi.advanceTimersByTimeAsync(800);
            h.finish();
        }
        await vi.advanceTimersByTimeAsync(10);
        await expect(last).resolves.toBe('last');
        await Promise.all(runs);
    });

    it('times out about timeoutMs after the last queue move, not a full window after the timer fires', async () => {
        vi.useFakeTimers();
        const mutex = new KeyedMutex();
        const log: string[] = [];
        const h1 = task(log, 'h1');
        const h2 = task(log, 'h2');
        const r1 = mutex.run('a', h1.fn);
        const r2 = mutex.run('a', h2.fn);
        let message = '';
        const quitter = mutex.run('a', async () => 'never', undefined, { timeoutMs: 1000 }).catch((e: Error) => (message = e.message));
        await vi.advanceTimersByTimeAsync(800);
        h1.finish(); // the queue moves at 800ms; h2 then holds for good
        await vi.advanceTimersByTimeAsync(900); // 1700ms: not yet 1000ms since the move
        expect(message).toBe('');
        await vi.advanceTimersByTimeAsync(150); // 1850ms: 1000ms since the move is 1800ms
        expect(message).toContain('Gave up after 1s');
        h2.finish();
        await Promise.all([r1, r2, quitter]);
    });
});

describe('withRecreateLock', () => {
    it('runs one recreate at a time, even of unrelated containers', async () => {
        const mutex = new KeyedMutex();
        const log: string[] = [];
        const first = task(log, 'first');
        const second = task(log, 'second');
        const waited: number[] = [];
        const runs = [withRecreateLock(first.fn, undefined, mutex), withRecreateLock(second.fn, (secs) => waited.push(secs), mutex)];
        await tick();
        expect(log).toEqual(['start first']);
        expect(waited).toEqual([0]);
        first.finish();
        await tick();
        expect(log).toEqual(['start first', 'end first', 'start second']);
        second.finish();
        expect(await Promise.all(runs)).toEqual(['first', 'second']);
    });

    it('gives up with a message in whole seconds', async () => {
        const mutex = new KeyedMutex();
        const held = task([], 'held');
        const running = withRecreateLock(held.fn, undefined, mutex);
        await expect(withRecreateLock(async () => 'never', undefined, mutex, { timeoutMs: 1_400 })).rejects.toThrow(
            'Gave up after 1s waiting for another update to finish'
        );
        held.finish();
        await running;
    });
});
