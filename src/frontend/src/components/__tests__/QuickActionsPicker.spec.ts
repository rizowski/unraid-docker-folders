import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import QuickActionsPicker from '../QuickActionsPicker.vue';
import { WIDGET_QUICK_ACTIONS, setChosenQuickActions, useQuickActions } from '@/utils/quickActions';

const mountPicker = () => mount(QuickActionsPicker, { props: { supported: WIDGET_QUICK_ACTIONS } });

describe('QuickActionsPicker with a limited surface', () => {
  beforeEach(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });

  it('does not count card-only ids toward the slot limit', async () => {
    setChosenQuickActions(['force-update', 'check-updates', 'schedules']);
    const w = mountPicker();
    const edit = w.get('[data-test="quick-edit"]');
    expect((edit.element as HTMLInputElement).disabled).toBe(false);
    await edit.setValue(true);
    // Four ids fit, so nothing is dropped yet.
    expect(useQuickActions().chosen.value).toEqual(['force-update', 'check-updates', 'schedules', 'edit']);
  });

  it('at four, a new supported id drops the oldest card-only id', async () => {
    setChosenQuickActions(['force-update', 'check-updates', 'schedules', 'logs']);
    const w = mountPicker();
    await w.get('[data-test="quick-edit"]').setValue(true);
    expect(useQuickActions().chosen.value).toEqual(['check-updates', 'schedules', 'logs', 'edit']);
  });

  it('keeps supported ids and drops card-only ids first when the set overflows', async () => {
    setChosenQuickActions(['force-update', 'edit', 'logs', 'console']);
    const w = mountPicker();
    await w.get('[data-test="quick-restart"]').setValue(true);
    expect(useQuickActions().chosen.value).toEqual(['edit', 'logs', 'console', 'restart']);
  });

  it('keeps a card-only id while there is room', async () => {
    setChosenQuickActions(['force-update']);
    const w = mountPicker();
    await w.get('[data-test="quick-logs"]').setValue(true);
    expect(useQuickActions().chosen.value).toEqual(['force-update', 'logs']);
  });

  it('automatic mode checks the four widget defaults', () => {
    const w = mountPicker();
    const checked = w.findAll('input[type="checkbox"]').filter((i) => (i.element as HTMLInputElement).checked);
    expect(checked.map((c) => c.attributes('data-test'))).toEqual(['quick-edit', 'quick-start-stop', 'quick-logs', 'quick-restart']);
  });

  it('still caps the supported ids at four', () => {
    setChosenQuickActions(['edit', 'start-stop', 'logs', 'restart']);
    const w = mountPicker();
    expect((w.get('[data-test="quick-console"]').element as HTMLInputElement).disabled).toBe(true);
  });
});
