import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DatabaseService } from '../../db/database.service.js';
import type { EventBusService } from '../../events/event-bus.service.js';
import { createMigratedDatabase, type TempDatabase } from '../../folders/__tests__/migrate.js';
import {
    ORPHAN_SWEEP_JOB,
    planOrphanSweep,
    REMOVE_AFTER_SECONDS,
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
    delete: number[];
}
const fixture = JSON.parse(readFileSync(join(__dirname, 'orphan-sweep.fixture.json'), 'utf8')) as {
    removeAfterSeconds: number;
    cases: Case[];
};

describe('planOrphanSweep (parity with ScheduleOrphans::planSweep)', () => {
    it('uses the same window as PHP', () => {
        expect(REMOVE_AFTER_SECONDS).toBe(fixture.removeAfterSeconds);
    });

    it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        const plan = planOrphanSweep(c.now, c.rows, c.names === null ? null : new Set(c.names));
        expect(plan.updates).toEqual(c.updates);
        expect(plan.delete).toEqual(c.delete);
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

    beforeEach(() => {
        temp = createMigratedDatabase();
        db = new DatabaseService(temp.path);
        publish = vi.fn();
        notify = vi.fn();
        lists = [];
    });
    afterEach(() => temp.cleanup());

    /** Each list call answers the next entry; the last one repeats. */
    const docker: OrphanDockerClient = {
        listContainers: async () => {
            const next = lists.length > 1 ? lists.shift()! : lists[0]!;
            if (next instanceof Error) throw next;
            return next;
        },
    };
    const service = () => new ScheduleOrphanService(db, { publish } as unknown as EventBusService, docker);
    const sweep = (svc: ScheduleOrphanService, now: number) => svc.sweep(now, notify as never);

    function seed(type: string, target: string): number {
        return db.write((h) =>
            Number(
                h
                    .prepare(
                        `INSERT INTO schedules (name, target_type, target_id, action, cron_expression, enabled, next_run_at, created_at, updated_at)
                         VALUES (?, ?, ?, 'restart', '0 3 * * *', 1, 1000, 0, 0)`
                    )
                    .run(`${type}:${target}`, type, target).lastInsertRowid
            )
        );
    }
    const state = (id: number) => temp.rows('SELECT missing_since, missing_sweeps FROM schedules WHERE id = ?', [id])[0];
    const count = () => temp.rows('SELECT id FROM schedules').length;
    const nginx = [{ Names: ['/nginx'] }];

    it('keeps a schedule missing for less than 24 hours', async () => {
        const id = seed('container', 'test-app');
        lists = [nginx];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_000_000 + 3600);

        expect(count()).toBe(1);
        expect(state(id)).toEqual({ missing_since: 1_000_000, missing_sweeps: 2 });
        expect(notify).not.toHaveBeenCalled();
    });

    it('deletes after 24 hours over two sweeps, notifies once, and spares stacks', async () => {
        seed('container', 'test-app');
        const stack = seed('stack', 'test-app');
        lists = [nginx];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_050_000);
        const deleted = await sweep(svc, 1_086_400);

        expect(deleted.map((d) => d.target_id)).toEqual(['test-app']);
        expect(temp.rows('SELECT id FROM schedules').map((r) => Number(r.id))).toEqual([stack]);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]![0].description).toContain("container 'test-app' no longer exists");
        expect(publish).toHaveBeenCalledWith('schedules', 'deleted');
    });

    it('leaves the window alone when the Docker list fails', async () => {
        const id = seed('container', 'test-app');
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_000_000);
        const before = state(id);

        lists = [new Error('socket down')];
        expect(await sweep(svc, 2_000_000)).toEqual([]);
        expect(state(id)).toEqual(before);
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

    it('keeps it when the name is back on the re-check before deleting', async () => {
        seed('container', 'test-app');
        lists = [[]];
        const svc = service();
        await sweep(svc, 1_000_000);
        await sweep(svc, 1_050_000);

        // Gone on the first read of this sweep, back on the second.
        lists = [[], [{ Names: ['/test-app'] }]];
        expect(await sweep(svc, 1_086_400)).toEqual([]);
        expect(count()).toBe(1);
    });

    it('never tracks a stopped container', async () => {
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
