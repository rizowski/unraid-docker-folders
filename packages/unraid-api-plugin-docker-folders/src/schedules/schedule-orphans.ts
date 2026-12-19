import { Inject, Injectable, Logger } from '@nestjs/common';

import type { DatabaseSync } from 'node:sqlite';

import { DOCKER_CLIENT_TOKEN } from '../containers/docker-client.js';
import { DatabaseService } from '../db/database.service.js';
import { EventBusService } from '../events/event-bus.service.js';
import { stripLeadingSlash } from '../updates/docker-refs.js';
import { nowSeconds } from '../util/time.js';
import { computeNextRun } from './cron.js';
import { sendUnraidNotification } from './schedule-notifications.js';
import { DISABLED_CONTAINER_MISSING } from './schedule.service.js';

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

/** A schedule is switched off once its container has been gone this long... */
export const DISABLE_AFTER_SECONDS = 600;
/**
 * ...and only after it was seen gone on at least this many sweeps. The window
 * is wall-clock time, so without this one passing sighting after a long gap
 * (a recreate caught once, with Docker down in between) would be enough.
 * Switching off loses nothing: the schedule keeps its settings and turns back
 * on when the container returns.
 */
export const MIN_SWEEPS = 2;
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
    enabled: number;
    disabled_reason: string | null;
    missing_since: number | null;
    missing_sweeps: number;
}

/** A sweep row with what the write and the notices need. */
export interface SweepNamed extends SweepRow {
    name: string;
    cron_expression: string;
}

export interface SweepPlan {
    updates: { id: number; missing_since: number | null; missing_sweeps: number }[];
    disable: number[];
    enable: number[];
}

/**
 * What one sweep does, from rows and a Docker list. Pure. PHP's twin is
 * `ScheduleOrphans::planSweep`, and both read `orphan-sweep.fixture.json`.
 * A null `names` (failed list) changes nothing. Stack rows are ignored.
 *
 * A listed name resets the window. With `reenable` (the
 * `schedules_reenable_on_return` setting, off by default) it also turns back
 * on a schedule the sweep switched off ('container_missing'); a schedule the
 * user switched off, or one off for repeated failures, is never turned on,
 * and with `reenable` false none is. A name absent for
 * DISABLE_AFTER_SECONDS over MIN_SWEEPS sweeps switches off a schedule that
 * is enabled right now.
 */
export function planOrphanSweep(
    now: number,
    rows: SweepRow[],
    names: Set<string> | null,
    reenable = false
): SweepPlan {
    const plan: SweepPlan = { updates: [], disable: [], enable: [] };
    if (names === null) return plan;
    for (const row of rows) {
        if (row.target_type !== 'container') continue;
        const id = Number(row.id);
        const since = row.missing_since === null ? null : Number(row.missing_since);
        const sweeps = Number(row.missing_sweeps);
        if (names.has(row.target_id)) {
            if (reenable && row.disabled_reason === DISABLED_CONTAINER_MISSING) {
                plan.enable.push(id);
            } else if (since !== null || sweeps !== 0) {
                plan.updates.push({ id, missing_since: null, missing_sweeps: 0 });
            }
            continue;
        }
        const first = since ?? now;
        // The count stops at MIN_SWEEPS, past which it changes nothing, so a
        // container that stays gone stops costing a flash write every sweep.
        const count = Math.min(sweeps + 1, MIN_SWEEPS);
        if (Number(row.enabled) === 1 && now - first >= DISABLE_AFTER_SECONDS && count >= MIN_SWEEPS) {
            plan.disable.push(id);
        }
        if (first !== since || count !== sweeps) plan.updates.push({ id, missing_since: first, missing_sweeps: count });
    }
    return plan;
}

/** Own events, so a disabled and an enabled notice in one second keep separate files. */
export const EVENT_ORPHAN_DISABLED = 'Docker Folders schedule container missing';
export const EVENT_ORPHAN_ENABLED = 'Docker Folders schedule enabled';

/** The last sentence of a disable notice, which follows the setting. */
function disabledTail(reenable: boolean, plural: boolean): string {
    if (reenable) {
        return plural ? 'They turn back on if the container returns.' : 'It turns back on if the container returns.';
    }
    return plural ? 'They stay disabled until you turn them back on.' : 'It stays disabled until you turn it back on.';
}

/**
 * One notice per kind for a whole sweep, as `ScheduleOrphans::sweepNotices`.
 * Unraid names a notice file from the second and the event, so several sent
 * in the same second overwrite each other. One schedule keeps its own text.
 */
export function sweepNotices(
    disabled: { name: string; target_id: string }[],
    enabled: { name: string; target_id: string }[],
    reenable: boolean
): { subject: string; description: string; event: string }[] {
    const list = (rows: { name: string; target_id: string }[]) =>
        rows.map((r) => `${r.name} (${r.target_id})`).join(', ');
    const notices: { subject: string; description: string; event: string }[] = [];
    if (disabled.length === 1) {
        notices.push({
            event: EVENT_ORPHAN_DISABLED,
            subject: 'Schedule disabled',
            description: `Schedule '${disabled[0]!.name}' was disabled because container '${disabled[0]!.target_id}' no longer exists. ${disabledTail(reenable, false)}`,
        });
    } else if (disabled.length > 1) {
        notices.push({
            event: EVENT_ORPHAN_DISABLED,
            subject: 'Schedules disabled',
            description: `${disabled.length} schedules were disabled because their container no longer exists: ${list(disabled)}. ${disabledTail(reenable, true)}`,
        });
    }
    if (enabled.length === 1) {
        notices.push({
            event: EVENT_ORPHAN_ENABLED,
            subject: 'Schedule enabled',
            description: `Schedule '${enabled[0]!.name}' was turned back on because container '${enabled[0]!.target_id}' is back.`,
        });
    } else if (enabled.length > 1) {
        notices.push({
            event: EVENT_ORPHAN_ENABLED,
            subject: 'Schedules enabled',
            description: `${enabled.length} schedules were turned back on because their container is back: ${list(enabled)}.`,
        });
    }
    return notices;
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
    disabled_reason: string | null;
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
    disabled_reason: string | null;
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

    private reenableOnReturn(): boolean {
        const row = this.db.read(
            (db) => db.prepare('SELECT value FROM settings WHERE key = ?').get('schedules_reenable_on_return') as { value: string } | undefined
        );
        return row?.value === '1';
    }

    private containerSchedules(): ContainerScheduleRow[] {
        return this.db.read(
            (db) =>
                db
                    .prepare(
                        "SELECT id, name, target_id, action, enabled, disabled_reason FROM schedules WHERE target_type = 'container' ORDER BY name ASC"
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
            disabled_reason: row.disabled_reason ?? null,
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
     * The automatic pass, run from the scheduler's tick. At most once per
     * MIN_SWEEP_INTERVAL_SECONDS. Records absences, switches off what has
     * been gone long enough (after reading the live list again) and turns
     * back on what returned. Mirrors `ScheduleOrphans::sweep` and `run`.
     */
    async sweep(
        now = nowSeconds(),
        notify: typeof sendUnraidNotification = sendUnraidNotification
    ): Promise<{ disabled: SweepNamed[]; enabled: SweepNamed[] }> {
        const none = { disabled: [], enabled: [] };
        if (this.sweeping || now - this.lastSweepAt < MIN_SWEEP_INTERVAL_SECONDS) return none;
        this.sweeping = true;
        try {
            this.lastSweepAt = now;
            const names = await liveContainerNames(this.docker);
            if (names === null) return none;

            const rows = this.db.read(
                (db) =>
                    db
                        .prepare(
                            "SELECT id, name, target_type, target_id, cron_expression, enabled, disabled_reason, missing_since, missing_sweeps FROM schedules WHERE target_type = 'container'"
                        )
                        .all() as unknown as SweepNamed[]
            );
            const reenable = this.reenableOnReturn();
            const plan = planOrphanSweep(now, rows, names, reenable);
            const pick = (ids: number[]) => rows.filter((r) => ids.includes(Number(r.id)));

            // Switching off re-reads the live list first, outside the write.
            const doomed = plan.disable.length > 0 ? findOrphans(pick(plan.disable), await liveContainerNames(this.docker)) : [];
            const returned = pick(plan.enable);
            if (plan.updates.length + returned.length + doomed.length === 0) return none;

            const result = this.db.write((db) => {
                const upd = db.prepare('UPDATE schedules SET missing_since = ?, missing_sweeps = ? WHERE id = ?');
                for (const u of plan.updates) upd.run(u.missing_since, u.missing_sweeps, u.id);

                // The UPDATE matches the reason and the target, so a schedule
                // the user switched off or moved since the row was read is
                // left alone. Turning back on starts from now: no catch-up run.
                const on = db.prepare(
                    `UPDATE schedules SET enabled = 1, disabled_reason = NULL, missing_since = NULL, missing_sweeps = 0,
                        next_run_at = ?, updated_at = ?
                     WHERE id = ? AND target_type = 'container' AND target_id = ? AND disabled_reason = ?`
                );
                const enabled: SweepNamed[] = [];
                for (const r of returned) {
                    const next = computeNextRun(r.cron_expression, now);
                    if (Number(on.run(next, now, Number(r.id), r.target_id, DISABLED_CONTAINER_MISSING).changes) > 0) {
                        enabled.push(r);
                    }
                }

                // Only a schedule that is enabled right now, on the same target.
                const off = db.prepare(
                    `UPDATE schedules SET enabled = 0, disabled_reason = ?, updated_at = ?
                     WHERE id = ? AND enabled = 1 AND target_type = 'container' AND target_id = ?`
                );
                const disabled: SweepNamed[] = [];
                for (const r of doomed) {
                    if (Number(off.run(DISABLED_CONTAINER_MISSING, now, Number(r.id), r.target_id).changes) > 0) {
                        disabled.push(r);
                    }
                }
                return { disabled, enabled };
            });

            if (result.disabled.length + result.enabled.length === 0) return result;
            this.events.publish('schedules', 'updated');
            const notices = sweepNotices(result.disabled, result.enabled, reenable);
            for (const notice of notices) notify(notice, 'normal');
            return result;
        } finally {
            this.sweeping = false;
        }
    }
}
