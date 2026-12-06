/** The longest a recreate waits for another one to finish. */
const DEFAULT_TIMEOUT_MS = 600_000;
/** How often a waiting caller is told it is still queued. */
const DEFAULT_HEARTBEAT_MS = 15_000;

/**
 * An in-process async mutex per key, first come first served. The plugin is
 * one process, and PHP never runs updates while it is the active backend, so
 * this is all the serialization the plugin needs (`withRecreateLock()`
 * in `config.php` is the PHP half).
 */
export class KeyedMutex {
    private readonly tails = new Map<string, Promise<void>>();
    /** When a run of each key last finished: a waiter's sign that the queue moves. */
    private readonly finishedAt = new Map<string, number>();

    /**
     * Run `fn` once every earlier `run` of the same key has finished.
     * `onWait(seconds)` is called as soon as the key is found busy, then
     * every `heartbeatMs`, so a caller can keep a stream from going silent.
     * Rejects after `timeoutMs` without the queue moving: the clock counts from
     * the last time an earlier run of the key finished, so a long queue of
     * legitimate work does not time out, only a holder that stays too long.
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
            const started = performance.now();
            const seconds = () => Math.round((performance.now() - started) / 1000);
            onWait?.(0);
            const beat = onWait ? setInterval(() => onWait(seconds()), heartbeatMs) : null;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const ready = prev.then(() => 'ready' as const);
            try {
                for (;;) {
                    const seen = this.finishedAt.get(key) ?? 0;
                    const left = timeoutMs - (performance.now() - Math.max(started, seen));
                    const timedOut = new Promise<'timeout'>((resolve) => {
                        timer = setTimeout(() => resolve('timeout'), Math.max(0, left));
                    });
                    const outcome = await Promise.race([ready, timedOut]);
                    clearTimeout(timer);
                    if (outcome === 'ready') break;
                    if ((this.finishedAt.get(key) ?? 0) !== seen) continue; // an earlier run finished: wait on
                    // Give up the place in line, but keep the chain intact for those behind.
                    void prev.then(() => this.finish(key, tail, release));
                    throw new Error(
                        `Gave up after ${Math.round(timeoutMs / 1000)}s waiting for another update to finish`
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
        this.finishedAt.set(key, performance.now());
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
    }
}

const sharedMutex = new KeyedMutex();

/**
 * Run `fn` while no other recreate runs in this process. A parent's recreate
 * and its dependents' recreates run inside one `fn`, so two calls cannot
 * recreate a parent and its child at the same time (issue #49). Pulls do not
 * take it; only the recreate step waits.
 */
export function withRecreateLock<T>(
    fn: () => Promise<T>,
    onWait?: (secondsWaited: number) => void,
    mutex: KeyedMutex = sharedMutex,
    options?: { timeoutMs?: number; heartbeatMs?: number }
): Promise<T> {
    return mutex.run('recreate', fn, onWait, options);
}
