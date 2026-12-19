import type { DatabaseSync } from 'node:sqlite';

import { nowSeconds } from '../util/time.js';
import { DISABLED_CONTAINER_MISSING } from './schedule.service.js';

/**
 * What the Remove button does to a container's schedules (#62): delete them
 * when the user asked, otherwise switch the enabled ones off with
 * `disabled_reason = 'container_missing'`, so they can turn back on if the
 * container is added again and `schedules_reenable_on_return` is on. Removal is confirmed, so there is no wait.
 * Mirrors `ScheduleManager::handleRemovedContainer`.
 *
 * `target_id` holds the container name for `target_type = 'container'`. A
 * stack schedule that shares the name is not touched, a schedule the user
 * switched off stays as it is, and backup archives on disk are left alone.
 * Deleting takes the history with it (cascade). Returns the rows changed.
 */
export function handleRemovedContainerSchedules(
    db: DatabaseSync,
    containerName: string,
    deleteSchedules: boolean
): number {
    const result = deleteSchedules
        ? db.prepare("DELETE FROM schedules WHERE target_type = 'container' AND target_id = ?").run(containerName)
        : db
              .prepare(
                  `UPDATE schedules SET enabled = 0, disabled_reason = ?, updated_at = ?
                   WHERE target_type = 'container' AND target_id = ? AND enabled = 1`
              )
              .run(DISABLED_CONTAINER_MISSING, nowSeconds(), containerName);
    return Number(result.changes);
}
