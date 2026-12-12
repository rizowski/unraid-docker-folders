import { describe, it, expect, beforeEach } from 'vitest';
import {
  QUICK_ACTION_CHOSEN_KEY,
  QUICK_ACTION_USAGE_KEY,
  recordQuickAction,
  resetQuickActions,
  resolveQuickActions,
  setChosenQuickActions,
  useQuickActions,
  type QuickActionId,
} from '../quickActions';

const ALL: QuickActionId[] = ['edit', 'logs', 'console', 'force-update', 'check-updates', 'schedules'];

/** Wipe storage and tell the module, the way another frame's write would. */
function resetAll() {
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
}

describe('quickActions', () => {
  beforeEach(resetAll);

  it('cold start shows Edit then Logs', () => {
    expect(resolveQuickActions(ALL)).toEqual(['edit', 'logs']);
  });

  it('counts runs and ranks the most used first', () => {
    recordQuickAction('schedules');
    recordQuickAction('schedules');
    recordQuickAction('console');
    expect(resolveQuickActions(ALL)).toEqual(['schedules', 'console']);
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY)!)).toEqual({ schedules: 2, console: 1 });
  });

  it('breaks ties by the fixed order', () => {
    recordQuickAction('console');
    recordQuickAction('logs');
    expect(resolveQuickActions(ALL)).toEqual(['logs', 'console']);
  });

  it('skips actions that are not valid for the container', () => {
    recordQuickAction('console');
    recordQuickAction('console');
    expect(resolveQuickActions(['edit', 'logs', 'schedules'])).toEqual(['edit', 'logs']);
  });

  it('ignores ids that are not quick actions', () => {
    recordQuickAction('restart');
    expect(localStorage.getItem(QUICK_ACTION_USAGE_KEY)).toBeNull();
  });

  it('survives malformed storage', () => {
    localStorage.setItem(QUICK_ACTION_USAGE_KEY, '{"edit":"x","nope":4,"logs":-1');
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '"text"');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(resolveQuickActions(ALL)).toEqual(['edit', 'logs']);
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

  it('caps a chosen set at the slot count and removes duplicates', () => {
    setChosenQuickActions(['logs', 'logs', 'edit', 'console']);
    expect(useQuickActions().chosen.value).toEqual(['logs', 'edit']);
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
    expect(resolveQuickActions(ALL)).toEqual(['console', 'edit']);
  });
});
