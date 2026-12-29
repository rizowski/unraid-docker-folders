import { describe, it, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import QuickActionsPicker from '../QuickActionsPicker.vue';
import { applyQuickActionSetting, resolveQuickActions, type QuickScope } from '@/utils/quickActions';

const set = vi.fn();
vi.mock('@/backends', () => ({ useBackend: () => ({ settings: { set } }) }));

const mountPicker = (scope: QuickScope = 'folders') => mount(QuickActionsPicker, { props: { scope }, attachTo: document.body });
type Picker = ReturnType<typeof mountPicker>;
const isOn = (w: Picker, name: string) => (w.get(`[data-test="${name}"]`).element as HTMLInputElement).checked;
const titles = (w: Picker) => [1, 2, 3].map((n) => w.get(`[data-test="quick-slot-${n}"]`).attributes('title'));
const click = (w: Picker, name: string) => w.get(`[data-test="${name}"]`).trigger('click');

describe('QuickActionsPicker', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    set.mockReset().mockResolvedValue({ ok: true, status: 200, data: {} });
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    document.body.replaceChildren();
  });

  it('starts on most used, with the buttons on screen in the slots', () => {
    const w = mountPicker();
    expect(isOn(w, 'quick-most-used')).toBe(true);
    expect(isOn(w, 'quick-favorites')).toBe(false);
    expect(titles(w)).toEqual(['Button 1: Edit', 'Button 2: Start / Stop', 'Button 3: Logs']);
  });

  it('a radio saves the mode and keeps the actions', async () => {
    const w = mountPicker();
    await w.get('[data-test="quick-favorites"]').setValue(true);
    expect(set).toHaveBeenLastCalledWith('quick_actions', 'favorites:edit,start-stop,logs');
    await w.get('[data-test="quick-most-used"]').setValue(true);
    expect(set).toHaveBeenLastCalledWith('quick_actions', 'most-used:edit,start-stop,logs');
  });

  it('a slot opens the picker, and picking an action saves it, closes the picker and keeps the focus', async () => {
    applyQuickActionSetting('favorites:edit,start-stop,logs');
    const w = mountPicker();
    await click(w, 'quick-slot-2');
    expect(w.get('[data-test="quick-picker"]').text()).toContain('Action for button 2');
    expect(w.get('[data-test="quick-pick-start-stop"]').attributes('aria-pressed')).toBe('true');
    await click(w, 'quick-pick-restart');
    expect(set).toHaveBeenCalledExactlyOnceWith('quick_actions', 'favorites:edit,restart,logs');
    expect(resolveQuickActions('folders')).toEqual(['edit', 'restart', 'logs']);
    expect(w.find('[data-test="quick-picker"]').exists()).toBe(false);
    expect(document.activeElement).toBe(w.get('[data-test="quick-slot-2"]').element);
  });

  it('opening a slot switches from most used to favorites', async () => {
    const w = mountPicker();
    await click(w, 'quick-slot-1');
    expect(isOn(w, 'quick-favorites')).toBe(true);
    expect(set).toHaveBeenCalledWith('quick_actions', 'favorites:edit,start-stop,logs');
  });

  it('None empties a slot', async () => {
    applyQuickActionSetting('favorites:edit');
    const w = mountPicker();
    await click(w, 'quick-slot-1');
    await click(w, 'quick-pick-none');
    expect(set).toHaveBeenLastCalledWith('quick_actions', 'favorites:');
    expect(titles(w)).toEqual(['Button 1: None', 'Button 2: None', 'Button 3: None']);
  });

  it('Escape closes the picker without reaching the window around it', async () => {
    const outer = vi.fn();
    document.body.addEventListener('keydown', outer);
    const w = mountPicker();
    await click(w, 'quick-slot-1');
    await w.get('[data-test="quick-picker"]').trigger('keydown', { key: 'Escape' });
    expect(w.find('[data-test="quick-picker"]').exists()).toBe(false);
    expect(outer).not.toHaveBeenCalled();
    await w.get('[data-test="quick-slot-1"]').trigger('keydown', { key: 'Escape' });
    expect(outer).toHaveBeenCalledOnce();
    document.body.removeEventListener('keydown', outer);
  });

  it('a failed save puts the old buttons back and says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    applyQuickActionSetting('favorites:edit,logs');
    set.mockResolvedValue({ ok: false, status: 400, data: {} });
    const w = mountPicker();
    await click(w, 'quick-slot-1');
    await click(w, 'quick-pick-console');
    await flushPromises();
    expect(titles(w)[0]).toBe('Button 1: Edit');
    expect(w.get('[data-test="quick-error"]').text()).toContain('Not saved');
  });

  it('a failed switch puts the radios back', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    set.mockRejectedValue(new Error('offline'));
    const w = mountPicker();
    await w.get('[data-test="quick-favorites"]').setValue(true);
    await flushPromises();
    expect(isOn(w, 'quick-most-used')).toBe(true);
    expect(isOn(w, 'quick-favorites')).toBe(false);
  });

  it('names the picked actions the dashboard tile leaves out', async () => {
    applyQuickActionSetting('favorites:schedules,logs,force-update');
    expect(mountPicker('widget').get('[data-test="quick-note"]').text()).toBe('Folders tab only: Schedules, Force Update.');
    expect(mountPicker('folders').find('[data-test="quick-note"]').exists()).toBe(false);
  });
});
