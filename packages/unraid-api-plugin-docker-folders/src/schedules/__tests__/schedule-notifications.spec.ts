import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    buildScheduleFailureNotification,
    buildScheduleSkipNotification,
    buildTickNotices,
    notifyTick,
    TICK_ERROR_LENGTH,
    formatRunLateness,
    notifyScheduleResult,
    sendUnraidNotification,
} from '../schedule-notifications.js';

/**
 * Every case here is ported from `tests/php/ScheduleManagerTest.php`'s
 * notification and lateness tests, which assert on `config.php`'s
 * `formatRunLateness`, `buildScheduleFailureNotification`, and
 * `buildScheduleSkipNotification`. The text is asserted verbatim, punctuation
 * included, because it is what a user reads in Unraid's notification panel.
 */

vi.mock('node:child_process', () => ({
    execFile: vi.fn((_cmd: string, _args: string[], callback: () => void) => {
        callback();
    }),
}));

describe('formatRunLateness', () => {
    it('reads in hours and minutes', () => {
        expect(formatRunLateness(6 * 3600 + 40 * 60)).toBe('6h 40m');
        expect(formatRunLateness(20 * 60)).toBe('20m');
        expect(formatRunLateness(45)).toBe('45s');
        expect(formatRunLateness(-10)).toBe('0s');
    });

    it('drops the minutes when there are none', () => {
        expect(formatRunLateness(3600)).toBe('1h 0m');
    });

    it('drops the seconds entirely once a whole minute has passed', () => {
        expect(formatRunLateness(60)).toBe('1m');
    });

    it('truncates rather than rounds', () => {
        expect(formatRunLateness(119.9)).toBe('1m');
        expect(formatRunLateness(3599.9)).toBe('59m');
    });
});

describe('buildScheduleFailureNotification', () => {
    it('names the schedule and container', () => {
        const n = buildScheduleFailureNotification(
            { name: 'Nightly restart', target_type: 'container', target_id: 'plex', action: 'restart' },
            "Container 'plex' not found"
        );

        expect(n.subject).toBe('Schedule failed: Nightly restart');
        expect(n.description).toBe("Could not restart container plex: Container 'plex' not found");
    });

    it('names a stack', () => {
        const n = buildScheduleFailureNotification(
            { name: 'Stop media', target_type: 'stack', target_id: 'media', action: 'stop' },
            'compose down failed'
        );

        expect(n.description).toBe('Could not stop stack media: compose down failed');
    });

    it('describes a backup differently, with no target named', () => {
        const n = buildScheduleFailureNotification(
            { name: 'Weekly backup', target_type: 'container', target_id: 'plex', action: 'backup' },
            'Invalid backup configuration'
        );

        expect(n.description).toBe('Backup failed: Invalid backup configuration');
    });

    it('falls back to "unnamed schedule" and "Unknown error" when both are blank', () => {
        const n = buildScheduleFailureNotification(
            { name: '', target_type: 'container', target_id: 'plex', action: 'start' },
            ''
        );

        expect(n.subject).toBe('Schedule failed: unnamed schedule');
        expect(n.description).toBe('Could not start container plex: Unknown error');
    });

    it('trims whitespace-only name and message the same way as blank ones', () => {
        const n = buildScheduleFailureNotification(
            { name: '   ', target_type: 'container', target_id: 'plex', action: 'start' },
            '   '
        );

        expect(n.subject).toBe('Schedule failed: unnamed schedule');
        expect(n.description).toBe('Could not start container plex: Unknown error');
    });
});

describe('buildScheduleSkipNotification', () => {
    it('names the schedule and the delay', () => {
        const n = buildScheduleSkipNotification(
            { name: 'Nightly restart', target_type: 'container', target_id: 'plex', action: 'restart' },
            6 * 3600 + 40 * 60
        );

        expect(n.subject).toBe('Schedule skipped: Nightly restart');
        expect(n.description).toContain('Did not restart container plex');
        expect(n.description).toContain('6h 40m past its scheduled time');
        expect(n.description).toContain('The schedule runner was not active when it came due.');
    });

    it('falls back to "unnamed schedule" when the name is blank', () => {
        const n = buildScheduleSkipNotification(
            { name: '', target_type: 'stack', target_id: 'media', action: 'stop' },
            90
        );

        expect(n.subject).toBe('Schedule skipped: unnamed schedule');
        expect(n.description).toBe(
            'Did not stop stack media: the run was 1m past its scheduled time.' +
                ' The schedule runner was not active when it came due.'
        );
    });
});

describe('notifyScheduleResult', () => {
    const about = { name: 'Nightly restart', target_type: 'container', target_id: 'plex', action: 'restart' };

    beforeEach(async () => {
        const { execFile } = await import('node:child_process');
        vi.mocked(execFile).mockClear();
    });

    it('sends nothing for a busy result', async () => {
        const { execFile } = await import('node:child_process');

        notifyScheduleResult({ ...about, success: false, status: 'busy', message: 'This schedule is already running' });

        expect(execFile).not.toHaveBeenCalled();
    });

    it('sends nothing for a "started" result, so a detached update run\'s placeholder never notifies', async () => {
        const { execFile } = await import('node:child_process');

        notifyScheduleResult({ ...about, success: true, status: 'started', message: 'Started in the background' });

        expect(execFile).not.toHaveBeenCalled();
    });

    it('sends nothing for a successful run', async () => {
        const { execFile } = await import('node:child_process');

        notifyScheduleResult({ ...about, success: true, status: 'success', message: 'ok' });

        expect(execFile).not.toHaveBeenCalled();
    });

    it('sends a normal-importance notification for a skipped run', async () => {
        const { execFile } = await import('node:child_process');

        notifyScheduleResult({
            ...about,
            success: true,
            status: 'skipped',
            message: 'Skipped: 10m past scheduled time',
            late_by: 600,
        });

        expect(execFile).toHaveBeenCalledWith(
            expect.any(String),
            expect.arrayContaining(['-s', 'Schedule skipped: Nightly restart', '-i', 'normal']),
            expect.any(Function)
        );
    });

    it('sends a warning-importance notification for a failed run', async () => {
        const { execFile } = await import('node:child_process');

        notifyScheduleResult({ ...about, success: false, status: 'error', message: 'container missing' });

        expect(execFile).toHaveBeenCalledWith(
            expect.any(String),
            expect.arrayContaining(['-s', 'Schedule failed: Nightly restart', '-i', 'warning']),
            expect.any(Function)
        );
    });
});

describe('sendUnraidNotification', () => {
    it('posts through the notify script with the expected arguments', async () => {
        const { execFile } = await import('node:child_process');

        sendUnraidNotification({ subject: 'Schedule failed: x', description: 'boom' }, 'warning');

        expect(execFile).toHaveBeenCalledWith(
            '/usr/local/emhttp/webGui/scripts/notify',
            [
                '-e',
                'Docker Folders',
                '-s',
                'Schedule failed: x',
                '-d',
                'boom',
                '-i',
                'warning',
                '-l',
                '/Docker/Folders',
            ],
            expect.any(Function)
        );
    });

    it('defaults to normal importance', async () => {
        const { execFile } = await import('node:child_process');
        vi.mocked(execFile).mockClear();

        sendUnraidNotification({ subject: 'Schedule skipped: x', description: 'late' });

        expect(execFile).toHaveBeenCalledWith(
            expect.any(String),
            expect.arrayContaining(['-i', 'normal']),
            expect.any(Function)
        );
    });
});

describe('buildTickNotices', () => {
    const about = { target_type: 'container', target_id: 'c', action: 'restart' };
    const fail = (name: string, message = 'boom') => ({ ...about, name, success: false, status: 'error', message });

    it('sends one notice naming both schedules when two fail in one tick', () => {
        const notices = buildTickNotices([fail('alpha'), fail('beta', 'no such container')]);
        expect(notices).toEqual([
            {
                subject: '2 schedules failed',
                description: 'alpha: boom; beta: no such container',
                importance: 'warning',
                event: 'Docker Folders schedule failed',
            },
        ]);
    });

    it('keeps the single-schedule text for one failure, one switch-off and one skip', () => {
        const notices = buildTickNotices([
            fail('alpha'),
            { ...fail('beta', 'bad'), switched_off: true },
            { ...about, name: 'gamma', success: true, status: 'skipped', message: '', late_by: 600 },
        ]);
        expect(notices.map((n) => n.subject)).toEqual([
            'Schedule failed: alpha',
            'Schedule disabled',
            'Schedule skipped: gamma',
        ]);
        expect(notices[1]!.description).toBe("Schedule 'beta' was disabled after 3 failed runs in a row. Last error: bad");
        expect(notices.map((n) => n.importance)).toEqual(['warning', 'warning', 'normal']);
    });

    it('lists several switched-off schedules once and does not also report them as failures', () => {
        const notices = buildTickNotices([
            { ...fail('alpha'), switched_off: true },
            { ...fail('beta'), switched_off: true },
        ]);
        expect(notices).toHaveLength(1);
        expect(notices[0]!.subject).toBe('Schedules disabled');
        expect(notices[0]!.description).toContain('2 schedules were disabled after 3 failed runs in a row');
        expect(notices[0]!.description).toContain('alpha (last error: boom); beta (last error: boom)');
    });

    it('gives each kind its own event, so same-second notices keep separate files', () => {
        const notices = buildTickNotices([
            fail('alpha'),
            { ...fail('beta'), switched_off: true },
            { ...about, name: 'gamma', success: true, status: 'skipped', message: '', late_by: 600 },
        ]);
        expect(notices.map((n) => n.event)).toEqual([
            'Docker Folders schedule failed',
            'Docker Folders schedule disabled',
            'Docker Folders schedule skipped',
        ]);
        expect(new Set(notices.map((n) => n.event)).size).toBe(3);
    });

    it('sends one notice for several skips', () => {
        const skip = (name: string, late_by: number) => ({ ...about, name, success: true, status: 'skipped', message: '', late_by });
        const [notice] = buildTickNotices([skip('one', 400), skip('two', 4000)]);
        expect(notice!.subject).toBe('2 schedules skipped');
        expect(notice!.description).toContain('one (6m past its time), two (1h 6m past its time)');
    });

    it('adds nothing for silent, busy, started and successful results', () => {
        expect(
            buildTickNotices([
                { ...about, success: true, status: 'skipped', message: '', silent: true },
                { ...about, success: false, status: 'busy', message: '' },
                { ...about, success: true, status: 'started', message: '' },
                { ...about, success: true, status: 'success', message: '' },
            ])
        ).toEqual([]);
    });

    it('cuts a long error in a list but not in a single notice', () => {
        const long = 'e'.repeat(300);
        const [list] = buildTickNotices([fail('a', long), fail('b')]);
        expect(list!.description).toContain('e'.repeat(TICK_ERROR_LENGTH) + '...;');
        expect(list!.description).not.toContain('e'.repeat(TICK_ERROR_LENGTH + 1));
        const [single] = buildTickNotices([fail('a', long)]);
        expect(single!.description).toContain(long);
    });
});

describe('notifyTick', () => {
    it('sends one notification per kind through the sender', () => {
        const send = vi.fn();
        const about = { target_type: 'container', target_id: 'c', action: 'restart', success: false, status: 'error', message: 'boom' };
        notifyTick([{ ...about, name: 'a' }, { ...about, name: 'b' }], send);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ subject: '2 schedules failed' }), 'warning');
    });
});

describe('the event reaches the notify script', () => {
    it('passes -e from the notice, and defaults to Docker Folders', async () => {
        const { execFile } = await import('node:child_process');
        vi.mocked(execFile).mockClear();
        sendUnraidNotification({ subject: 's', description: 'd', event: 'Docker Folders schedule failed' }, 'warning');
        sendUnraidNotification({ subject: 's', description: 'd' }, 'normal');
        expect(vi.mocked(execFile).mock.calls[0]![1]).toEqual(expect.arrayContaining(['-e', 'Docker Folders schedule failed']));
        expect(vi.mocked(execFile).mock.calls[1]![1]).toEqual(expect.arrayContaining(['-e', 'Docker Folders']));
    });
});
