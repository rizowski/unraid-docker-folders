import type { DatabaseSync } from 'node:sqlite';

/**
 * Delete every schedule that targets a container by name. Mirrors
 * `ScheduleManager::deleteForContainer`.
 *
 * `target_id` holds the container name for `target_type = 'container'`. A
 * stack schedule that happens to share the name is not touched, and neither
 * are backup archives on disk. History goes with the schedule (cascade).
 * Returns the number of schedules deleted.
 */
export function deleteContainerSchedules(db: DatabaseSync, containerName: string): number {
    const result = db
        .prepare("DELETE FROM schedules WHERE target_type = 'container' AND target_id = ?")
        .run(containerName);
    return Number(result.changes);
}
