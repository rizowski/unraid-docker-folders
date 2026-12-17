import { Inject, Injectable, Logger } from '@nestjs/common';

import type { DatabaseSync } from 'node:sqlite';

import { DOCKER_CLIENT_TOKEN } from '../containers/docker-client.js';
import { DatabaseService } from '../db/database.service.js';
import { EventBusService } from '../events/event-bus.service.js';
import { stripLeadingSlash } from '../updates/docker-refs.js';
import { nowSeconds } from '../util/time.js';
import { sendUnraidNotification } from './schedule-notifications.js';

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

/** A schedule is removed on its own after its container has been gone this long... */
export const REMOVE_AFTER_SECONDS = 86400;
/**
 * ...and only after it was seen gone on at least this many sweeps, about an
 * hour of observed absence at MIN_SWEEP_INTERVAL_SECONDS. The window is
 * wall-clock time, so without this two passing sightings a day apart (a
 * recreate caught twice, with Docker down in between) would be enough.
 */
export const MIN_SWEEPS = 12;
/** The temporary name a recreate gives the original: `<name>-recreating-<unix seconds>`. */
const RECREATING_PATTERN = /^(.+)-recreating-\d+$/;
/** The sweep runs at most this often, from the once-a-minute runner. */
export const MIN_SWEEP_INTERVAL_SECONDS = 300;
/** The job name in the runner's heartbeat file, so PHP stands down for it. */
export const ORPHAN_SWEEP_JOB = 'schedule-orphans';

export interface SweepRow {
    id: number;
    target_type: string;
    target_id: string;
    missing_since: number | null;
    missing_sweeps: number;
}

export interface SweepPlan {
    updates: { id: number; missing_since: number | null; missing_sweeps: number }[];
    delete: number[];
}

/**
 * What one sweep does, from rows and a Docker list. Pure. PHP's twin is
 * `ScheduleOrphans::planSweep`, and both read `orphan-sweep.fixture.json`.
 * A null `names` (failed list) changes nothing, so a failed list never
 * starts, advances or completes the window. Stack rows are ignored.
 */
export function planOrphanSweep(now: number, rows: SweepRow[], names: Set<string> | null): SweepPlan {
    const plan: SweepPlan = { updates: [], delete: [] };
    if (names === null) return plan;
    for (const row of rows) {
        if (row.target_type !== 'container') continue;
        const id = Number(row.id);
        let since = row.missing_since === null ? null : Number(row.missing_since);
        let sweeps = Number(row.missing_sweeps);
        if (names.has(row.target_id)) {
            if (since !== null || sweeps !== 0) plan.updates.push({ id, missing_since: null, missing_sweeps: 0 });
            continue;
        }
        since = since ?? now;
        sweeps += 1;
        if (now - since >= REMOVE_AFTER_SECONDS && sweeps >= MIN_SWEEPS) {
            plan.delete.push(id);
        } else {
            plan.updates.push({ id, missing_since: since, missing_sweeps: sweeps });
        }
    }
    return plan;
}

export interface OrphanDockerClient {
    listContainers(options: { all: boolean }): Promise<{ Names?: string[] }[]>;
}

export interface OrphanSchedule {
    id: number;
    name: string;
    target_id: string;
    action: string;
    enabled: boolean;
    /** When the sweep will remove it, or null while it is not tracked. */
    remove_at: number | null;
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
    missing_since: number | null;
}

/** The names Docker lists, or null when the list failed. */
export async function liveContainerNames(docker: OrphanDockerClient): Promise<Set<string> | null> {
    try {
        const list = await docker.listContainers({ all: true });
        if (!Array.isArray(list)) return null;
        const names = new Set<string>();
        for (const container of list) {
            for (const raw of container.Names ?? []) {
                const name = stripLeadingSlash(raw);
                names.add(name);
                // A recreate whose rollback could not rename the original back
                // leaves it as `<name>-recreating-<ts>` until the user renames
                // it by hand. The container still exists, so its schedules are
                // not orphans. Same rule as `ScheduleOrphans::namesFrom`.
                const recreating = RECREATING_PATTERN.exec(name);
                if (recreating) names.add(recreating[1]!);
            }
        }
        return names;
    } catch {
        return null;
    }
}

/** A null `names` (failed list) yields none. */
export function findOrphans<T extends { target_id: string }>(rows: T[], names: Set<string> | null): T[] {
    if (names === null) return [];
    return rows.filter((row) => !names.has(row.target_id));
}

/**
 * Delete each row that is still an orphan in `names`, which the caller read
 * right before. The DELETE matches the target too, so a schedule edited to
 * another container since its row was read is kept. Returns the rows deleted.
 * Not `ScheduleService.bulkDelete`, which deletes by id alone. Twin of
 * `ScheduleOrphans::deleteStillOrphaned`.
 */
function deleteStillOrphaned<T extends { id: number; target_id: string }>(
    db: DatabaseSync,
    rows: T[],
    names: Set<string> | null
): T[] {
    const del = db.prepare("DELETE FROM schedules WHERE id = ? AND target_type = 'container' AND target_id = ?");
    return findOrphans(rows, names).filter((row) => Number(del.run(Number(row.id), row.target_id).changes) > 0);
}

@Injectable()
export class ScheduleOrphanService {
    private readonly logger = new Logger(ScheduleOrphanService.name);
    private lastSweepAt = 0;
    private sweeping = false;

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
                        "SELECT id, name, target_id, action, enabled, missing_since FROM schedules WHERE target_type = 'container' ORDER BY name ASC"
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
            remove_at: row.missing_since === null ? null : Number(row.missing_since) + REMOVE_AFTER_SECONDS,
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

        const rows = this.containerSchedules().filter((row) => wanted.includes(Number(row.id)));
        const deleted = this.db.write((db) => deleteStillOrphaned(db, rows, names)).length;

        if (deleted > 0) {
            this.events.publish('schedules', 'deleted');
            this.logger.log(`Removed ${deleted} orphaned schedule(s)`);
        }
        return { deleted, skipped: wanted.length - deleted };
    }

    /**
     * The automatic removal, run from the scheduler's tick. At most once per
     * MIN_SWEEP_INTERVAL_SECONDS. Records absences, then deletes what has been
     * gone long enough, after reading the live list again. Returns the rows
     * deleted. Mirrors `ScheduleOrphans::sweep` and `run`.
     */
    async sweep(
        now = nowSeconds(),
        notify: typeof sendUnraidNotification = sendUnraidNotification
    ): Promise<{ id: number; name: string; target_id: string }[]> {
        if (this.sweeping || now - this.lastSweepAt < MIN_SWEEP_INTERVAL_SECONDS) return [];
        this.sweeping = true;
        try {
            this.lastSweepAt = now;
            const names = await liveContainerNames(this.docker);
            if (names === null) return [];

            const rows = this.db.read(
                (db) =>
                    db
                        .prepare(
                            "SELECT id, name, target_type, target_id, missing_since, missing_sweeps FROM schedules WHERE target_type = 'container'"
                        )
                        .all() as unknown as (SweepRow & { name: string })[]
            );
            const plan = planOrphanSweep(now, rows, names);
            if (plan.updates.length > 0) {
                this.db.write((db) => {
                    const upd = db.prepare('UPDATE schedules SET missing_since = ?, missing_sweeps = ? WHERE id = ?');
                    for (const u of plan.updates) upd.run(u.missing_since, u.missing_sweeps, u.id);
                });
            }
            if (plan.delete.length === 0) return [];

            const doomed = rows.filter((r) => plan.delete.includes(Number(r.id)));
            const fresh = await liveContainerNames(this.docker);
            const removed = this.db.write((db) => deleteStillOrphaned(db, doomed, fresh));
            if (removed.length === 0) return [];

            this.events.publish('schedules', 'deleted');
            const deleted = removed.map((r) => ({ id: Number(r.id), name: r.name, target_id: r.target_id }));
            for (const r of deleted) {
                notify(
                    {
                        subject: 'Schedule removed',
                        description: `Schedule '${r.name}' was removed because container '${r.target_id}' no longer exists.`,
                    },
                    'normal'
                );
            }
            return deleted;
        } finally {
            this.sweeping = false;
        }
    }
}
