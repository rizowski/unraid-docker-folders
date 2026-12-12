import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import QuickActionsPicker from '../QuickActionsPicker.vue';
import { WIDGET_QUICK_ACTIONS, setChosenQuickActions, useQuickActions } from '@/utils/quickActions';

describe('QuickActionsPicker with a limited surface', () => {
  beforeEach(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });

  it('does not count card-only ids toward the slot limit', async () => {
    setChosenQuickActions(['force-update', 'schedules']);
    const w = mount(QuickActionsPicker, { props: { supported: WIDGET_QUICK_ACTIONS } });
    const edit = w.get('[data-test="quick-edit"]');
    expect((edit.element as HTMLInputElement).disabled).toBe(false);
    await edit.setValue(true);
    // The chosen set holds two ids, so the new box makes room by dropping the oldest card-only id.
    expect(useQuickActions().chosen.value).toEqual(['schedules', 'edit']);
  });

  it('keeps a card-only id while there is room', async () => {
    setChosenQuickActions(['force-update']);
    const w = mount(QuickActionsPicker, { props: { supported: WIDGET_QUICK_ACTIONS } });
    await w.get('[data-test="quick-logs"]').setValue(true);
    expect(useQuickActions().chosen.value).toEqual(['force-update', 'logs']);
  });

  it('still caps the supported ids at two', () => {
    setChosenQuickActions(['edit', 'logs']);
    const w = mount(QuickActionsPicker, { props: { supported: WIDGET_QUICK_ACTIONS } });
    expect((w.get('[data-test="quick-console"]').element as HTMLInputElement).disabled).toBe(true);
  });
});
