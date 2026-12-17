import { Inject, Injectable, Logger } from '@nestjs/common';

import { DOCKER_CLIENT_TOKEN } from '../containers/docker-client.js';
import { DatabaseService } from '../db/database.service.js';
import { EventBusService } from '../events/event-bus.service.js';

/**
 * Container schedules whose container no longer exists (#62). Ported from
 * `classes/ScheduleOrphans.php`.
 *
 * An orphan is a schedule with `target_type = 'container'` whose `target_id`
 * (the container name) is absent from a SUCCESSFUL list of all containers. A
 * stopped container is listed, so it is never an orphan. A list that failed is
 * not an empty list: when Docker does not answer, nothing is an orphan.
 *
 * Stack schedules are left out on purpose. A stack with no containers is
 * usually `compose down`, not gone, and nothing here can tell the two apart.
 */

export interface OrphanDockerClient {
    listContainers(options: { all: boolean }): Promise<{ Names?: string[] }[]>;
}

export interface OrphanSchedule {
    id: number;
    name: string;
    target_id: string;
    action: string;
    enabled: boolean;
}

export interface OrphanList {
    docker_available: boolean;
    orphans: OrphanSchedule[];
}

interface ContainerScheduleRow {
    id: number;
    name: string;
    target_id: string;
    action: string;
    enabled: number;
}

/** The names Docker lists, or null when the list failed. */
export async function liveContainerNames(docker: OrphanDockerClient): Promise<Set<string> | null> {
    try {
        const list = await docker.listContainers({ all: true });
        if (!Array.isArray(list)) return null;
        const names = new Set<string>();
        for (const container of list) {
            for (const name of container.Names ?? []) names.add(name.replace(/^\//, ''));
        }
        return names;
    } catch {
        return null;
    }
}

/** A null `names` (failed list) yields none. */
export function findOrphans(rows: ContainerScheduleRow[], names: Set<string> | null): ContainerScheduleRow[] {
    if (names === null) return [];
    return rows.filter((row) => !names.has(row.target_id));
}

@Injectable()
export class ScheduleOrphanService {
    private readonly logger = new Logger(ScheduleOrphanService.name);

    constructor(
        private readonly db: DatabaseService,
        private readonly events: EventBusService,
        @Inject(DOCKER_CLIENT_TOKEN) private readonly docker: OrphanDockerClient
    ) {}

    private containerSchedules(): ContainerScheduleRow[] {
        return this.db.read(
            (db) =>
                db
                    .prepare(
                        "SELECT id, name, target_id, action, enabled FROM schedules WHERE target_type = 'container' ORDER BY name ASC"
                    )
                    .all() as unknown as ContainerScheduleRow[]
        );
    }

    async list(): Promise<OrphanList> {
        const names = await liveContainerNames(this.docker);
        if (names === null) return { docker_available: false, orphans: [] };
        const orphans = findOrphans(this.containerSchedules(), names).map((row) => ({
            id: Number(row.id),
            name: row.name,
            target_id: row.target_id,
            action: row.action,
            enabled: Boolean(row.enabled),
        }));
        return { docker_available: true, orphans };
    }

    /**
     * Delete the given schedules that are still orphaned right now. The list
     * is read again here, so an id the caller saw earlier is not deleted when
     * its container came back or Docker stopped answering.
     */
    async remove(ids: number[]): Promise<{ deleted: number; skipped: number }> {
        const wanted = [...new Set(ids.map((id) => Math.trunc(Number(id))).filter((id) => id > 0))];
        const names = await liveContainerNames(this.docker);
        if (names === null || wanted.length === 0) return { deleted: 0, skipped: wanted.length };

        const confirmed = findOrphans(
            this.containerSchedules().filter((row) => wanted.includes(Number(row.id))),
            names
        ).map((row) => Number(row.id));

        if (confirmed.length > 0) {
            this.db.write((db) => {
                const del = db.prepare('DELETE FROM schedules WHERE id = ?');
                for (const id of confirmed) del.run(id);
            });
            this.events.publish('schedules', 'deleted');
            this.logger.log(`Removed ${confirmed.length} orphaned schedule(s)`);
        }
        return { deleted: confirmed.length, skipped: wanted.length - confirmed.length };
    }
}
