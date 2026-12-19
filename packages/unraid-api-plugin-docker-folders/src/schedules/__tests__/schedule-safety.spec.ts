import { execFile } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DatabaseService } from '../../db/database.service.js';
import type { EventBusService } from '../../events/event-bus.service.js';
import { createMigratedDatabase, type TempDatabase } from '../../folders/__tests__/migrate.js';
import { buildTickNotices, MAX_CONSECUTIVE_FAILURES, notifyScheduleResult } from '../schedule-notifications.js';
import {
    ScheduleService,
    type ActionOutcome,
    type ScheduleExecutors,
} from '../schedule.service.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

/** The run-time safety nets (#62). PHP's twin is tests/php/ScheduleRunSafetyTest.php. */
describe('schedule run safety', () => {
    let temp: TempDatabase;
    let db: DatabaseService;
    let service: ScheduleService;
    let outcomes: boolean[];
    let names: Set<string> | null;
    let notify: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        temp = createMigratedDatabase();
        outcomes = [];
        names = new Set(['test-app']);
        notify = vi.fn();
        const run = async (): Promise<ActionOutcome> => {
            const ok = outcomes.shift() ?? true;
            return { success: ok, message: ok ? 'ok' : 'boom' };
        };
        const executors: ScheduleExecutors = {
            containerAction: run,
            stackAction: run,
            backup: run,
            containerNames: async () => names,
        };
        db = new DatabaseService(temp.path);
        service = new ScheduleService(
            db,
            { publish: vi.fn() } as unknown as EventBusService,
            executors
        );
        service.notify = notify as never;
    });
    afterEach(() => temp.cleanup());

    const create = () =>
        service.create({
            name: 'nightly',
            target_type: 'container',
            target_id: 'test-app',
            action: 'restart',
            cron_expression: '0 3 * * *',
        });
    const patch = (sql: string, id: number) => db.write((h) => h.prepare(sql).run(id));
    const row = (id: number) => temp.rows('SELECT * FROM schedules WHERE id = ?', [id])[0]!;

    it('uses one constant for the streak, and it is three', () => {
        expect(MAX_CONSECUTIVE_FAILURES).toBe(3);
    });

    it('keeps a schedule on after two failures, disables on the third, and notifies once', async () => {
        const id = create();
        outcomes = [false, false, false, false];

        await service.execute(id);
        await service.execute(id);
        expect(row(id)).toMatchObject({ enabled: 1, consecutive_failures: 2 });
        expect(notify).not.toHaveBeenCalled();

        const third = await service.execute(id);
        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: 'repeated_failures', consecutive_failures: 3 });
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]![0].description).toBe(
            "Schedule 'nightly' was disabled after 3 failed runs in a row. Last error: boom"
        );
        // The switch-off notice carries the error. The runner's failure
        // notice, sent in the same second, would overwrite it, so none goes.
        expect(third.switched_off).toBe(true);
        notifyScheduleResult(third);
        expect(execFile).not.toHaveBeenCalled();

        // A manual run that fails again does not announce it a second time.
        const fourth = await service.execute(id);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(fourth.switched_off).toBeUndefined();
    });

    it('resets the streak on a success', async () => {
        const id = create();
        outcomes = [false, false, true, false, false];
        for (let i = 0; i < 5; i++) await service.execute(id);
        expect(row(id)).toMatchObject({ enabled: 1, consecutive_failures: 2 });
        expect(notify).not.toHaveBeenCalled();
    });

    it('runs the action on a failed Docker list, and its failure counts toward the three', async () => {
        const id = create();
        outcomes = [false];
        await service.execute(id);
        names = null;
        outcomes = [false, false];
        expect((await service.execute(id)).status).toBe('error');
        expect(row(id)).toMatchObject({ enabled: 1, consecutive_failures: 2 });
        // The second outage failure is the third in a row.
        expect((await service.execute(id)).status).toBe('error');
        expect(row(id)).toMatchObject({
            enabled: 0,
            disabled_reason: 'repeated_failures',
            consecutive_failures: 3,
        });
    });

    it('skips quietly when the container is missing, without touching the streak', async () => {
        const id = create();
        outcomes = [false, false];
        await service.execute(id);
        await service.execute(id);
        names = new Set(['nginx']);

        const result = await service.execute(id);

        expect(result).toMatchObject({ status: 'skipped', success: true, silent: true, message: "Container 'test-app' is missing" });
        expect(row(id)).toMatchObject({ last_run_status: 'skipped', consecutive_failures: 2, enabled: 1 });
        expect(temp.rows('SELECT status, message FROM schedule_history WHERE schedule_id = ? ORDER BY id DESC', [id])[0]).toEqual({
            status: 'skipped',
            message: "Container 'test-app' is missing",
        });
        expect(outcomes).toEqual([]);

        // notifyScheduleResult stays quiet for it.
        notifyScheduleResult(result);
        expect(execFile).not.toHaveBeenCalled();

        names = new Set(['test-app']);
        outcomes = [false];
        await service.execute(id);
        expect(row(id).enabled).toBe(0);
    });

    it('never runs a stack schedule against the container list', async () => {
        const id = service.create({
            name: 's',
            target_type: 'stack',
            target_id: 'gone-stack',
            action: 'restart',
            cron_expression: '0 3 * * *',
        });
        names = new Set();
        const result = await service.execute(id);
        expect(result.status).toBe('success');
    });

    it('does not let a manual run turn a disabled schedule back on', async () => {
        const id = create();
        outcomes = [false, false, false, true];
        for (let i = 0; i < 3; i++) await service.execute(id);
        await service.execute(id);
        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: 'repeated_failures', consecutive_failures: 0 });
    });

    it('clears the reason and the streak when the user turns it back on, edits or retargets it', async () => {
        const id = create();
        outcomes = [false, false, false];
        for (let i = 0; i < 3; i++) await service.execute(id);

        service.toggle(id, true);
        expect(row(id)).toMatchObject({ enabled: 1, disabled_reason: null, consecutive_failures: 0 });
    });

    it('resets the streak on any edit, and clears the reason only on an enabled change or a retarget', () => {
        const id = create();
        patch("UPDATE schedules SET enabled = 0, disabled_reason = 'container_missing', consecutive_failures = 2 WHERE id = ?", id);

        service.update(id, { name: 'renamed' });
        expect(row(id)).toMatchObject({ disabled_reason: 'container_missing', consecutive_failures: 0 });

        // The edit form always sends enabled. Unchanged, it keeps the reason.
        patch('UPDATE schedules SET consecutive_failures = 2 WHERE id = ?', id);
        service.update(id, { name: 'renamed again', enabled: false });
        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: 'container_missing', consecutive_failures: 0 });

        service.update(id, { enabled: true });
        expect(row(id)).toMatchObject({ enabled: 1, disabled_reason: null, consecutive_failures: 0 });

        patch("UPDATE schedules SET disabled_reason = 'container_missing' WHERE id = ?", id);
        service.update(id, { target_id: 'other' });
        expect(row(id).disabled_reason).toBeNull();
    });

    it('resets the streak through bulkSetEnabled, and clears the reason only on a real change', () => {
        const id = create();
        patch("UPDATE schedules SET enabled = 0, disabled_reason = 'container_missing', consecutive_failures = 3 WHERE id = ?", id);
        service.bulkSetEnabled([{ id, enabled: false }]);
        expect(row(id)).toMatchObject({ disabled_reason: 'container_missing', consecutive_failures: 0 });
        patch('UPDATE schedules SET consecutive_failures = 3 WHERE id = ?', id);
        service.toggle(id, false);
        expect(row(id)).toMatchObject({ disabled_reason: 'container_missing', consecutive_failures: 0 });
        service.bulkSetEnabled([{ id, enabled: true }]);
        expect(row(id)).toMatchObject({ enabled: 1, disabled_reason: null, consecutive_failures: 0 });
    });

    it('clears the missing mark of a schedule already off when the bulk entry is pinned', () => {
        const id = create();
        const other = create();
        patch("UPDATE schedules SET enabled = 0, disabled_reason = 'container_missing' WHERE id = ?", id);
        patch("UPDATE schedules SET enabled = 0, disabled_reason = 'container_missing' WHERE id = ?", other);
        service.bulkSetEnabled([
            { id, enabled: false, pin: true },
            { id: other, enabled: false },
        ]);
        expect(row(id)).toMatchObject({ enabled: 0, disabled_reason: null });
        expect(row(other)).toMatchObject({ enabled: 0, disabled_reason: 'container_missing' });
    });

    describe('one notice per kind per runner tick', () => {
        const createNamed = (name: string, failures = 0) => {
            const id = service.create({
                name,
                target_type: 'container',
                target_id: 'test-app',
                action: 'restart',
                cron_expression: '0 3 * * *',
            });
            db.write((h) =>
                h
                    .prepare('UPDATE schedules SET next_run_at = ?, consecutive_failures = ? WHERE id = ?')
                    .run(Math.floor(Date.now() / 1000) - 5, failures, id)
            );
            return id;
        };

        it('sends one notice naming both schedules when two fail in one tick', async () => {
            createNamed('alpha');
            createNamed('beta');
            outcomes = [false, false];

            const results = await service.runDue();

            expect(notify).not.toHaveBeenCalled();
            const notices = buildTickNotices(results);
            expect(notices).toHaveLength(1);
            expect(notices[0]!.subject).toBe('2 schedules failed');
            expect(notices[0]!.description).toContain('alpha: boom');
            expect(notices[0]!.description).toContain('beta: boom');
        });

        it('leaves the switch-off notice to the tick, and the failure notice out of it', async () => {
            createNamed('alpha', MAX_CONSECUTIVE_FAILURES - 1);
            createNamed('beta', MAX_CONSECUTIVE_FAILURES - 1);
            createNamed('gamma');
            outcomes = [false, false, false];

            const results = await service.runDue();

            expect(notify).not.toHaveBeenCalled();
            expect(results.filter((r) => r.switched_off)).toHaveLength(2);
            const notices = buildTickNotices(results);
            expect(notices.map((n) => n.subject)).toEqual(['Schedule failed: gamma', 'Schedules disabled']);
        });

        it('still sends the switch-off notice when a later schedule in the tick throws', async () => {
            createNamed('alpha', MAX_CONSECUTIVE_FAILURES - 1);
            const beta = createNamed('beta');
            outcomes = [false];
            const execute = service.execute.bind(service);
            vi.spyOn(service, 'execute').mockImplementation(async (id, defer) => {
                if (id === beta) throw new Error('database is locked');
                return execute(id, defer);
            });

            await expect(service.runDue()).rejects.toThrow('database is locked');

            expect(notify).toHaveBeenCalledTimes(1);
            expect(notify.mock.calls[0]![0]).toMatchObject({
                subject: 'Schedule disabled',
                description: "Schedule 'alpha' was disabled after 3 failed runs in a row. Last error: boom",
            });
        });

        it('cuts a long error by characters, as PHP does', () => {
            const base = { success: false, status: 'error', target_type: 'container', target_id: 'c', action: 'restart' } as const;
            const notices = buildTickNotices([
                { ...base, name: 'a', message: '😀'.repeat(150) },
                { ...base, name: 'b', message: 'bad' },
            ]);
            expect(notices[0]!.description).toContain(`a: ${'😀'.repeat(100)}...;`);
            expect(notices[0]!.description).not.toContain('😀'.repeat(101));
        });

        it('still sends its own switch-off notice for a manual run', async () => {
            const id = createNamed('alpha', MAX_CONSECUTIVE_FAILURES - 1);
            outcomes = [false];
            await service.execute(id);
            expect(notify).toHaveBeenCalledTimes(1);
        });
    });
});
