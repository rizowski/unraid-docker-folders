import type { RecreateService } from './recreate.service.js';

/** The longest a recreate waits for another one of the same group. */
const DEFAULT_TIMEOUT_MS = 600_000;
/** How often a waiting caller is told it is still queued. */
const DEFAULT_HEARTBEAT_MS = 15_000;

/**
 * An in-process async mutex per key, first come first served. The plugin is
 * one process, and PHP never runs updates while it is the active backend, so
 * this is all the serialization the plugin needs (`withRecreateGroupLock()`
 * in `config.php` is the PHP half).
 */
export class KeyedMutex {
    private readonly tails = new Map<string, Promise<void>>();

    /**
     * Run `fn` once every earlier `run` of the same key has finished.
     * `onWait(seconds)` is called as soon as the key is found busy, then
     * every `heartbeatMs`, so a caller can keep a stream from going silent.
     * Rejects after `timeoutMs` of waiting without running `fn`.
     */
    async run<T>(
        key: string,
        fn: () => Promise<T>,
        onWait?: (secondsWaited: number) => void,
        { timeoutMs = DEFAULT_TIMEOUT_MS, heartbeatMs = DEFAULT_HEARTBEAT_MS } = {}
    ): Promise<T> {
        const prev = this.tails.get(key);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const tail = (prev ?? Promise.resolve()).then(() => gate);
        this.tails.set(key, tail);

        if (prev) {
            const started = Date.now();
            const seconds = () => Math.round((Date.now() - started) / 1000);
            onWait?.(0);
            const beat = onWait ? setInterval(() => onWait(seconds()), heartbeatMs) : null;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timedOut = new Promise<'timeout'>((resolve) => {
                timer = setTimeout(() => resolve('timeout'), timeoutMs);
            });
            try {
                if ((await Promise.race([prev.then(() => 'ready' as const), timedOut])) === 'timeout') {
                    // Give up the place in line, but keep the chain intact for those behind.
                    void prev.then(() => this.finish(key, tail, release));
                    throw new Error(
                        `Gave up after ${Math.round(timeoutMs / 1000)}s waiting for another update of the same containers to finish`
                    );
                }
            } finally {
                if (beat) clearInterval(beat);
                clearTimeout(timer);
            }
        }

        try {
            return await fn();
        } finally {
            this.finish(key, tail, release);
        }
    }

    private finish(key: string, tail: Promise<void>, release: () => void): void {
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
    }
}

const sharedMutex = new KeyedMutex();

type GroupClient = Pick<RecreateService, 'namespaceGroupRoot'> & Partial<Pick<RecreateService, 'namespaceGroupRoots'>>;

/**
 * Run `fn` while holding the lock of the namespace group `id` belongs to: the
 * topmost container it joins (`--net=container:X`, IPC, PID), or itself. A
 * parent's recreate and its dependents' recreates run under one lock, so two
 * calls cannot recreate a parent and its child at the same time, or recreate
 * a child while the parent's dependents step runs (issue #49). Unrelated
 * groups do not wait for each other. The group is looked up again once the
 * lock is held, and the lock is retried when it moved. `id` may be a function
 * that gives the container's current id or name, for a caller whose container
 * can be recreated, and so renumbered, while it waits.
 */
export async function withRecreateGroupLock<T>(
    client: GroupClient,
    id: string | (() => Promise<string>),
    fn: () => Promise<T>,
    onWait?: (group: string, secondsWaited: number) => void,
    mutex: KeyedMutex = sharedMutex,
    options?: { timeoutMs?: number; heartbeatMs?: number }
): Promise<T> {
    const ref = async () => (typeof id === 'string' ? id : id());
    // A container that joins two parents has two roots and takes both locks,
    // in sorted order, so two such containers cannot wait on each other.
    const rootsOf = async () => {
        const current = await ref();
        const roots = client.namespaceGroupRoots
            ? await client.namespaceGroupRoots(current)
            : [await client.namespaceGroupRoot(current)];
        return [...roots].sort();
    };
    // One timeout for the whole acquire, however many locks it takes.
    const deadline = Date.now() + (options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const moved = Symbol('moved');
    for (let attempt = 0; attempt < 3; attempt++) {
        const groups = await rootsOf();
        const run = (index: number): Promise<T | typeof moved> =>
            index === groups.length
                ? (async () => (attempt < 2 && (await rootsOf()).join('\0') !== groups.join('\0') ? moved : fn())) ()
                : mutex.run<T | typeof moved>(
                      groups[index],
                      () => run(index + 1),
                      onWait && ((secs) => onWait(groups[index], secs)),
                      { ...options, timeoutMs: Math.max(0, deadline - Date.now()) }
                  );
        const result = await run(0);
        if (result !== moved) return result;
    }
    throw new Error(`Cannot settle which containers ${await ref()} belongs with`);
}
