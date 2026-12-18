import { execFile } from 'node:child_process';

/**
 * The Unraid notifications the runner sends, ported from `config.php`.
 *
 * The text is ported exactly, including punctuation, because it is what a user
 * sees in Unraid's notification panel and the PHP tests assert on it.
 */

/**
 * A schedule is switched off after this many failed runs in a row. A
 * 'skipped' run neither counts nor resets the streak. PHP's twin is
 * `ScheduleManager::MAX_CONSECUTIVE_FAILURES`. Lives here so the switch-off
 * notice can name it.
 */
export const MAX_CONSECUTIVE_FAILURES = 3;

/** A tick notice that lists several schedules cuts each error to this many characters. */
export const TICK_ERROR_LENGTH = 100;

export interface ScheduleAbout {
    name?: string | null;
    target_type?: string | null;
    target_id?: string | null;
    action?: string | null;
}

export interface NotificationText {
    subject: string;
    description: string;
    /**
     * The notify script's event. Unraid names a notice file from the second
     * and the event, so notices of different kinds use different events.
     * Defaults to 'Docker Folders'.
     */
    event?: string;
}

export const EVENT_FAILED = 'Docker Folders schedule failed';
export const EVENT_DISABLED = 'Docker Folders schedule disabled';
export const EVENT_SKIPPED = 'Docker Folders schedule skipped';

/** A lateness in whole minutes and hours, such as "6h 40m". */
export function formatRunLateness(seconds: number): string {
    const total = Math.max(0, Math.trunc(seconds));
    const minutesTotal = Math.trunc(total / 60);
    const hours = Math.trunc(minutesTotal / 60);
    const minutes = minutesTotal % 60;

    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m`;
    return `${total}s`;
}

export function buildScheduleFailureNotification(
    schedule: ScheduleAbout,
    message: string
): NotificationText {
    const name = (schedule.name ?? '').trim();
    const reason = message.trim() === '' ? 'Unknown error' : message.trim();
    const action = schedule.action ?? '';

    let description: string;
    if (action === 'backup') {
        description = `Backup failed: ${reason}`;
    } else {
        const kind = schedule.target_type === 'stack' ? 'stack' : 'container';
        description = `Could not ${action} ${kind} ${schedule.target_id ?? ''}: ${reason}`;
    }

    return {
        subject: `Schedule failed: ${name !== '' ? name : 'unnamed schedule'}`,
        description,
    };
}

/** What `notifyScheduleResult` needs off a run result — `RunResult`'s shape, structurally. */
export interface ScheduleRunOutcome extends ScheduleAbout {
    success: boolean;
    status: string;
    message: string;
    late_by?: number;
    /** A skip nobody needs told about, such as a run that found its container gone. */
    silent?: boolean;
    /** The run switched the schedule off and already sent a notice with the error. */
    switched_off?: boolean;
}

/**
 * Tell the user about a run nobody watched: a skip or a failure. Shared by
 * the automatic tick loop and a detached `update` run's completion, so both
 * paths report the same way — `notifyScheduleResult()` in `config.php`.
 */
export function notifyScheduleResult(result: ScheduleRunOutcome): void {
    const kind = scheduleResultKind(result);
    if (kind === 'skipped') {
        sendUnraidNotification(buildScheduleSkipNotification(result, result.late_by ?? 0), 'normal');
    } else if (kind === 'failed') {
        sendUnraidNotification(buildScheduleFailureNotification(result, result.message), 'warning');
    }
    // 'switched_off' sent its own notice from the run, so a second one in
    // the same second would overwrite it.
}

export type ScheduleResultKind = 'skipped' | 'failed' | 'switched_off';

/** What a run result needs told to the user, or null for nothing. `scheduleResultKind()` in `config.php`. */
export function scheduleResultKind(result: ScheduleRunOutcome): ScheduleResultKind | null {
    // A manual "Run now" that found the schedule already running reports its
    // own result in the UI, and so does the 'started' placeholder a detached
    // update run leaves behind while it is still going — never notify on it.
    if (result.status === 'busy' || result.status === 'started') return null;
    // A skip the runner marked quiet: nobody needs a notice for every slot.
    if (result.silent) return null;
    // A skip succeeded at doing nothing, so it has to be tested before the
    // success check below or it would never be reported at all.
    if (result.status === 'skipped') return 'skipped';
    if (result.switched_off) return 'switched_off';
    return result.success ? null : 'failed';
}

export function buildSwitchOffNotification(name: string, message: string): NotificationText {
    return {
        subject: 'Schedule disabled',
        event: EVENT_DISABLED,
        description: `Schedule '${name}' was disabled after ${MAX_CONSECUTIVE_FAILURES} failed runs in a row. Last error: ${message}`,
    };
}

export interface TickNotice extends NotificationText {
    importance: 'normal' | 'warning';
}

/**
 * The notices for one runner tick, one per kind. Unraid names a notice file
 * from the second and the event, so notices sent in the same second
 * overwrite each other and only one survives. A kind with one schedule keeps
 * its own text. `ScheduleManager::tickNotices()` is the PHP twin.
 */
export function buildTickNotices(results: ScheduleRunOutcome[]): TickNotice[] {
    const groups: Record<ScheduleResultKind, ScheduleRunOutcome[]> = { failed: [], switched_off: [], skipped: [] };
    for (const r of results) {
        const kind = scheduleResultKind(r);
        if (kind !== null) groups[kind].push(r);
    }
    const label = (r: ScheduleAbout) => ((r.name ?? '').trim() !== '' ? (r.name ?? '').trim() : 'unnamed schedule');
    const short = (text: string) => {
        const t = text.trim();
        if (t === '') return 'Unknown error';
        // Code points, as PHP's mb_substr() counts them.
        const chars = Array.from(t);
        return chars.length > TICK_ERROR_LENGTH ? `${chars.slice(0, TICK_ERROR_LENGTH).join('')}...` : t;
    };
    const notices: TickNotice[] = [];

    const { failed, switched_off: off, skipped } = groups;
    if (failed.length === 1) {
        notices.push({ ...buildScheduleFailureNotification(failed[0], failed[0].message), importance: 'warning', event: EVENT_FAILED });
    } else if (failed.length > 1) {
        notices.push({
            subject: `${failed.length} schedules failed`,
            description: failed.map((r) => `${label(r)}: ${short(r.message)}`).join('; '),
            importance: 'warning',
            event: EVENT_FAILED,
        });
    }
    if (off.length === 1) {
        notices.push({ ...buildSwitchOffNotification(off[0].name ?? '', off[0].message), importance: 'warning', event: EVENT_DISABLED });
    } else if (off.length > 1) {
        notices.push({
            subject: 'Schedules disabled',
            description:
                `${off.length} schedules were disabled after ${MAX_CONSECUTIVE_FAILURES} failed runs in a row: ` +
                off.map((r) => `${label(r)} (last error: ${short(r.message)})`).join('; '),
            importance: 'warning',
            event: EVENT_DISABLED,
        });
    }
    if (skipped.length === 1) {
        notices.push({ ...buildScheduleSkipNotification(skipped[0], skipped[0].late_by ?? 0), importance: 'normal', event: EVENT_SKIPPED });
    } else if (skipped.length > 1) {
        notices.push({
            subject: `${skipped.length} schedules skipped`,
            description:
                'The schedule runner was not active when these came due: ' +
                skipped.map((r) => `${label(r)} (${formatRunLateness(r.late_by ?? 0)} past its time)`).join(', '),
            importance: 'normal',
            event: EVENT_SKIPPED,
        });
    }
    return notices;
}

/**
 * Send one tick's notices. A manual "Run now" shows its result in the UI,
 * and a detached `update` run sends its own notice, so neither comes here.
 */
export function notifyTick(results: ScheduleRunOutcome[], send: typeof sendUnraidNotification = sendUnraidNotification): void {
    for (const { importance, ...text } of buildTickNotices(results)) send(text, importance);
}

export function buildScheduleSkipNotification(
    schedule: ScheduleAbout,
    lateBySeconds: number
): NotificationText {
    const name = (schedule.name ?? '').trim();
    const kind = schedule.target_type === 'stack' ? 'stack' : 'container';

    return {
        subject: `Schedule skipped: ${name !== '' ? name : 'unnamed schedule'}`,
        description:
            `Did not ${schedule.action ?? ''} ${kind} ${schedule.target_id ?? ''}: ` +
            `the run was ${formatRunLateness(lateBySeconds)} past its scheduled time.` +
            ' The schedule runner was not active when it came due.',
    };
}

const NOTIFY_SCRIPT = '/usr/local/emhttp/webGui/scripts/notify';

/**
 * Post through Unraid's own notify script.
 *
 * An argument array rather than the PHP's escapeshellarg-built string: the
 * subject and description carry a schedule name and an error message, both of
 * which a user or a failing command controls, and with no shell in between
 * there is nothing for them to break out of. Fire and forget, like the PHP; a
 * notification that fails must not fail the run it reports on.
 */
export function sendUnraidNotification(
    text: NotificationText,
    importance: 'normal' | 'warning' | 'alert' = 'normal'
): void {
    execFile(
        NOTIFY_SCRIPT,
        ['-e', text.event ?? 'Docker Folders', '-s', text.subject, '-d', text.description, '-i', importance, '-l', '/Docker/Folders'],
        () => {}
    );
}
