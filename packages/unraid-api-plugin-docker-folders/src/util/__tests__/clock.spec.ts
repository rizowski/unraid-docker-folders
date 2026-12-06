import { describe, expect, it } from 'vitest';
import { createClock, DEFAULT_DOCKER_SOCKET, resolveDockerSocketPath, retryScale, scaledSleepMs } from '../clock.js';

describe('retryScale', () => {
    it('is 1 when DFM_RETRY_SCALE is unset, blank, negative or not a number', () => {
        expect(retryScale({})).toBe(1);
        expect(retryScale({ DFM_RETRY_SCALE: ' ' })).toBe(1);
        expect(retryScale({ DFM_RETRY_SCALE: '-2' })).toBe(1);
        expect(retryScale({ DFM_RETRY_SCALE: 'fast' })).toBe(1);
    });

    it('reads a valid multiplier, 0 included', () => {
        expect(retryScale({ DFM_RETRY_SCALE: '0.01' })).toBe(0.01);
        expect(retryScale({ DFM_RETRY_SCALE: '0' })).toBe(0);
    });
});

describe('scaledSleepMs', () => {
    it('keeps the wait by default and scales it with the override', () => {
        expect(scaledSleepMs(1000, {})).toBe(1000);
        expect(scaledSleepMs(1000, { DFM_RETRY_SCALE: '0.01' })).toBe(10);
        expect(scaledSleepMs(-5, {})).toBe(0);
    });
});

describe('createClock', () => {
    it('sleeps at once when the scale is 0', async () => {
        const clock = createClock({ DFM_RETRY_SCALE: '0' });
        const start = Date.now();
        await clock.sleep(10_000);
        expect(Date.now() - start).toBeLessThan(500);
    });

    it('reports the wall clock', () => {
        const before = Date.now();
        expect(createClock({}).now()).toBeGreaterThanOrEqual(before);
    });
});

describe('resolveDockerSocketPath', () => {
    it('defaults to the stock socket', () => {
        expect(resolveDockerSocketPath({})).toBe('/var/run/docker.sock');
        expect(DEFAULT_DOCKER_SOCKET).toBe('/var/run/docker.sock');
    });

    it('prefers DOCKER_SOCKET over DFM_DOCKER_SOCKET', () => {
        expect(resolveDockerSocketPath({ DFM_DOCKER_SOCKET: '/tmp/a.sock' })).toBe('/tmp/a.sock');
        expect(resolveDockerSocketPath({ DOCKER_SOCKET: '/tmp/b.sock', DFM_DOCKER_SOCKET: '/tmp/a.sock' })).toBe('/tmp/b.sock');
    });
});
