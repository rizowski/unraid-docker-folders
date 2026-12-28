import { describe, it, expect, beforeEach, vi } from 'vitest';
import { nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ContainerDetails from '../ContainerDetails.vue';
import { makeContainer, makeContainerStats, makeSchedule as baseSchedule } from '@/test/fixtures';
import { useScheduleStore } from '@/stores/schedules';
import type { Schedule } from '@/types/schedule';

/**
 * ContainerDetails is pure props, so the log pane's render branches can be
 * driven directly — no fetch mock and none of ContainerCard's four
 * preconditions for inline logs.
 */
function mountDetails(props: Record<string, unknown> = {}) {
  return mount(ContainerDetails, {
    props: {
      container: makeContainer(),
      containerStats: null,
      showStats: false,
      isRunning: true,
      imageLink: null,
      showLogs: true,
      logLines: [],
      logError: '',
      logsLoading: false,
      newLineCount: 0,
      ...props,
    },
    global: { plugins: [createPinia()] },
  });
}

describe('ContainerDetails log pane', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('renders log lines when there are any', () => {
    const wrapper = mountDetails({ logLines: ['2026-07-25 12:00:00 ready', '2026-07-25 11:59:59 booting'] });

    expect(wrapper.text()).toContain('ready');
    expect(wrapper.text()).toContain('booting');
    expect(wrapper.text()).not.toContain('No logs available.');
  });

  it('shows the empty state when the container is simply quiet', () => {
    const wrapper = mountDetails({ logLines: [], logError: '' });

    expect(wrapper.text()).toContain('No logs available.');
  });

  it('shows the error instead of the empty state when Docker refused', () => {
    // These two must never look the same: one means "quiet", the other means
    // "we could not read them, here is why".
    const wrapper = mountDetails({
      logLines: [],
      logError: "Docker API HTTP 400 — this container's logging driver may not support reading logs",
    });

    expect(wrapper.text()).toContain('logging driver may not support reading logs');
    expect(wrapper.text()).not.toContain('No logs available.');
  });

  it('styles the error with the error token, not the muted one', () => {
    const wrapper = mountDetails({ logLines: [], logError: 'Failed to load logs.' });

    const errorEl = wrapper.findAll('span').find((s) => s.text() === 'Failed to load logs.');
    expect(errorEl).toBeTruthy();
    expect(errorEl!.classes()).toContain('text-error');
  });

  it('prefers the loading state over both', () => {
    const wrapper = mountDetails({ logLines: [], logError: 'stale error', logsLoading: true });

    expect(wrapper.text()).toContain('Loading logs...');
    expect(wrapper.text()).not.toContain('stale error');
  });
});

describe('ContainerDetails columns', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  const stats = makeContainerStats();

  function metadataSpansFullRow(props: Record<string, unknown>): boolean {
    const wrapper = mountDetails(props);
    const metadata = wrapper.findAll('div').find((d) => d.classes().includes('grid-cols-[auto_1fr]'));
    return metadata!.classes().includes('md:col-span-2');
  }

  it('keeps a stopped container with stats in two columns', () => {
    expect(metadataSpansFullRow({ isRunning: false, containerStats: stats })).toBe(false);
  });

  it('spans the full row when there is no stats column', () => {
    expect(metadataSpansFullRow({ isRunning: false, containerStats: null })).toBe(true);
  });

  it('hides uptime and live counters for a stopped container', () => {
    const text = mountDetails({ isRunning: false, containerStats: stats }).text();

    expect(text).not.toContain('Uptime');
    expect(text).not.toContain('PIDs');
    expect(text).not.toContain('Net I/O');
    expect(text).toContain('Restarts');
    expect(text).toContain('Log Size');
  });

  it('leaves room for stats a running container is still loading', () => {
    expect(metadataSpansFullRow({ isRunning: true, showStats: true, containerStats: null })).toBe(false);
  });
});

/** The shared fixture, re-aimed at the container these specs mount. */
function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return baseSchedule({
    name: 'Nightly backup',
    target_id: 'test-container',
    action: 'backup',
    ...overrides,
  });
}

/**
 * The schedule section reads the store rather than props, so these mount with a
 * pinia we hold onto — seeding the `beforeEach` instance would be seeding a
 * different store than the one the component resolves through the app.
 */
function mountWithSchedules(schedules: Schedule[]) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useScheduleStore();
  store.schedules = schedules;

  // BaseModal teleports to the app root rather than to body, so that node has
  // to exist before any modal in this section can render.
  if (!document.getElementById('unraid-docker-folders-modern')) {
    const root = document.createElement('div');
    root.id = 'unraid-docker-folders-modern';
    document.body.appendChild(root);
  }

  const wrapper = mount(ContainerDetails, {
    props: {
      container: makeContainer(),
      containerStats: null,
      showStats: false,
      isRunning: true,
      imageLink: null,
      showLogs: false,
      logLines: [],
      logError: '',
      logsLoading: false,
      newLineCount: 0,
    },
    global: { plugins: [pinia] },
  });

  return { wrapper, store };
}

/** The section's action buttons are plain text, so find them by label. */
function button(wrapper: ReturnType<typeof mountWithSchedules>['wrapper'], label: string) {
  return wrapper.findAll('button').find((b) => b.text() === label);
}

async function enterManage(wrapper: ReturnType<typeof mountWithSchedules>['wrapper']) {
  await button(wrapper, 'Manage')!.trigger('click');
}

describe('ContainerDetails schedules', () => {
  it('renders nothing when the container has no schedules', () => {
    const { wrapper } = mountWithSchedules([]);

    expect(wrapper.text()).not.toContain('Schedules');
    expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false);
  });

  it('shows the action, name and a relative next run', () => {
    const eightHoursOut = Math.floor(Date.now() / 1000) + 8 * 3600 + 60;
    const { wrapper } = mountWithSchedules([makeSchedule({ next_run_at: eightHoursOut })]);

    expect(wrapper.text()).toContain('Schedules');
    expect(wrapper.text()).toContain('Nightly backup');
    expect(wrapper.text()).toContain('backup');
    // Relative, not an absolute timestamp.
    expect(wrapper.findAll('span').some((s) => /^in \d/.test(s.text()))).toBe(true);
    expect(wrapper.text()).not.toContain('0 3 * * *');
  });

  it('ignores schedules belonging to a different container', () => {
    // The join key is the container NAME, so a near-miss must not leak in.
    const { wrapper } = mountWithSchedules([
      makeSchedule({ id: 2, name: 'Someone elses job', target_id: 'other-container' }),
    ]);

    expect(wrapper.text()).not.toContain('Someone elses job');
    expect(wrapper.text()).not.toContain('Schedules');
  });

  it('ignores stack schedules that happen to share the name', () => {
    const { wrapper } = mountWithSchedules([
      makeSchedule({ id: 3, name: 'Stack job', target_type: 'stack' }),
    ]);

    expect(wrapper.text()).not.toContain('Stack job');
  });

  it('says "disabled" instead of a next run time when disabled', () => {
    // next_run_at stays populated on a disabled schedule; showing it would read
    // as still-armed.
    const { wrapper } = mountWithSchedules([
      makeSchedule({ enabled: false, next_run_at: 4102444800 }),
    ]);

    expect(wrapper.findAll('span').some((s) => s.text() === 'disabled')).toBe(true);
    expect(wrapper.text()).not.toContain('next');
  });

  it('colors a failed last run with the error token', () => {
    const { wrapper } = mountWithSchedules([makeSchedule({ last_run_status: 'error' })]);

    const statusEl = wrapper.findAll('span').find((s) => s.text() === 'error');
    expect(statusEl).toBeTruthy();
    expect(statusEl!.classes()).toContain('text-error');
  });
});

/** Teleported modal markup outlives its wrapper, so clear it between tests. */
function confirmButton() {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Delete');
}

describe('ContainerDetails schedules manage mode', () => {
  beforeEach(() => {
    document.getElementById('unraid-docker-folders-modern')?.replaceChildren();
  });

  it('locks the checkbox and hides edit/delete until Manage is clicked', async () => {
    const { wrapper } = mountWithSchedules([makeSchedule()]);

    expect(wrapper.find('input[type="checkbox"]').attributes('disabled')).toBeDefined();
    expect(button(wrapper, 'Manage')).toBeTruthy();
    expect(wrapper.find('[aria-label="Edit Nightly backup"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="Delete Nightly backup"]').exists()).toBe(false);

    await enterManage(wrapper);

    expect(wrapper.find('input[type="checkbox"]').attributes('disabled')).toBeUndefined();
    expect(wrapper.find('[aria-label="Edit Nightly backup"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Delete Nightly backup"]').exists()).toBe(true);
  });

  it('stages a toggle without calling the API until Done', async () => {
    const { wrapper, store } = mountWithSchedules([makeSchedule({ id: 7, enabled: true })]);
    const bulk = vi.spyOn(store, 'bulkSetEnabled').mockResolvedValue({ success: true });

    await enterManage(wrapper);
    await wrapper.find('input[type="checkbox"]').setValue(false);

    // Staged only — the row reads as disabled but nothing has been sent.
    expect(bulk).not.toHaveBeenCalled();
    expect(wrapper.findAll('span').some((s) => s.text() === 'disabled')).toBe(true);

    await button(wrapper, 'Done')!.trigger('click');

    expect(bulk).toHaveBeenCalledTimes(1);
    expect(bulk).toHaveBeenCalledWith([{ id: 7, enabled: false }]);
  });

  it('sends one bulk call covering changes in both directions', async () => {
    const { wrapper, store } = mountWithSchedules([
      makeSchedule({ id: 1, name: 'A', enabled: true }),
      makeSchedule({ id: 2, name: 'B', enabled: false }),
    ]);
    const bulk = vi.spyOn(store, 'bulkSetEnabled').mockResolvedValue({ success: true });

    await enterManage(wrapper);
    const boxes = wrapper.findAll('input[type="checkbox"]');
    await boxes[0].setValue(false);
    await boxes[1].setValue(true);
    await button(wrapper, 'Done')!.trigger('click');

    expect(bulk).toHaveBeenCalledTimes(1);
    expect(bulk).toHaveBeenCalledWith([
      { id: 1, enabled: false },
      { id: 2, enabled: true },
    ]);
  });

  it('sends nothing when a row is toggled back to its original value', async () => {
    const { wrapper, store } = mountWithSchedules([makeSchedule({ id: 7, enabled: true })]);
    const bulk = vi.spyOn(store, 'bulkSetEnabled').mockResolvedValue({ success: true });

    await enterManage(wrapper);
    const box = wrapper.find('input[type="checkbox"]');
    await box.setValue(false);
    await box.setValue(true);
    await button(wrapper, 'Done')!.trigger('click');

    expect(bulk).not.toHaveBeenCalled();
  });

  it('discards staged changes on Cancel', async () => {
    const { wrapper, store } = mountWithSchedules([makeSchedule({ id: 7, enabled: true })]);
    const bulk = vi.spyOn(store, 'bulkSetEnabled').mockResolvedValue({ success: true });

    await enterManage(wrapper);
    await wrapper.find('input[type="checkbox"]').setValue(false);
    await button(wrapper, 'Cancel')!.trigger('click');

    expect(bulk).not.toHaveBeenCalled();
    // Back to the server value, and locked again.
    expect(wrapper.findAll('span').some((s) => s.text() === 'disabled')).toBe(false);
    expect(wrapper.find('input[type="checkbox"]').attributes('disabled')).toBeDefined();
  });

  it('requires confirmation before deleting, then sends one bulk delete', async () => {
    const { wrapper, store } = mountWithSchedules([
      makeSchedule({ id: 1, name: 'A' }),
      makeSchedule({ id: 2, name: 'B' }),
    ]);
    const del = vi.spyOn(store, 'bulkDelete').mockResolvedValue({ success: true });

    await enterManage(wrapper);
    await wrapper.find('[aria-label="Delete A"]').trigger('click');
    await wrapper.find('[aria-label="Delete B"]').trigger('click');

    // No confirmation is showing while the deletes are merely staged.
    expect(confirmButton()).toBeUndefined();

    await button(wrapper, 'Done')!.trigger('click');

    // Done alone must not delete — the confirmation is the gate.
    expect(del).not.toHaveBeenCalled();

    const confirmBtn = confirmButton();
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.click();
    await nextTick();

    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith([1, 2]);
  });

  it('excludes a row staged for deletion from the enable update', async () => {
    const { wrapper, store } = mountWithSchedules([makeSchedule({ id: 9, name: 'A', enabled: true })]);
    const bulk = vi.spyOn(store, 'bulkSetEnabled').mockResolvedValue({ success: true });
    vi.spyOn(store, 'bulkDelete').mockResolvedValue({ success: true });

    await enterManage(wrapper);
    await wrapper.find('input[type="checkbox"]').setValue(false);
    await wrapper.find('[aria-label="Delete A"]').trigger('click');
    await button(wrapper, 'Done')!.trigger('click');

    confirmButton()!.click();
    await nextTick();

    expect(bulk).not.toHaveBeenCalled();
  });

  it('surfaces a failed bulk update instead of silently exiting', async () => {
    const { wrapper, store } = mountWithSchedules([makeSchedule({ id: 7, enabled: true })]);
    vi.spyOn(store, 'bulkSetEnabled').mockResolvedValue({ success: false, error: 'HTTP 500' });

    await enterManage(wrapper);
    await wrapper.find('input[type="checkbox"]').setValue(false);
    await button(wrapper, 'Done')!.trigger('click');
    await nextTick();

    expect(wrapper.text()).toContain('HTTP 500');
    // Still in manage mode so the staged changes aren't lost.
    expect(button(wrapper, 'Done')).toBeTruthy();
  });
});

describe('ContainerDetails volumes', () => {
  const rows = (wrapper: ReturnType<typeof mountDetails>) =>
    wrapper.findAll('p').filter((p) => p.text().includes('->'));

  it('lists every mount, not just the first two', () => {
    const mounts = [
      ['/mnt/user/alpha', '/data'],
      ['/mnt/user/bravo', '/config'],
      ['/mnt/disk1/charlie', '/backups'],
      ['/mnt/cache/delta', '/logs'],
    ].map(([Source, Destination]) => ({ Source, Destination, Type: 'bind', RW: true }));
    const wrapper = mountDetails({ container: makeContainer({ mounts }) });
    const texts = rows(wrapper).map((r) => r.text());
    expect(texts).toHaveLength(4);
    mounts.forEach((m, i) => expect(texts[i]).toContain(`-> ${m.Destination}`));
    expect(wrapper.findAll('a[href^="/Shares/Browse"]')).toHaveLength(4);
  });

  it('links a /mnt or /boot source to Shares/Browse', () => {
    const mounts = [
      { Source: '/mnt/user/appdata/app', Destination: '/config', Type: 'bind', RW: true },
      { Source: '/boot/config/app', Destination: '/boot-cfg', Type: 'bind', RW: true },
    ];
    const wrapper = mountDetails({ container: makeContainer({ mounts }) });
    const hrefs = wrapper.findAll('a[href^="/Shares/Browse"]').map((a) => a.attributes('href'));
    expect(hrefs).toEqual([
      `/Shares/Browse?dir=${encodeURIComponent('/mnt/user/appdata/app')}`,
      `/Shares/Browse?dir=${encodeURIComponent('/boot/config/app')}`,
    ]);
  });

  it('shows a non-share source as plain text without a link', () => {
    const mounts = [
      { Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock', Type: 'bind', RW: true },
      { Source: '/var/lib/docker/volumes/data/_data', Destination: '/data', Type: 'volume', RW: true },
    ];
    const wrapper = mountDetails({ container: makeContainer({ mounts }) });
    expect(wrapper.findAll('a[href^="/Shares/Browse"]')).toHaveLength(0);
    const texts = rows(wrapper).map((r) => r.text());
    expect(texts[0]).toContain('/var/run/docker.sock -> /var/run/docker.sock');
    expect(texts[1]).toContain('/var/lib/docker/volumes/data/_data -> /data');
  });

  it('links a bare /mnt or /boot source but not a lookalike', () => {
    const mounts = [
      { Source: '/mnt', Destination: '/a', Type: 'bind', RW: true },
      { Source: '/boot', Destination: '/b', Type: 'bind', RW: true },
      { Source: '/mntx', Destination: '/c', Type: 'bind', RW: true },
      { Source: '/bootleg/data', Destination: '/d', Type: 'bind', RW: true },
    ];
    const wrapper = mountDetails({ container: makeContainer({ mounts }) });
    const hrefs = wrapper.findAll('a[href^="/Shares/Browse"]').map((a) => a.attributes('href'));
    expect(hrefs).toEqual([
      `/Shares/Browse?dir=${encodeURIComponent('/mnt')}`,
      `/Shares/Browse?dir=${encodeURIComponent('/boot')}`,
    ]);
  });

  it('shows the mount type when the source is empty', () => {
    const mounts = [{ Source: '', Destination: '/tmp', Type: 'tmpfs', RW: true }];
    const wrapper = mountDetails({ container: makeContainer({ mounts }) });
    expect(rows(wrapper)[0].attributes('title')).toBe('tmpfs -> /tmp');
    expect(wrapper.findAll('a[href^="/Shares/Browse"]')).toHaveLength(0);
    expect(rows(wrapper)[0].text()).toContain('tmpfs -> /tmp');
  });
});

describe('ContainerDetails ports', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  const published = [80, 443, 8080, 9090];
  const container = makeContainer({
    ports: [
      ...published.flatMap((p) => ['0.0.0.0', '::'].map((IP) => ({ IP, PrivatePort: p, PublicPort: p, Type: 'tcp' }))),
      { IP: '', PrivatePort: 9443, Type: 'tcp' },
    ],
    hostPorts: published.map((p) => ({ hostIp: '', hostPort: p, containerPort: p, type: 'tcp' })),
  });
  const portRows = (props: Record<string, unknown>) =>
    mountDetails(props).findAll('p').map((p) => p.text()).filter((t) => /^\d+\/tcp/.test(t));

  it('shows every port once, with its addresses', () => {
    expect(portRows({ container })).toEqual([
      ...published.map((p) => `${p}/tcp -> 0.0.0.0:${p}, [::]:${p}`),
      '9443/tcp not published',
    ]);
  });

  it('does not call a port of a stopped container unpublished', () => {
    const stopped = makeContainer({ state: 'exited', ports: [{ IP: '', PrivatePort: 80, Type: 'tcp' }], hostPorts: [] });
    expect(portRows({ container: stopped, isRunning: false })).toEqual(['80/tcp']);
  });

  it('marks a configured port that Docker did not publish', () => {
    const dark = makeContainer({ ports: [{ IP: '', PrivatePort: 80, Type: 'tcp' }], hostPorts: [{ hostIp: '', hostPort: 8080, containerPort: 80, type: 'tcp' }] });
    expect(portRows({ container: dark })).toEqual(['80/tcp -> 0.0.0.0:8080 not published']);
  });

  it('keeps the label on a paused container', () => {
    expect(portRows({ container: { ...container, state: 'paused' }, isRunning: false })).toContain('9443/tcp not published');
  });

  it('leaves the label off a container with its own IP', () => {
    const own = makeContainer({ networkDriver: 'ipvlan', ports: [{ IP: '', PrivatePort: 80, Type: 'tcp' }], hostPorts: [] });
    expect(portRows({ container: own })).toEqual(['80/tcp']);
  });
});
