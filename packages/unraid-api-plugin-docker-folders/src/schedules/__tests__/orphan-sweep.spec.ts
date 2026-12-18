import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DatabaseService } from '../../db/database.service.js';
import type { EventBusService } from '../../events/event-bus.service.js';
import { createMigratedDatabase, type TempDatabase } from '../../folders/__tests__/migrate.js';
import {
    liveContainerNames,
    DISABLE_AFTER_SECONDS,
    MIN_SWEEPS,
    ORPHAN_SWEEP_JOB,
    planOrphanSweep,
    ScheduleOrphanService,
    type OrphanDockerClient,
    type SweepRow,
} from '../schedule-orphans.js';
import { RUNNER_JOBS } from '../scheduler.service.js';

/** The cases PHP's ScheduleOrphansTest reads too, so the two cannot drift. */
interface Case {
    name: string;
    now: number;
    names: string[] | null;
    rows: SweepRow[];
    updates: unknown[];
    disable: number[];
    enable: number[];
    reenable?: boolean;
}
const fixture = JSON.parse(readFileSync(join(__dirname, 'orphan-sweep.fixture.json'), 'utf8')) as {
    disableAfterSeconds: number;
    minSweeps: number;
    cases: Case[];
};

describe('planOrphanSweep (parity with ScheduleOrphans::planSweep)', () => {
    it('uses the same window as PHP', () => {
        expect(DISABLE_AFTER_SECONDS).toBe(fixture.disableAfterSeconds);
        expect(MIN_SWEEPS).toBe(fixture.minSweeps);
    });

    it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        const plan = planOrphanSweep(c.now, c.rows, c.names === null ? null : new Set(c.names), c.reenable === true);
        expect(plan.updates).toEqual(c.updates);
        expect(plan.disable).toEqual(c.disable);
        expect(plan.enable).toEqual(c.enable);
    });

    it('is named in the runner heartbeat so PHP stands down for it', () => {
        expect(RUNNER_JOBS).toContain(ORPHAN_SWEEP_JOB);
    });
});

describe('ScheduleOrphanService.sweep', () => {
    let temp: TempDatabase;
    let db: DatabaseService;
    let publish: ReturnType<typeof vi.fn>;
    let notify: ReturnType<typeof vi.fn>;
    let lists: ({ Names: string[] }[] | Error)[];
    let listCalls: number;
    let onList: ((call: number) => void) | null;

    beforeEach(() => {
        temp = createMigratedDatabase();
        db = new DatabaseService(temp.path);
        publish = vi.fn();
        notify = vi.fn();
        lists = [];
        listCalls = 0;
        onList = null;
    });
    afterEach(() => temp.cleanup());

    /** Each list call answers the next entry; the last one repeats. */
    const docker: OrphanDockerClient = {
        listContainers: async () => {
            listCalls += 1;
            onList?.(listCalls);
            const next = lists.length > 1 ? lists.shift()! : lists[0]!;
            if (next instanceof Error) throw next;
            return next;
        },
    };
    const service = () => new ScheduleOrphanService(db, { publish } as unknown as EventBusService, docker);
    const sweep = (svc: ScheduleOrphanService, now: number) => svc.sweep(now, notify as never);

    function seed(type: string, target: string, extra: { enabled?: number; reason?: string | null } = {}): number {
        return db.write((h) =>
            Number(
                h
                    .prepare(
                        `INSERT INTO schedules (name, target_type, target_id, action, cron_expression, enabled, disabled_reason, next_run_at, created_at, updated_at)
                         VALUES (?, ?, ?, 'restart', '0 3 * * *', ?, ?, 1000, 0, 0)`
                    )
                    .run(`${type}:${target}`, type, target, extra.enabled ?? 1, extra.reason ?? null).lastInsertRowid
            )
        );
    }
    /** Mark a schedule as seen gone since `since` on `sweeps` sweeps. */
    const missing = (id: number, since: number, sweeps: number) =>
        db.write((h) =>
            h.prepare('UPDATE schedules SET missing_since = ?, missing_sweeps = ? WHERE id = ?').run(since, sweeps, id)
        );
    const state = (id: number) => temp.rows('SELECT missing_since, missing_sweeps FROM schedules WHERE id = ?', [id])[0];
    const row = (id: number) => temp.rows('SELECT * FROM schedules WHERE id = ?', [id])[0]!;
    const count = () => temp.rows('SELECT id FROM schedules').length;
    const nginx = [{ Names: ['/nginx'] }];
    const reenableOnReturn = (on: boolean) =>
        db.write((h) =>
            h
                .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('schedules_reenable_on_return', ?, 0)")
                .run(on ? '1' : '0')
        );

    it('keeps a schedule on while it has been gone under ten minutes or on one sweep', async () => {
        const id = seed('container', 'test-app');
        lists = [nginx];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_000_300);

        expect(row(id).enabled).toBe(1);
        expect(state(id)).toEqual({ missing_since: 1_000_000, missing_sweeps: 2 });
        expect(notify).not.toHaveBeenCalled();
    });

    it('disables after ten minutes over two sweeps, notifies once, deletes nothing and spares stacks', async () => {
        const id = seed('container', 'test-app');
        const stack = seed('stack', 'test-app');
        lists = [nginx];
        const svc = service();
        await sweep(svc, 1_000_000);
        const result = await sweep(svc, 1_000_600);

        expect(result.disabled.map((d) => d.target_id)).toEqual(['test-app']);
        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: 'container_missing' });
        expect(row(stack)).toMatchObject({ enabled: 1, disabled_reason: null });
        expect(count()).toBe(2);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]![0].description).toBe(
            "Schedule 'container:test-app' was disabled because container 'test-app' no longer exists. It stays disabled until you turn it back on."
        );
        expect(publish).toHaveBeenCalledWith('schedules', 'updated');

        // Not announced a second time.
        await sweep(svc, 1_000_900);
        expect(notify).toHaveBeenCalledTimes(1);
    });

    it('never touches or re-enables a schedule the user switched off', async () => {
        const id = seed('container', 'test-app', { enabled: 0 });
        missing(id, 1_000_000, 5);
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_090_000);
        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: null });

        lists = [[{ Names: ['/test-app'] }]];
        await sweep(svc, 1_090_400);
        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: null });
        expect(notify).not.toHaveBeenCalled();
    });

    it('keeps a container_missing schedule off when the name returns, by default', async () => {
        const id = seed('container', 'test-app');
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_000_600);
        notify.mockClear();

        lists = [[{ Names: ['/test-app'] }]];
        await sweep(svc, 1_700_000_000);

        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: 'container_missing', missing_since: null });
        expect(notify).not.toHaveBeenCalled();
    });

    it('says it turns back on when the setting is on', async () => {
        reenableOnReturn(true);
        seed('container', 'test-app');
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_000_600);
        expect(notify.mock.calls[0]![0].description).toContain('It turns back on if the container returns.');
    });

    it('sends one notice naming all schedules when several are disabled or turned on in one sweep', async () => {
        reenableOnReturn(true);
        seed('container', 'a');
        seed('container', 'b');
        seed('container', 'c');
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_000_600);
        expect(notify).toHaveBeenCalledTimes(1);
        const text = notify.mock.calls[0]![0].description as string;
        expect(text).toContain('3 schedules were disabled');
        for (const n of ['container:a (a)', 'container:b (b)', 'container:c (c)']) expect(text).toContain(n);

        notify.mockClear();
        lists = [[{ Names: ['/a'] }, { Names: ['/b'] }, { Names: ['/c'] }]];
        await sweep(svc, 1_700_000_000);
        expect(notify).toHaveBeenCalledTimes(1);
        const back = notify.mock.calls[0]![0].description as string;
        expect(back).toContain('3 schedules were turned back on');
        for (const n of ['container:a (a)', 'container:b (b)', 'container:c (c)']) expect(back).toContain(n);
    });

    it('turns a container_missing schedule back on from now when the name returns, and notifies once', async () => {
        reenableOnReturn(true);
        const id = seed('container', 'test-app');
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_000_600);
        expect(row(id).disabled_reason).toBe('container_missing');
        notify.mockClear();

        const now = 1_700_000_000;
        lists = [[{ Names: ['/test-app'] }]];
        await sweep(svc, now);

        expect(row(id)).toMatchObject({ enabled: 1, disabled_reason: null, missing_since: null, missing_sweeps: 0 });
        expect(Number(row(id).next_run_at)).toBeGreaterThan(now);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]![0].description).toContain('turned back on');
        await sweep(svc, now + 300);
        expect(notify).toHaveBeenCalledTimes(1);
    });

    it('turns on a schedule whose container is already back when the setting is switched on later', async () => {
        const gone = seed('container', 'test-app', { enabled: 0, reason: 'container_missing' });
        const stopped = seed('container', 'stopped-app', { enabled: 0, reason: 'container_missing' });
        const swapped = seed('container', 'swapped', { enabled: 0, reason: 'container_missing' });
        const user = seed('container', 'user-off', { enabled: 0, reason: null });
        const failing = seed('container', 'flaky', { enabled: 0, reason: 'repeated_failures' });
        const stack = seed('stack', 'some-stack');
        const list = [
            { Names: ['/test-app'] },
            { Names: ['/stopped-app'] },
            { Names: ['/swapped-recreating-1700000000'] },
            { Names: ['/user-off'] },
            { Names: ['/flaky'] },
        ];
        lists = [list];
        const svc = service();

        reenableOnReturn(false);
        await sweep(svc, 1_700_000_000);
        expect(row(gone).enabled).toBe(0);
        expect(notify).not.toHaveBeenCalled();

        reenableOnReturn(true);
        await sweep(svc, 1_700_000_300);
        for (const id of [gone, stopped, swapped]) {
            expect(row(id)).toMatchObject({ enabled: 1, disabled_reason: null });
        }
        expect(row(user)).toMatchObject({ enabled: 0, disabled_reason: null });
        expect(row(failing)).toMatchObject({ enabled: 0, disabled_reason: 'repeated_failures' });
        expect(row(stack).enabled).toBe(1);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]![0].description).toContain('3 schedules were turned back on');
    });

    it('gives the disabled and enabled sweep notices different events', async () => {
        const { sweepNotices } = await import('../schedule-orphans.js');
        const rows = [{ name: 'a', target_id: 'a' }];
        const events = sweepNotices(rows, rows, true).map((n) => n.event);
        expect(events).toEqual(['Docker Folders schedule container missing', 'Docker Folders schedule enabled']);
    });

    it('never re-enables a schedule disabled for repeated failures', async () => {
        const id = seed('container', 'test-app', { enabled: 0, reason: 'repeated_failures' });
        lists = [[{ Names: ['/test-app'] }]];
        await sweep(service(), 1_000_000);
        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: 'repeated_failures' });
        expect(notify).not.toHaveBeenCalled();
    });

    it('leaves everything alone when the Docker list fails', async () => {
        const id = seed('container', 'test-app');
        const off = seed('container', 'nginx', { enabled: 0, reason: 'container_missing' });
        missing(id, 1_000_000, 11);
        lists = [new Error('socket down')];
        const before = [row(id), row(off)];

        const result = await sweep(service(), 2_000_000);

        expect(result).toEqual({ disabled: [], enabled: [] });
        expect([row(id), row(off)]).toEqual(before);
    });

    it('resets the window when the name comes back', async () => {
        const id = seed('container', 'test-app');
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_000_000);

        lists = [[{ Names: ['/test-app'] }]];
        await sweep(svc, 1_050_000);
        expect(state(id)).toEqual({ missing_since: null, missing_sweeps: 0 });
    });

    it('keeps it on when the name is back on the re-check before disabling', async () => {
        const id = seed('container', 'test-app');
        missing(id, 1_000_000, MIN_SWEEPS - 1);

        // Gone on the first read of this sweep, back on the second.
        lists = [[], [{ Names: ['/test-app'] }]];
        expect((await sweep(service(), 1_000_600)).disabled).toEqual([]);
        expect(listCalls).toBe(2);
        expect(row(id).enabled).toBe(1);
    });

    it('keeps a schedule retargeted between the two reads', async () => {
        const id = seed('container', 'test-app');
        missing(id, 1_000_000, MIN_SWEEPS - 1);
        lists = [nginx];
        onList = (call) => {
            if (call === 2) db.write((h) => h.prepare("UPDATE schedules SET target_id = 'nginx' WHERE id = ?").run(id));
        };

        expect((await sweep(service(), 1_000_600)).disabled).toEqual([]);
        expect(listCalls).toBe(2);
        expect(row(id)).toMatchObject({ target_id: 'nginx', enabled: 1 });
        expect(notify).not.toHaveBeenCalled();
    });

    it('counts a container left at its recreating name as present', async () => {
        lists = [[{ Names: ['/test-app-recreating-1700000000'] }]];
        const names = await liveContainerNames(docker);
        expect(names?.has('test-app')).toBe(true);
    });

    it('never disables a stopped container', async () => {
        const id = seed('container', 'test-app');
        lists = [[{ Names: ['/test-app'] }]];
        await sweep(service(), 1_000_000);
        expect(state(id)).toEqual({ missing_since: null, missing_sweeps: 0 });
    });

    it('sweeps at most every five minutes', async () => {
        const id = seed('container', 'test-app');
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_000_060);
        expect(state(id)!.missing_sweeps).toBe(1);
    });
});
