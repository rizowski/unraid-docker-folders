import type { Provider } from '@nestjs/common';

/**
 * The clock and the sleep every retry and poll wait goes through, so the
 * end-to-end suite can shorten the waits. Mirrors `dfmSleepMs()` in the PHP
 * backend's `include/env.php`: the same `DFM_RETRY_SCALE` multiplier, 1 by
 * default, read from the process environment only.
 */
export interface Clock {
    /** Milliseconds since the epoch. */
    now(): number;
    /** Wait `ms` milliseconds, scaled by `DFM_RETRY_SCALE`. */
    sleep(ms: number): Promise<void>;
}

export const DFM_CLOCK = 'DOCKER_FOLDERS_CLOCK';
export const DOCKER_SOCKET_TOKEN = 'DOCKER_FOLDERS_DOCKER_SOCKET';

/** The multiplier for waits. A missing, non-numeric or negative value means 1. */
export function retryScale(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DFM_RETRY_SCALE;
    if (raw === undefined || raw.trim() === '') return 1;
    const scale = Number(raw);
    return Number.isFinite(scale) && scale >= 0 ? scale : 1;
}

/** How long a wait of `ms` really takes under `DFM_RETRY_SCALE`. */
export function scaledSleepMs(ms: number, env: NodeJS.ProcessEnv = process.env): number {
    return Math.round(Math.max(0, ms) * retryScale(env));
}

export function createClock(env: NodeJS.ProcessEnv = process.env): Clock {
    return {
        now: () => Date.now(),
        sleep: (ms) => {
            const real = scaledSleepMs(ms, env);
            return real > 0 ? new Promise<void>((resolve) => setTimeout(resolve, real)) : Promise.resolve();
        },
    };
}

/** The clock the services use unless a test hands them another. */
export const defaultClock: Clock = createClock();

export const clockProvider: Provider = { provide: DFM_CLOCK, useValue: defaultClock };

export const DEFAULT_DOCKER_SOCKET = '/var/run/docker.sock';

/** `DOCKER_SOCKET`, then `DFM_DOCKER_SOCKET`, then the stock path. Same order as config.php. */
export function resolveDockerSocketPath(env: NodeJS.ProcessEnv = process.env): string {
    return env.DOCKER_SOCKET || env.DFM_DOCKER_SOCKET || DEFAULT_DOCKER_SOCKET;
}

export const dockerSocketProvider: Provider = { provide: DOCKER_SOCKET_TOKEN, useFactory: () => resolveDockerSocketPath() };
