import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DatabaseService } from '../../db/database.service.js';
import type { EventBusService } from '../../events/event-bus.service.js';
import { createMigratedDatabase, type TempDatabase } from '../../folders/__tests__/migrate.js';
import { ScheduleOrphanService, type OrphanDockerClient } from '../schedule-orphans.js';

/** Ported from `tests/php/ScheduleOrphansTest.php`. */

function docker(result: { Names?: string[] }[] | Error): OrphanDockerClient {
    return {
        listContainers: vi.fn(async () => {
            if (result instanceof Error) throw result;
            return result;
        }),
    };
}

const listed = (...names: string[]) => names.map((n) => ({ Names: [`/${n}`] }));

describe('ScheduleOrphanService', () => {
    let temp: TempDatabase;
    let db: DatabaseService;
    let publish: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        temp = createMigratedDatabase();
        db = new DatabaseService(temp.path);
        publish = vi.fn();
    });
    afterEach(() => temp.cleanup());

    const service = (client: OrphanDockerClient) =>
        new ScheduleOrphanService(db, { publish } as unknown as EventBusService, client);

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

    const remaining = () => temp.rows('SELECT id FROM schedules ORDER BY id').map((r) => Number(r.id));

    it('lists a schedule whose container Docker no longer lists', async () => {
        seed('container', 'test-app');
        seed('container', 'nginx');

        const result = await service(docker(listed('nginx'))).list();

        expect(result.docker_available).toBe(true);
        expect(result.orphans.map((o) => o.target_id)).toEqual(['test-app']);
    });

    it('does not treat a stopped container as an orphan', async () => {
        seed('container', 'test-app');
        const result = await service(docker([{ Names: ['/test-app'] }])).list();
        expect(result.orphans).toEqual([]);
    });

    it('does not treat a recreated container (same name, new id) as an orphan', async () => {
        seed('container', 'test-app');
        const result = await service(docker([{ Names: ['/test-app'], Id: 'new-id' } as never])).list();
        expect(result.orphans).toEqual([]);
    });

    it('reports nothing and deletes nothing when the Docker list fails', async () => {
        const id = seed('container', 'test-app');
        const svc = service(docker(new Error('socket down')));

        const result = await svc.list();
        expect(result).toEqual({ docker_available: false, orphans: [] });

        expect(await svc.remove([id])).toEqual({ deleted: 0, skipped: 1 });
        expect(remaining()).toEqual([id]);
    });

    it('treats a successful empty list as every container being gone', async () => {
        seed('container', 'test-app');
        expect((await service(docker([])).list()).orphans).toHaveLength(1);
    });

    it('never lists stack schedules', async () => {
        seed('stack', 'gone-stack');
        expect((await service(docker([])).list()).orphans).toEqual([]);
    });

    it('removes only the ids still orphaned at delete time and announces it', async () => {
        const gone = seed('container', 'test-app');
        const back = seed('container', 'nginx');
        const stack = seed('stack', 'gone-stack');

        const result = await service(docker(listed('nginx'))).remove([gone, back, stack]);

        expect(result).toEqual({ deleted: 1, skipped: 2 });
        expect(remaining()).toEqual([back, stack]);
        expect(publish).toHaveBeenCalledWith('schedules', 'deleted');
    });
});
