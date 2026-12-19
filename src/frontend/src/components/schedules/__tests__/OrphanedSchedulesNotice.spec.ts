import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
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

  const root = () => document.getElementById(APP_ROOT)!;
  const q = (sel: string) => Array.from(root().querySelectorAll<HTMLButtonElement>(sel));
  const confirmDelete = () =>
    Array.from(root().querySelectorAll<HTMLButtonElement>('button'))
      .filter((b) => b.textContent?.trim() === 'Delete')
      .pop()!; // the confirm modal renders last

  async function openDetails(wrapper: ReturnType<typeof mountNotice>['wrapper']) {
    await wrapper.find('[data-testid="orphaned-schedules-details"]').trigger('click');
  }

  const sample = (): OrphanedSchedule[] => [
    { ...orphan(1, 'db'), enabled: true },
    { ...orphan(2, 'db'), enabled: false, disabled_reason: 'container_missing' },
    { ...orphan(3, 'web'), enabled: false, disabled_reason: 'repeated_failures' },
    { ...orphan(4, 'web'), enabled: false },
  ];

  it('has a Details button and no direct remove button in the banner', async () => {
    const { wrapper } = mountNotice([orphan(1, 'test-app')]);
    expect(wrapper.text()).toContain('Details');
    expect(wrapper.text()).not.toContain('Remove orphaned');
  });

  it('groups schedules under their missing container with their state', async () => {
    const { wrapper } = mountNotice(sample());
    await openDetails(wrapper);

    const groups = Array.from(root().querySelectorAll('[data-testid="orphaned-group"]'));
    expect(groups.map((g) => g.querySelector('[data-testid="orphaned-group-name"]')?.textContent)).toEqual(['db', 'web']);
    expect(groups[0].querySelectorAll('[data-testid="orphaned-row"]')).toHaveLength(2);
    const states = Array.from(root().querySelectorAll('[data-testid="orphaned-row-state"]')).map((e) => e.textContent);
    expect(states).toEqual(['On', 'Off: container missing', 'Off: failed 3 times', 'Off']);
    expect(root().textContent).toContain('stays off, even if its container comes back');
  });

  it('shows row Disable only for a schedule that is on or off until its container returns', async () => {
    const { wrapper } = mountNotice(sample());
    await openDetails(wrapper);
    expect(q('[data-testid="orphaned-row-disable"]')).toHaveLength(2);
    expect(q('[data-testid="orphaned-row-delete"]')).toHaveLength(4);
    // web's schedules are off for good already, so only db offers Disable all.
    expect(q('[data-testid="orphaned-group-disable"]')).toHaveLength(1);
  });

  it('offers Keep off for a schedule the plugin switched off until its container returns', async () => {
    const { wrapper, store } = mountNotice(sample());
    const bulk = vi.spyOn(store, 'bulkSetEnabled').mockResolvedValue({ success: true });
    await openDetails(wrapper);

    const rowButtons = q('[data-testid="orphaned-row-disable"]');
    expect(rowButtons.map((b) => b.getAttribute('aria-label'))).toEqual(['Disable Restart db', 'Keep Restart db off']);
    expect(rowButtons.map((b) => b.getAttribute('title'))).toEqual(['Disable', 'Keep off']);
    rowButtons[1].click();
    await flushPromises();
    expect(bulk).toHaveBeenLastCalledWith([{ id: 2, enabled: false, pin: true }]);

    // db's Disable all covers the schedule that is on and the one off until return.
    q('[data-testid="orphaned-group-disable"]')[0].click();
    await flushPromises();
    expect(bulk).toHaveBeenLastCalledWith([
      { id: 1, enabled: false, pin: true },
      { id: 2, enabled: false, pin: true },
    ]);
  });

  it('names the schedule in each row button label so rows can be told apart', async () => {
    const { wrapper } = mountNotice([
      { ...orphan(1, 'db'), name: 'Nightly backup' },
      { ...orphan(2, 'db'), name: 'Weekly restart' },
    ]);
    await openDetails(wrapper);
    const labelsOf = (id: string) => q(`[data-testid="${id}"]`).map((b) => b.getAttribute('aria-label'));
    expect(labelsOf('orphaned-row-disable')).toEqual(['Disable Nightly backup', 'Disable Weekly restart']);
    expect(labelsOf('orphaned-row-delete')).toEqual(['Delete Nightly backup', 'Delete Weekly restart']);
  });

  it('labels the container action Keep all off when none of its schedules is on', async () => {
    const { wrapper } = mountNotice([{ ...orphan(5, 'cache'), enabled: false, disabled_reason: 'container_missing' }]);
    await openDetails(wrapper);
    expect(q('[data-testid="orphaned-group-disable"]').map((b) => b.getAttribute('title'))).toEqual(['Keep all off']);
  });

  it('disables a schedule without asking', async () => {
    const { wrapper, store } = mountNotice(sample());
    const bulk = vi.spyOn(store, 'bulkSetEnabled').mockResolvedValue({ success: true });
    await openDetails(wrapper);
    vi.mocked(store.fetchOrphans).mockClear();

    q('[data-testid="orphaned-row-disable"]')[0].click();
    await flushPromises();
    expect(bulk).toHaveBeenLastCalledWith([{ id: 1, enabled: false, pin: true }]);
    // The list refreshes even if the store's schedule refetch changed nothing.
    expect(store.fetchOrphans).toHaveBeenCalled();
  });

  it('asks before deleting a row, then deletes only that id', async () => {
    const { wrapper, store } = mountNotice(sample());
    const remove = vi.spyOn(store, 'removeOrphans').mockResolvedValue({ success: true });
    await openDetails(wrapper);

    q('[data-testid="orphaned-row-delete"]')[2].click();
    await flushPromises();
    expect(remove).not.toHaveBeenCalled();

    confirmDelete().click();
    await flushPromises();
    expect(remove).toHaveBeenCalledWith([3]);
  });

  it('deletes every schedule of one container after confirming', async () => {
    const { wrapper, store } = mountNotice(sample());
    const remove = vi.spyOn(store, 'removeOrphans').mockResolvedValue({ success: true });
    await openDetails(wrapper);

    q('[data-testid="orphaned-group-delete"]')[1].click();
    await flushPromises();
    expect(remove).not.toHaveBeenCalled();
    confirmDelete().click();
    await flushPromises();
    expect(remove).toHaveBeenCalledWith([3, 4]);
  });

  it('"Delete all N" confirms first, then sends every id', async () => {
    const { wrapper, store } = mountNotice(sample());
    const remove = vi.spyOn(store, 'removeOrphans').mockResolvedValue({ success: true });
    await openDetails(wrapper);
    expect(q('[data-testid="orphaned-schedules-confirm"]')[0].textContent).toContain('Delete all 4');

    q('[data-testid="orphaned-schedules-confirm"]')[0].click();
    await flushPromises();
    expect(remove).not.toHaveBeenCalled();
    confirmDelete().click();
    await flushPromises();
    expect(remove).toHaveBeenCalledWith([1, 2, 3, 4]);
  });

  it('shows a failure inline and keeps the popup open', async () => {
    const { wrapper, store } = mountNotice(sample());
    vi.spyOn(store, 'removeOrphans').mockResolvedValue({ success: false, error: 'boom' });
    await openDetails(wrapper);
    q('[data-testid="orphaned-row-delete"]')[0].click();
    await flushPromises();
    confirmDelete().click();
    await flushPromises();
    expect(root().querySelector('[data-testid="orphaned-failure"]')?.textContent).toBe('boom');
  });

  it('refetches the orphans whenever the schedule list changes', async () => {
    const { store } = mountNotice(sample());
    const fetchOrphans = vi.mocked(store.fetchOrphans);
    const before = fetchOrphans.mock.calls.length;
    store.schedules = [];
    await flushPromises();
    expect(fetchOrphans.mock.calls.length).toBe(before + 1);
  });

  it('closes the popup when no orphans remain', async () => {
    const { wrapper, store } = mountNotice(sample());
    await openDetails(wrapper);
    expect(root().querySelector('[data-testid="orphaned-schedules-list"]')).not.toBeNull();
    store.orphans = [];
    await flushPromises();
    expect(root().querySelector('[data-testid="orphaned-schedules-list"]')).toBeNull();
  });
});
