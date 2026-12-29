import { describe, it, expect, beforeEach } from 'vitest';
import {
  applyQuickActionSetting,
  assignQuickAction,
  currentQuickActionSetting,
  parseQuickActionSetting,
  savedQuickActionSetting,
  QUICK_ACTION_CHOSEN_KEY,
  QUICK_ACTION_SETTING_KEY,
  QUICK_ACTION_USAGE_KEY,
  recordQuickAction,
  resolveQuickActions,
  quickCommand,
  startStopFor,
  toQuickButtons,
  topMenuItems,
  withoutTop,
  WIDGET_QUICK_ACTIONS,
  coreQuickUnavailable,
  coreQuickMenuItems,
  reconcileSlots,
  QUICK_ACTION_ORDER_KEY,
  QUICK_ACTION_SLOTS,
  NOT_RUNNING_HINT,
  COMPOSE_HINT,
  quickNeedsConfirm,
  visibleQuickIds,
  type QuickActionId,
} from '../quickActions';

const ALL: QuickActionId[] = ['edit', 'start-stop', 'logs', 'restart', 'console', 'force-update', 'check-updates', 'schedules'];
const FIRST_USE: QuickActionId[] = ['edit', 'start-stop', 'logs'];

/** Wipe storage and tell the module, the way another frame's write would. */
function resetAll() {
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
}

/** The fixed set, or null in automatic mode. */
const fixed = () => {
  const { mode, favorites } = currentQuickActionSetting('folders');
  return mode === 'favorites' ? favorites : null;
};

const use = (id: QuickActionId, times = 1) => {
  for (let i = 0; i < times; i++) recordQuickAction(id);
};

describe('quickActions', () => {
  beforeEach(resetAll);

  it('first use shows Edit, Start/Stop and Logs', () => {
    expect(resolveQuickActions('folders')).toEqual(FIRST_USE);
    expect(resolveQuickActions('widget')).toEqual(FIRST_USE);
  });

  it('has three slots', () => {
    expect(QUICK_ACTION_SLOTS).toBe(3);
    expect(resolveQuickActions('folders')).toHaveLength(3);
  });

  it('a promoted action takes the slot of the one it pushes out; the others stay put', () => {
    use('schedules');
    // Logs is the least used and latest in the default order, so Schedules takes its slot.
    expect(resolveQuickActions('folders')).toEqual(['edit', 'start-stop', 'schedules']);
    use('console', 2);
    // Edit and Start/Stop tie at zero; Start/Stop is later in the default order.
    expect(resolveQuickActions('folders')).toEqual(['edit', 'console', 'schedules']);
  });

  it('using an action already in the slots never moves it', () => {
    use('logs', 5);
    expect(resolveQuickActions('folders')).toEqual(FIRST_USE);
    use('start-stop', 3);
    use('edit');
    expect(resolveQuickActions('folders')).toEqual(FIRST_USE);
  });

  it('a tie does not swap: the outsider must be used more often', () => {
    use('edit');
    use('start-stop');
    use('logs');
    use('restart');
    expect(resolveQuickActions('folders')).toEqual(FIRST_USE);
    use('restart');
    expect(resolveQuickActions('folders')).toEqual(['edit', 'start-stop', 'restart']);
  });

  it('stores the slot order per surface', () => {
    use('schedules');
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_ORDER_KEY)!)).toEqual({
      folders: ['edit', 'start-stop', 'schedules'],
      // The widget cannot run Schedules, so its slots stay as they were.
      widget: FIRST_USE,
    });
    expect(resolveQuickActions('widget')).toEqual(FIRST_USE);
  });

  it('follows a slot order written by the other frame', () => {
    localStorage.setItem(QUICK_ACTION_ORDER_KEY, JSON.stringify({ folders: ['logs', 'edit', 'restart'] }));
    window.dispatchEvent(new StorageEvent('storage', { key: QUICK_ACTION_ORDER_KEY }));
    expect(resolveQuickActions('folders')).toEqual(['logs', 'edit', 'restart']);
  });

  it('cleans up a stored order: unknown ids, repeats and a fourth slot', () => {
    localStorage.setItem(QUICK_ACTION_ORDER_KEY, JSON.stringify({ folders: ['nope', 'logs', 'logs', 'restart', 'edit', 'console'], widget: 'x' }));
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(resolveQuickActions('folders')).toEqual(['logs', 'restart', 'edit']);
    expect(resolveQuickActions('widget')).toEqual(FIRST_USE);
    // Schedules is not a widget action, so it is dropped and the default fills in.
    localStorage.setItem(QUICK_ACTION_ORDER_KEY, JSON.stringify({ widget: ['schedules', 'console'] }));
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(resolveQuickActions('widget')).toEqual(['console', 'edit', 'start-stop']);
  });

  it('counts from before slots were stored start from the default order', () => {
    localStorage.setItem(QUICK_ACTION_USAGE_KEY, JSON.stringify({ restart: 4, console: 2, logs: 1 }));
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    // Restart takes the Start/Stop slot, then Console the Edit slot; Logs keeps its own.
    expect(resolveQuickActions('folders')).toEqual(['console', 'restart', 'logs']);
    // The first record keeps that order rather than re-deriving it.
    use('console');
    expect(resolveQuickActions('folders')).toEqual(['console', 'restart', 'logs']);
  });

  it('counts runs', () => {
    use('schedules', 2);
    use('console');
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY)!)).toEqual({ schedules: 2, console: 1 });
  });

  it('gives every container the same slots, whatever its state', () => {
    // No availability goes in: a row greys out what does not fit (toQuickButtons).
    use('console', 2);
    expect(resolveQuickActions('folders')).toEqual(['edit', 'start-stop', 'console']);
  });

  it('ignores ids that are not quick actions', () => {
    recordQuickAction('remove');
    expect(localStorage.getItem(QUICK_ACTION_USAGE_KEY)).toBeNull();
  });

  it('survives malformed storage', () => {
    localStorage.setItem(QUICK_ACTION_USAGE_KEY, '{"edit":"x","nope":4,"logs":-1');
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '"text"');
    localStorage.setItem(QUICK_ACTION_ORDER_KEY, '[1,2');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(resolveQuickActions('folders')).toEqual(FIRST_USE);
    expect(fixed()).toBeNull();
  });

  it('stored ids that are all unknown fall back to automatic; an empty array stays empty', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '["nope","gone"]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(fixed()).toBeNull();
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '[]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(fixed()).toEqual([]);
  });

  it('a chosen set never moves with usage', () => {
    applyQuickActionSetting('favorites:schedules,console');
    use('edit', 5);
    expect(resolveQuickActions('folders')).toEqual(['schedules', 'console']);
  });

  it('the widget skips chosen actions it cannot run', () => {
    applyQuickActionSetting('favorites:console,schedules,logs');
    expect(resolveQuickActions('widget')).toEqual(['console', 'logs']);
  });

  it('caps a chosen set at three and removes duplicates', () => {
    applyQuickActionSetting('favorites:logs,logs,edit,console,schedules,restart');
    expect(fixed()).toEqual(['logs', 'edit', 'console']);
  });

  it('a chosen set of fewer than three is not filled from the counts', () => {
    use('schedules');
    applyQuickActionSetting('favorites:console');
    expect(resolveQuickActions('folders')).toEqual(['console']);
  });

  it('keeps a stored chosen set of the old two-id shape', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '["logs","edit"]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(fixed()).toEqual(['logs', 'edit']);
    expect(resolveQuickActions('folders')).toEqual(['logs', 'edit']);
  });

  it('keeps the first three of a stored four-id chosen set', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '["logs","edit","console","restart"]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(fixed()).toEqual(['logs', 'edit', 'console']);
    expect(resolveQuickActions('folders')).toEqual(['logs', 'edit', 'console']);
  });

  it('allows an empty chosen set, which shows nothing', () => {
    use('edit');
    applyQuickActionSetting('favorites:');
    expect(fixed()).toEqual([]);
    expect(resolveQuickActions('folders')).toEqual([]);
  });

  it('most used keeps the counts, the slots and the saved favorites', () => {
    use('console', 2);
    applyQuickActionSetting('favorites:schedules');
    applyQuickActionSetting('most-used:schedules');
    expect(resolveQuickActions('folders')).toEqual(['edit', 'start-stop', 'console']);
    expect(currentQuickActionSetting('folders')).toEqual({ mode: 'most-used', favorites: ['schedules'] });
  });
});

describe('the quick_actions server setting', () => {
  beforeEach(resetAll);

  const oldChoice = (ids: string[]) => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, JSON.stringify(ids));
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  };

  it('replaces a choice made in this browser before the setting existed', () => {
    oldChoice(['restart']);
    applyQuickActionSetting(undefined);
    expect(resolveQuickActions('folders')).toEqual(['restart']);
    applyQuickActionSetting('favorites:console,logs');
    expect(resolveQuickActions('folders')).toEqual(['console', 'logs']);
    applyQuickActionSetting('most-used:');
    expect(resolveQuickActions('folders')).toEqual(FIRST_USE);
  });

  it('never writes the old key', () => {
    applyQuickActionSetting('favorites:console');
    expect(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)).toBeNull();
  });

  it('keeps a copy in this browser and drops it when the server has none', () => {
    applyQuickActionSetting('favorites:console');
    expect(localStorage.getItem(QUICK_ACTION_SETTING_KEY)).toBe('favorites:console');
    applyQuickActionSetting(undefined);
    expect(localStorage.getItem(QUICK_ACTION_SETTING_KEY)).toBeNull();
    expect(savedQuickActionSetting()).toBeNull();
  });

  it('follows the copy the other frame writes', () => {
    localStorage.setItem(QUICK_ACTION_SETTING_KEY, 'favorites:restart,logs');
    window.dispatchEvent(new StorageEvent('storage', { key: QUICK_ACTION_SETTING_KEY }));
    expect(resolveQuickActions('widget')).toEqual(['restart', 'logs']);
  });

  it('parses the stored format and nothing else', () => {
    expect(parseQuickActionSetting('favorites:')).toEqual({ mode: 'favorites', favorites: [] });
    expect(parseQuickActionSetting('favorites:edit,nope')).toEqual({ mode: 'favorites', favorites: ['edit'] });
    // Only actions a newer version knows: no buttons at all would look broken.
    expect(parseQuickActionSetting('favorites:nope')).toEqual({ mode: 'most-used', favorites: [] });
    for (const bad of [undefined, null, '', 'edit', 'auto:edit', 'favorites:edit:logs']) expect(parseQuickActionSetting(bad)).toBeNull();
  });

  it('offers the buttons on screen until favorites were saved', () => {
    use('schedules');
    expect(currentQuickActionSetting('folders')).toEqual({ mode: 'most-used', favorites: ['edit', 'start-stop', 'schedules'] });
  });

  it('assigns an action to a slot', () => {
    expect(assignQuickAction(['edit', 'logs', 'console'], 1, 'restart')).toEqual(['edit', 'restart', 'console']);
    // An action another slot has swaps places.
    expect(assignQuickAction(['edit', 'logs', 'console'], 0, 'console')).toEqual(['console', 'logs', 'edit']);
    // None clears the slot and the rest closes up.
    expect(assignQuickAction(['edit', 'logs', 'console'], 0, '')).toEqual(['logs', 'console']);
    expect(assignQuickAction(['edit'], 2, 'logs')).toEqual(['edit', 'logs']);
    expect(assignQuickAction(['edit'], 1, 'edit')).toEqual(['edit']);
  });
});

describe('reconcileSlots', () => {
  it('starts from the default order', () => {
    expect(reconcileSlots(null, {}, ALL)).toEqual(FIRST_USE);
  });

  it('swaps in place, one slot per winner, and nothing else moves', () => {
    const before: QuickActionId[] = ['logs', 'restart', 'edit'];
    expect(reconcileSlots(before, { logs: 3, restart: 1, edit: 5, schedules: 2 }, ALL)).toEqual(['logs', 'schedules', 'edit']);
  });

  it('keeps the slots when only members were used', () => {
    const before: QuickActionId[] = ['logs', 'restart', 'edit'];
    expect(reconcileSlots(before, { logs: 1, restart: 9, edit: 4 }, ALL)).toEqual(before);
  });
});

describe('greyed-out slots', () => {
  it('keeps an action that does not fit as a disabled slot, with the reason', () => {
    const unavailable = coreQuickUnavailable({ running: false, compose: false });
    const buttons = toQuickButtons(['edit', 'restart', 'logs'], { state: 'exited', unavailable });
    expect(buttons.map((b) => b.id)).toEqual(['edit', 'restart', 'logs']);
    expect(buttons[1]).toMatchObject({ id: 'restart', unavailable: NOT_RUNNING_HINT });
    expect(buttons[0]!.unavailable).toBeUndefined();
  });

  it('gives a reason for each core action that does not fit', () => {
    expect(coreQuickUnavailable({ running: true, compose: false })).toEqual({});
    expect(coreQuickUnavailable({ running: false, compose: false, editHint: 'no edit' })).toEqual({ edit: 'no edit', restart: NOT_RUNNING_HINT, console: NOT_RUNNING_HINT });
    expect(coreQuickUnavailable({ running: true, compose: true })).toEqual({ logs: COMPOSE_HINT, console: COMPOSE_HINT });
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

  it('keeps an unavailable slot as a disabled entry with the reason', () => {
    const hidden = { ...byId, restart: { label: 'restart', track: 'restart', show: false } };
    expect(topMenuItems(['restart'], hidden, { restart: 'why' })[0]).toEqual({ label: 'restart', track: 'restart', show: true, disabled: true, title: 'why' });
  });

  it('lists nothing for an empty chosen set', () => {
    expect(topMenuItems([], byId)).toEqual([]);
  });

  it('lists no action twice', () => {
    const rest = withoutTop([...Object.values(byId), { label: 'Remove' }], FIRST_USE);
    expect(rest.map((i) => i.label)).toEqual(['restart', 'console', 'force-update', 'check-updates', 'schedules', 'Remove']);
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

  it('shows Restart, Console and Logs from the same rule as the buttons', () => {
    for (const state of ['running', 'exited']) {
      for (const compose of [false, true]) {
        const items = coreQuickMenuItems({ state, compose, edit: {} });
        const why = coreQuickUnavailable({ running: state === 'running', compose });
        expect(items.restart.show).toBe(!why.restart);
        expect(items.console.show).toBe(!why.console);
        expect(items.logs.show).toBe(!why.logs);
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
  it('shows the first two slots on a narrow tile and all three otherwise', () => {
    const ids: QuickActionId[] = ['edit', 'start-stop', 'logs'];
    expect(visibleQuickIds(ids, true)).toEqual(['edit', 'start-stop']);
    expect(visibleQuickIds(ids, false)).toEqual(ids);
  });

  it('asks before Stop and Restart only', () => {
    expect(quickNeedsConfirm('stop')).toBe(true);
    expect(quickNeedsConfirm('restart')).toBe(true);
    expect(quickNeedsConfirm('start')).toBe(false);
    expect(quickNeedsConfirm('resume')).toBe(false);
    expect(quickNeedsConfirm('logs')).toBe(false);
  });
});
