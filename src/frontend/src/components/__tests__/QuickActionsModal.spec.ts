import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import QuickActionsModal from '../QuickActionsModal.vue';
import { recordQuickAction, setChosenQuickActions, useQuickActions } from '@/utils/quickActions';

function mountModal() {
  return mount(QuickActionsModal, {
    props: { isOpen: true },
    global: { stubs: { Teleport: true } },
  });
}

describe('QuickActionsModal', () => {
  beforeEach(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });

  it('says Automatic and shows the current top picks checked', () => {
    recordQuickAction('schedules');
    const w = mountModal();
    expect(w.get('[data-test="quick-mode"]').text()).toContain('Automatic');
    expect(w.find('[data-test="quick-reset"]').exists()).toBe(false);
    const checked = w.findAll('input[type="checkbox"]').filter((i) => (i.element as HTMLInputElement).checked);
    expect(checked.map((c) => c.attributes('data-test'))).toEqual(['quick-edit', 'quick-start-stop', 'quick-logs', 'quick-schedules']);
  });

  it('labels the group and each checkbox', () => {
    const w = mountModal();
    expect(w.get('[role="group"]').attributes('aria-label')).toBe('Quick actions');
    expect(w.findAll('label').map((l) => l.text())).toContain('Console');
  });

  it('first use checks the four defaults', () => {
    const w = mountModal();
    const checked = w.findAll('input[type="checkbox"]').filter((i) => (i.element as HTMLInputElement).checked);
    expect(checked.map((c) => c.attributes('data-test'))).toEqual(['quick-edit', 'quick-start-stop', 'quick-logs', 'quick-restart']);
  });

  it('says four in the text', () => {
    expect(mountModal().text()).toContain('Pick up to 4');
  });

  it('choosing a box switches to Chosen by you, capped at four', async () => {
    const w = mountModal();
    await w.get('[data-test="quick-edit"]').setValue(false);
    expect(w.get('[data-test="quick-mode"]').text()).toContain('Chosen by you');
    expect(useQuickActions().chosen.value).toEqual(['start-stop', 'logs', 'restart']);
    await w.get('[data-test="quick-console"]').setValue(true);
    expect(useQuickActions().chosen.value).toEqual(['start-stop', 'logs', 'restart', 'console']);
    expect((w.get('[data-test="quick-schedules"]').element as HTMLInputElement).disabled).toBe(true);
  });

  it('allows unchecking everything', async () => {
    setChosenQuickActions(['edit']);
    const w = mountModal();
    await w.get('[data-test="quick-edit"]').setValue(false);
    expect(useQuickActions().chosen.value).toEqual([]);
  });

  it('reset link goes back to automatic', async () => {
    setChosenQuickActions(['schedules']);
    const w = mountModal();
    await w.get('[data-test="quick-reset"]').trigger('click');
    expect(w.get('[data-test="quick-mode"]').text()).toContain('Automatic');
    expect(useQuickActions().chosen.value).toBeNull();
  });

  it('Done emits close', async () => {
    const w = mountModal();
    await w.findAll('button').find((b) => b.text() === 'Done')!.trigger('click');
    expect(w.emitted('close')).toBeTruthy();
  });
});
