import { describe, it, expect, beforeEach } from 'vitest';
import {
  QUICK_ACTION_CHOSEN_KEY,
  QUICK_ACTION_USAGE_KEY,
  recordQuickAction,
  resetQuickActions,
  resolveQuickActions,
  quickCommand,
  setChosenQuickActions,
  startStopFor,
  toQuickButtons,
  topMenuItems,
  useQuickActions,
  withoutTop,
  WIDGET_QUICK_ACTIONS,
  coreQuickAvailability,
  coreQuickMenuItems,
  quickNeedsConfirm,
  visibleQuickIds,
  type QuickActionId,
} from '../quickActions';

const ALL: QuickActionId[] = ['edit', 'start-stop', 'logs', 'restart', 'console', 'force-update', 'check-updates', 'schedules'];
const FIRST_USE: QuickActionId[] = ['edit', 'start-stop', 'logs', 'restart'];

/** Wipe storage and tell the module, the way another frame's write would. */
function resetAll() {
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
}

describe('quickActions', () => {
  beforeEach(resetAll);

  it('first use shows Edit, Start/Stop, Logs and Restart', () => {
    expect(resolveQuickActions(ALL)).toEqual(FIRST_USE);
  });

  it('shows exactly four, never more', () => {
    expect(resolveQuickActions(ALL)).toHaveLength(4);
  });

  it('ranks Start/Stop and Restart by use like any other action', () => {
    recordQuickAction('restart');
    recordQuickAction('restart');
    recordQuickAction('start-stop');
    recordQuickAction('schedules');
    expect(resolveQuickActions(ALL)).toEqual(['restart', 'start-stop', 'schedules', 'edit']);
  });

  it('fills from the next default when fewer than four are valid', () => {
    // A stopped container has no Restart or Console.
    expect(resolveQuickActions(['edit', 'start-stop', 'logs', 'schedules'])).toEqual(['edit', 'start-stop', 'logs', 'schedules']);
  });

  it('on the widget set, first use fills from the supported defaults in order', () => {
    expect(resolveQuickActions(WIDGET_QUICK_ACTIONS)).toEqual(FIRST_USE);
    // Edit and Restart are not valid here: Console fills the gap.
    expect(resolveQuickActions(['start-stop', 'logs', 'console'])).toEqual(['start-stop', 'logs', 'console']);
  });

  it('counts runs and ranks the most used first', () => {
    recordQuickAction('schedules');
    recordQuickAction('schedules');
    recordQuickAction('console');
    expect(resolveQuickActions(ALL)).toEqual(['schedules', 'console', 'edit', 'start-stop']);
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY)!)).toEqual({ schedules: 2, console: 1 });
  });

  it('breaks ties by the fixed order', () => {
    recordQuickAction('console');
    recordQuickAction('logs');
    expect(resolveQuickActions(ALL)).toEqual(['logs', 'console', 'edit', 'start-stop']);
  });

  it('skips actions that are not valid for the container', () => {
    recordQuickAction('console');
    recordQuickAction('console');
    expect(resolveQuickActions(['edit', 'logs', 'schedules'])).toEqual(['edit', 'logs', 'schedules']);
  });

  it('ignores ids that are not quick actions', () => {
    recordQuickAction('remove');
    expect(localStorage.getItem(QUICK_ACTION_USAGE_KEY)).toBeNull();
  });

  it('survives malformed storage', () => {
    localStorage.setItem(QUICK_ACTION_USAGE_KEY, '{"edit":"x","nope":4,"logs":-1');
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '"text"');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(resolveQuickActions(ALL)).toEqual(FIRST_USE);
    expect(useQuickActions().chosen.value).toBeNull();
  });

  it('stored ids that are all unknown fall back to automatic; an empty array stays empty', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '["nope","gone"]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(useQuickActions().chosen.value).toBeNull();
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '[]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(useQuickActions().chosen.value).toEqual([]);
  });

  it('a chosen set never moves with usage', () => {
    setChosenQuickActions(['schedules', 'console']);
    for (let i = 0; i < 5; i++) recordQuickAction('edit');
    expect(resolveQuickActions(ALL)).toEqual(['schedules', 'console']);
  });

  it('a chosen set drops actions invalid for the container', () => {
    setChosenQuickActions(['console', 'schedules']);
    expect(resolveQuickActions(['edit', 'schedules'])).toEqual(['schedules']);
  });

  it('caps a chosen set at four and removes duplicates', () => {
    setChosenQuickActions(['logs', 'logs', 'edit', 'console', 'schedules', 'restart']);
    expect(useQuickActions().chosen.value).toEqual(['logs', 'edit', 'console', 'schedules']);
  });

  it('a chosen set of fewer than four is not filled from the counts', () => {
    recordQuickAction('schedules');
    setChosenQuickActions(['console']);
    expect(resolveQuickActions(ALL)).toEqual(['console']);
  });

  it('keeps a stored chosen set of the old two-id shape', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '["logs","edit"]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(useQuickActions().chosen.value).toEqual(['logs', 'edit']);
    expect(resolveQuickActions(ALL)).toEqual(['logs', 'edit']);
  });

  it('trims a stored chosen set longer than four', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '["logs","edit","console","restart","schedules"]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(useQuickActions().chosen.value).toEqual(['logs', 'edit', 'console', 'restart']);
  });

  it('allows an empty chosen set, which shows nothing', () => {
    recordQuickAction('edit');
    setChosenQuickActions([]);
    expect(useQuickActions().chosen.value).toEqual([]);
    expect(resolveQuickActions(ALL)).toEqual([]);
    expect(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)).toBe('[]');
  });

  it('reset returns to automatic and keeps the counts', () => {
    recordQuickAction('console');
    recordQuickAction('console');
    setChosenQuickActions(['schedules']);
    resetQuickActions();
    expect(useQuickActions().chosen.value).toBeNull();
    expect(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)).toBeNull();
    expect(resolveQuickActions(ALL)).toEqual(['console', 'edit', 'start-stop', 'logs']);
  });
});

describe('Start/Stop', () => {
  it('follows the container state', () => {
    expect(startStopFor('running')).toMatchObject({ label: 'Stop', command: 'stop', tone: 'error' });
    expect(startStopFor('paused')).toMatchObject({ label: 'Resume', command: 'resume', tone: 'success' });
    expect(startStopFor('exited')).toMatchObject({ label: 'Start', command: 'start', tone: 'success' });
  });

  it('is one button whose label and command follow the state', () => {
    expect(toQuickButtons(['start-stop'], { state: 'running' })[0]).toMatchObject({ id: 'start-stop', label: 'Stop' });
    expect(toQuickButtons(['start-stop'], { state: 'exited' })[0]).toMatchObject({ id: 'start-stop', label: 'Start' });
    expect(quickCommand('start-stop', 'paused')).toBe('resume');
    expect(quickCommand('logs', 'running')).toBe('logs');
  });
});

describe('menu split', () => {
  const entry = (id: string) => ({ label: id, track: id });
  const byId = Object.fromEntries(ALL.map((id) => [id, entry(id)]));

  it('lists the top ids first, then a divider', () => {
    expect(topMenuItems(FIRST_USE, byId)).toEqual([...FIRST_USE.map(entry), { divider: true }]);
  });

  it('lists nothing for an empty chosen set', () => {
    expect(topMenuItems([], byId)).toEqual([]);
  });

  it('lists no action twice', () => {
    const rest = withoutTop([...Object.values(byId), { label: 'Remove' }], FIRST_USE);
    expect(rest.map((i) => i.label)).toEqual(['console', 'force-update', 'check-updates', 'schedules', 'Remove']);
    const all = [...topMenuItems(FIRST_USE, byId), ...rest].filter((i) => !i.divider).map((i) => i.label);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('core menu items', () => {
  const ctx = { compose: false, edit: { href: '/edit' } };

  it('returns an entry for every widget action, each tagged with its id', () => {
    const items = coreQuickMenuItems({ state: 'running', ...ctx });
    for (const id of WIDGET_QUICK_ACTIONS) expect(items[id].track).toBe(id);
    expect(items.edit.href).toBe('/edit');
  });

  it('shows Restart and Console from the same rule as availability', () => {
    for (const state of ['running', 'exited']) {
      for (const compose of [false, true]) {
        const items = coreQuickMenuItems({ state, compose, edit: {} });
        const ok = coreQuickAvailability({ running: state === 'running', compose, canEdit: true });
        expect(items.restart.show).toBe(ok.restart);
        expect(items.console.show).toBe(ok.console);
        expect(items.logs.show).toBe(ok.logs);
      }
    }
  });

  it('disables the state-changing entries while busy', () => {
    const items = coreQuickMenuItems({ state: 'running', ...ctx, busy: true });
    expect(items['start-stop'].disabled).toBe(true);
    expect(items.restart.disabled).toBe(true);
  });
});

describe('narrow tile and confirms', () => {
  it('shows the top two buttons on a narrow tile and all four otherwise', () => {
    const ids: QuickActionId[] = ['edit', 'start-stop', 'logs', 'restart'];
    expect(visibleQuickIds(ids, true)).toEqual(['edit', 'start-stop']);
    expect(visibleQuickIds(ids, false)).toEqual(ids);
  });

  it('asks before Stop and Restart only', () => {
    expect(quickNeedsConfirm('restart', 'running')).toBe(true);
    expect(quickNeedsConfirm('start-stop', 'running')).toBe(true);
    expect(quickNeedsConfirm('start-stop', 'exited')).toBe(false);
    expect(quickNeedsConfirm('start-stop', 'paused')).toBe(false);
    expect(quickNeedsConfirm('logs', 'running')).toBe(false);
  });
});
