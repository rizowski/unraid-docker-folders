import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import OrphanedSchedulesNotice from '../OrphanedSchedulesNotice.vue';
import { useScheduleStore } from '@/stores/schedules';
import { useSettingsStore } from '@/stores/settings';
import type { OrphanedSchedule } from '@/types/schedule';

const APP_ROOT = 'unraid-docker-folders-modern';

const orphan = (id: number, target: string): OrphanedSchedule => ({
  id,
  name: `Restart ${target}`,
  target_id: target,
  action: 'restart',
  enabled: true,
});

function mountNotice(orphans: OrphanedSchedule[]) {
  const store = useScheduleStore();
  store.fetchOrphans = vi.fn().mockResolvedValue(undefined);
  store.orphans = orphans;
  const wrapper = mount(OrphanedSchedulesNotice, { attachTo: document.body });
  return { wrapper, store };
}

describe('OrphanedSchedulesNotice', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    document.body.innerHTML = '';
    const root = document.createElement('div');
    root.id = APP_ROOT;
    document.body.appendChild(root);
  });

  it('renders nothing when no schedule is orphaned', () => {
    const { wrapper } = mountNotice([]);
    expect(wrapper.find('[data-testid="orphaned-schedules-notice"]').exists()).toBe(false);
  });

  it('says whether a schedule comes back, following the setting (off by default)', async () => {
    const { wrapper } = mountNotice([orphan(1, 'test-app')]);
    expect(wrapper.text()).toContain('stays off until you turn it back on');

    useSettingsStore().schedulesReenableOnReturn = true;
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain('back on if its container returns');
  });

  it('shows the count and lists the orphans in the confirm modal', async () => {
    const { wrapper } = mountNotice([orphan(1, 'test-app'), orphan(2, 'nginx')]);
    expect(wrapper.text()).toContain('2 orphaned schedules');

    await wrapper.find('button.nav-btn').trigger('click');

    const list = document.getElementById(APP_ROOT)?.querySelector('[data-testid="orphaned-schedules-list"]');
    expect(list?.textContent).toContain('test-app');
    expect(list?.textContent).toContain('nginx');
  });

  it('removes the listed ids only after the confirm click', async () => {
    const { wrapper, store } = mountNotice([orphan(1, 'test-app'), orphan(2, 'nginx')]);
    const remove = vi.spyOn(store, 'removeOrphans').mockResolvedValue({ success: true });

    await wrapper.find('button.nav-btn').trigger('click');
    expect(remove).not.toHaveBeenCalled();

    const confirm = document
      .getElementById(APP_ROOT)
      ?.querySelector<HTMLButtonElement>('[data-testid="orphaned-schedules-confirm"]');
    confirm?.click();

    expect(remove).toHaveBeenCalledWith([1, 2]);
  });

  it('does not promise an automatic removal', async () => {
    const { wrapper } = mountNotice([orphan(1, 'test-app')]);

    await wrapper.find('button.nav-btn').trigger('click');

    const list = document.getElementById(APP_ROOT)?.querySelector('[data-testid="orphaned-schedules-list"]');
    expect(list?.textContent).toContain('test-app');
    expect(document.getElementById(APP_ROOT)?.textContent).not.toContain('removed automatically');
    expect(document.getElementById(APP_ROOT)?.textContent).not.toContain('24 hours');
  });
});
