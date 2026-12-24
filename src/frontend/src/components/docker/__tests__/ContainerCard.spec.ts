import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { ref } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ContainerCard from '../ContainerCard.vue';
import { useDockerStore, type Container } from '@/stores/docker';
import { useSettingsStore } from '@/stores/settings';
import { useUpdatesStore } from '@/stores/updates';
import { useStatsStore } from '@/stores/stats';
import { useFolderStore } from '@/stores/folders';
import type { Folder } from '@/types/folder';
import { useScheduleStore } from '@/stores/schedules';
import ConfirmModal from '@/components/ConfirmModal.vue';
import { makeContainer as baseContainer, makeFolder, makeSchedule } from '@/test/fixtures';

// This suite's default container publishes a port — several tests assert on the
// rendered port summary — so it layers that onto the shared fixture.
function makeContainer(overrides: Partial<Container> = {}): Container {
  return baseContainer({
    ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }],
    ...overrides,
  });
}

/** Every URL a fetch spy was called with, whether given as a string or a Request. */
function fetchedUrls(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as Request).url));
}

function mountCard(container?: Partial<Container>, props: Record<string, unknown> = {}) {
  return mount(ContainerCard, {
    props: {
      container: makeContainer(container),
      view: 'grid' as const,
      ...props,
    },
    global: {
      plugins: [createPinia()],
      stubs: {
        Teleport: true,
      },
    },
  });
}

type CardWrapper = ReturnType<typeof mountCard>;

async function openKebab(wrapper: CardWrapper) {
  const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
  await kebab.trigger('click');
}

/** Open the kebab, then the named submenu. */
async function openSubmenu(wrapper: CardWrapper, label: string) {
  if (!wrapper.find('[aria-haspopup="menu"]').exists()) await openKebab(wrapper);
  const parent = wrapper.findAll('button[aria-haspopup="menu"]').find((el) => el.text().trim() === label)!;
  if (parent.attributes('aria-expanded') !== 'true') await parent.trigger('click');
}

/** Labels at the top of the menu and in every submenu, gathered by opening each one in turn. */
async function allMenuLabels(wrapper: CardWrapper): Promise<string[]> {
  await openKebab(wrapper);
  // The top quick actions sit above the submenu parents.
  const labels: string[] = wrapper.findAll('.kebab-menu-item:not([aria-haspopup])').map((el) => el.text().trim());
  const parents = wrapper.findAll('button[aria-haspopup="menu"]').map((el) => el.text().trim());
  for (const parent of parents) {
    await openSubmenu(wrapper, parent);
    labels.push(...wrapper.find('[role="menu"]').findAll('.kebab-menu-item').map((el) => el.text().trim()));
  }
  return labels;
}

describe('ContainerCard', () => {
  it("links a container that joins another container's network to that container's address", async () => {
    const wrapper = mountCard({ webui: 'http://[IP]:[PORT:80]/', ports: [], networkMode: 'container:id-vpn', networkDriver: '' });
    useDockerStore().containers = [
      baseContainer({
        id: 'id-vpn',
        name: 'vpn',
        networkMode: 'br0',
        networkDriver: 'macvlan',
        networkSettings: { br0: { IPAddress: '192.0.2.50' } },
      }),
    ];
    await flushPromises();
    const links = wrapper.findAll('a[title="Open WebUI"]');
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(link.attributes('href')).toBe('http://192.0.2.50:80/');
  });

  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('menu is hidden by default', () => {
    const wrapper = mountCard();
    // The kebab dropdown should not be rendered initially
    const menuItems = wrapper.findAll('.kebab-menu-item');
    expect(menuItems.length).toBe(0);
  });

  describe('status halo on the container icon', () => {
    // The halo sits on the span wrapping the icon, not the img itself.
    const iconClasses = (w: ReturnType<typeof mount>) =>
      w.find('img').element.parentElement!.className.split(' ');

    it('marks a healthy running container with a success halo (grid)', () => {
      expect(iconClasses(mountCard({ status: 'Up 2 hours (healthy)' }))).toContain('status-halo-success');
    });

    it('marks a running container with no health check as info (grid)', () => {
      expect(iconClasses(mountCard({ status: 'Up 2 hours' }))).toContain('status-halo-info');
    });

    it('marks a stopped container with an error halo (list)', () => {
      const wrapper = mountCard({ state: 'exited', status: 'Exited (0) 3 hours ago' }, { view: 'list' });
      expect(iconClasses(wrapper)).toContain('status-halo-error');
    });

    it('falls back to success for running containers when distinguishHealthy is off', () => {
      const wrapper = mount(ContainerCard, {
        props: { container: makeContainer({ status: 'Up 2 hours' }), view: 'grid' as const },
        global: {
          plugins: [createPinia()],
          provide: { distinguishHealthy: ref(false) },
          stubs: { Teleport: true },
        },
      });
      expect(iconClasses(wrapper)).toContain('status-halo-success');
    });
  });

  describe('container icon links to the WebUI', () => {
    const iconEl = (w: ReturnType<typeof mount>) => w.find('img').element.parentElement!;
    const isExpanded = (w: ReturnType<typeof mount>) => w.text().includes('Resource Usage');

    for (const view of ['grid', 'list'] as const) {
      it(`renders the icon as a link with the resolved URL (${view})`, () => {
        const wrapper = mountCard(
          { webui: 'http://[IP]:[PORT:80]/admin', state: 'running' },
          { view },
        );
        const icon = iconEl(wrapper);

        expect(icon.tagName).toBe('A');
        // [IP] -> hostname, [PORT:80] -> the mapped public port 8080
        expect(icon.getAttribute('href')).toBe(`http://${window.location.hostname}:8080/admin`);
        expect(icon.getAttribute('target')).toBe('_blank');
        expect(icon.getAttribute('rel')).toBe('noopener noreferrer');
        expect(icon.getAttribute('title')).toContain('Open WebUI');
      });

      it(`clicking the icon opens the WebUI without expanding the card (${view})`, async () => {
        const wrapper = mountCard(
          { webui: 'http://[IP]:[PORT:80]/admin', state: 'running' },
          { view },
        );
        expect(isExpanded(wrapper)).toBe(false);

        await wrapper.find('img').trigger('click');

        expect(isExpanded(wrapper)).toBe(false);
      });

      it(`stays an inert span and still expands when there is no WebUI (${view})`, async () => {
        const wrapper = mountCard({ webui: null, state: 'running' }, { view });
        expect(iconEl(wrapper).tagName).toBe('SPAN');

        await wrapper.find('img').trigger('click');

        expect(isExpanded(wrapper)).toBe(true);
      });
    }

    it('does not link when the container is stopped', () => {
      const wrapper = mountCard({
        webui: 'http://[IP]:[PORT:80]/admin',
        state: 'exited',
        status: 'Exited (0) 3 hours ago',
      });
      expect(iconEl(wrapper).tagName).toBe('SPAN');
    });

    for (const view of ['grid', 'list'] as const) {
      it(`uses the Tailscale Serve URL when useTailscaleWebui is enabled and keeps both links in kebab (${view})`, async () => {
        const pinia = createPinia();
        setActivePinia(pinia);
        const settingsStore = useSettingsStore(pinia);
        settingsStore.useTailscaleWebui = true;
        settingsStore.nonTailscaleWebuiHost = 'lan';
        settingsStore.serverLanIp = '192.168.1.10';

        const wrapper = mount(ContainerCard, {
          props: {
            container: makeContainer({
              webui: 'http://[IP]:[PORT:80]/admin',
              state: 'running',
              labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/admin' },
              tailscale: { dnsName: 'app.tailnet.ts.net', magicDnsEnabled: true, online: true },
            }),
            view,
          },
          global: { plugins: [pinia], stubs: { Teleport: true } },
        });

        expect(iconEl(wrapper).getAttribute('href')).toBe('https://app.tailnet.ts.net/admin');
        expect(iconEl(wrapper).getAttribute('title')).toContain('Open Tailscale WebUI');
        const globe = wrapper.find('a[title="Open Tailscale WebUI"]');
        expect(globe.exists()).toBe(true);
        expect(globe.attributes('href')).toBe('https://app.tailnet.ts.net/admin');
        expect(globe.attributes('rel')).toBe('noopener noreferrer');

        await openSubmenu(wrapper, 'Links');
        const menuLinks = wrapper.find('[role="menu"]').findAll('a').map((a) => ({ text: a.text().trim(), href: a.attributes('href') }));
        expect(menuLinks).toContainEqual({ text: 'Tailscale WebUI', href: 'https://app.tailnet.ts.net/admin' });
        expect(menuLinks).toContainEqual({ text: 'WebUI', href: 'http://192.168.1.10:8080/admin' });

        // With useTailscaleWebui off, primary icon + globe use local URL while kebab still exposes both
        settingsStore.useTailscaleWebui = false;
        await flushPromises();
        expect(iconEl(wrapper).getAttribute('href')).toBe('http://192.168.1.10:8080/admin');
        expect(iconEl(wrapper).getAttribute('title')).toContain('Open WebUI');
        expect(wrapper.find('a[title="Open WebUI"]').attributes('href')).toBe('http://192.168.1.10:8080/admin');
        const updatedLinks = wrapper.find('[role="menu"]').findAll('a').map((a) => ({ text: a.text().trim(), href: a.attributes('href') }));
        expect(updatedLinks).toContainEqual({ text: 'Tailscale WebUI', href: 'https://app.tailnet.ts.net/admin' });
        expect(updatedLinks).toContainEqual({ text: 'WebUI', href: 'http://192.168.1.10:8080/admin' });
      });
    }

    it('shows stopped disabled tooltip and hides kebab WebUI links on a stopped Serve container', async () => {
      const pinia = createPinia();
      setActivePinia(pinia);
      const settingsStore = useSettingsStore(pinia);
      settingsStore.useTailscaleWebui = true;

      const wrapper = mount(ContainerCard, {
        props: {
          container: makeContainer({
            name: 'grafana',
            webui: 'http://[IP]:[PORT:80]/admin',
            state: 'exited',
            status: 'Exited (0) 1 hour ago',
            labels: { 'net.unraid.docker.tailscale.webui': 'https://[hostname][magicdns]/admin' },
            tailscale: { dnsName: 'grafana.tailnet.ts.net', magicDnsEnabled: true, online: false },
          }),
          view: 'grid',
        },
        global: { plugins: [pinia], stubs: { Teleport: true } },
      });

      expect(iconEl(wrapper).tagName).toBe('SPAN');
      expect(wrapper.find('span[title="grafana is not running, so its WebUI is unavailable."]').exists()).toBe(true);
      const labels = await allMenuLabels(wrapper);
      expect(labels).not.toContain('Tailscale WebUI');
      expect(labels).not.toContain('WebUI');
    });
  });

  describe('expand click target (grid view)', () => {
    const isExpanded = (w: ReturnType<typeof mountCard>) => w.text().includes('Resource Usage');

    it('expands when the title header is clicked, not just the chevron row', async () => {
      const wrapper = mountCard();
      expect(isExpanded(wrapper)).toBe(false);

      const title = wrapper.find('h3');
      expect(title.text()).toBe('test-container');
      await title.trigger('click');

      expect(isExpanded(wrapper)).toBe(true);
    });

    it('does not expand when a footer action button is clicked', async () => {
      const wrapper = mountCard({ state: 'running' });

      const restart = wrapper.findAll('button').find((b) => b.attributes('title') === 'Stop')!;
      expect(restart).toBeTruthy();
      await restart.trigger('click');

      expect(isExpanded(wrapper)).toBe(false);
    });
  });

  it('clicking kebab button opens the menu (grid view)', async () => {
    const wrapper = mountCard();
    const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
    expect(kebab).toBeTruthy();
    await kebab.trigger('click');
    expect(wrapper.findAll('.kebab-menu-item').length).toBeGreaterThan(0);
  });

  it('groups the menu into Actions, Autostart, Links, and Options', async () => {
    const wrapper = mountCard({ state: 'running', managed: 'dockerman' });
    await openKebab(wrapper);
    expect(wrapper.findAll('button[aria-haspopup="menu"]').map((el) => el.text().trim()))
      .toEqual(['Actions', 'Autostart', 'Links', 'Options']);
  });

  it('shows Apply Update at the top level when an update is available', async () => {
    const wrapper = mountCard({ state: 'running', managed: 'dockerman', image: 'nginx:latest' });
    const settings = useSettingsStore();
    settings.loaded = true;
    settings.enableUpdateChecks = true;
    useUpdatesStore().updates = { 'nginx:latest': { update_available: true } } as never;
    await wrapper.vm.$nextTick();
    await openKebab(wrapper);
    expect(wrapper.findAll('.kebab-menu-item')[0].text().trim()).toBe('Apply Update');
  });

  it('sorts each submenu alphabetically', async () => {
    const wrapper = mountCard({ state: 'running', managed: 'dockerman' });
    await openSubmenu(wrapper, 'Actions');
    const actions = wrapper.find('[role="menu"]').findAll('.kebab-menu-item').map((el) => el.text().trim());
    expect(actions).toEqual([...actions].sort((a, b) => a.localeCompare(b)));
    expect(actions).toContain('Console');
  });

  it('shows relevant menu items for a running dockerman container', async () => {
    const wrapper = mountCard({ state: 'running', managed: 'dockerman' });
    const labels = await allMenuLabels(wrapper);
    // Running dockerman container should have Edit, Console, Logs, and Project at minimum
    expect(labels).toContain('Edit');
    expect(labels).toContain('Console');
    expect(labels).toContain('Logs');
  });

  it('shows fewer menu items for exited container', async () => {
    const wrapper = mountCard({ state: 'exited', managed: 'dockerman' });
    const labels = await allMenuLabels(wrapper);
    // Exited container should still have Edit but not Console
    expect(labels).toContain('Edit');
    expect(labels).not.toContain('Console');
  });

  it('clicking outside closes the menu', async () => {
    const wrapper = mountCard();
    const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
    await kebab.trigger('click');
    expect(wrapper.findAll('.kebab-menu-item').length).toBeGreaterThan(0);

    // Simulate click outside
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await wrapper.vm.$nextTick();

    expect(wrapper.findAll('.kebab-menu-item').length).toBe(0);
  });

  describe('folder picker in the kebab menu', () => {
    function folder(id: number, name: string, containerNames: string[] = []): Folder {
      return makeFolder(containerNames, { id, name, position: id });
    }

    function mountWithFolders(folders: Folder[], container: Partial<Container> = {}) {
      const pinia = createPinia();
      setActivePinia(pinia);
      useFolderStore().folders = folders;
      return mount(ContainerCard, {
        props: { container: makeContainer(container), view: 'grid' as const },
        global: { plugins: [pinia], stubs: { Teleport: true } },
      });
    }

    const openMenu = (wrapper: ReturnType<typeof mountWithFolders>) => openSubmenu(wrapper, 'Options');

    function menuLabels(wrapper: ReturnType<typeof mountWithFolders>) {
      return wrapper.findAll('.kebab-menu-item').map((el) => el.text().trim());
    }

    let fetchSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify({ success: true, folder: folder(2, 'Web'), folders: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
    afterEach(() => {
      fetchSpy.mockRestore();
    });

    it('offers Add to Folder when the container is unfoldered and folders exist', async () => {
      const wrapper = mountWithFolders([folder(1, 'Media'), folder(2, 'Web')]);
      await openMenu(wrapper);
      const labels = menuLabels(wrapper);
      expect(labels).toContain('Add to Folder…');
      expect(labels).not.toContain('Move to Folder…');
    });

    it('hides the item when there is no folder to pick', async () => {
      const wrapper = mountWithFolders([]);
      await openMenu(wrapper);
      const labels = menuLabels(wrapper);
      expect(labels).not.toContain('Add to Folder…');
      expect(labels).not.toContain('Move to Folder…');
    });

    it('moves the container to the chosen folder through the same endpoint as drag and drop', async () => {
      const wrapper = mountWithFolders([folder(1, 'Media', ['web']), folder(2, 'Web')], { name: 'web' });
      await openMenu(wrapper);
      const labels = menuLabels(wrapper);
      expect(labels).toContain('Move to Folder…');

      const item = wrapper.findAll('.kebab-menu-item').find((el) => el.text().trim() === 'Move to Folder…')!;
      await item.trigger('click');
      await flushPromises();

      // Current folder is excluded; the remaining real folder is first, "No folder" last.
      const select = wrapper.find('select');
      expect(select.findAll('option').map((o) => o.text())).toEqual(['Web', 'No folder']);

      await select.setValue('2');
      const confirm = wrapper.findAll('button').find((b) => b.text() === 'Move')!;
      await confirm.trigger('click');
      await flushPromises();

      expect(fetchedUrls(fetchSpy).some((u) => u.includes('folders.php?id=2&action=add_container'))).toBe(true);
    });

    it('removes the container from its folder when No folder is picked', async () => {
      const wrapper = mountWithFolders([folder(1, 'Media', ['web'])], { name: 'web' });
      await openMenu(wrapper);
      const item = wrapper.findAll('.kebab-menu-item').find((el) => el.text().trim() === 'Move to Folder…')!;
      await item.trigger('click');
      await flushPromises();

      await wrapper.find('select').setValue('');
      await wrapper.findAll('button').find((b) => b.text() === 'Move')!.trigger('click');
      await flushPromises();

      expect(fetchedUrls(fetchSpy).some((u) => u.includes('action=remove_container'))).toBe(true);
    });
  });

  describe('z-index stacking', () => {
    it('grid view card does not have z-50 when menu is closed', () => {
      const wrapper = mountCard({}, { view: 'grid' });
      const card = wrapper.find('.container-card-enter');
      expect(card.classes()).not.toContain('z-50');
    });

    it('grid view card gains z-50 when menu is open to elevate above siblings', async () => {
      const wrapper = mountCard({}, { view: 'grid' });
      const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
      await kebab.trigger('click');
      const card = wrapper.find('.container-card-enter');
      expect(card.classes()).toContain('z-50');
    });

    it('list view card gains z-50 when menu is open to elevate above siblings', async () => {
      const wrapper = mountCard({}, { view: 'list' });
      const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
      await kebab.trigger('click');
      const card = wrapper.find('.container-card-enter');
      expect(card.classes()).toContain('z-50');
    });

    it('grid view card loses z-50 when menu closes', async () => {
      const wrapper = mountCard({}, { view: 'grid' });
      const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
      await kebab.trigger('click');
      expect(wrapper.find('.container-card-enter').classes()).toContain('z-50');

      // Close via click outside
      document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await wrapper.vm.$nextTick();
      expect(wrapper.find('.container-card-enter').classes()).not.toContain('z-50');
    });

    it('grid view kebab dropdown uses z-[100]', async () => {
      const wrapper = mountCard({}, { view: 'grid' });
      const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
      await kebab.trigger('click');

      const dropdown = wrapper.findAll('div').find((d) =>
        d.classes().some((c) => c.includes('z-[100]')) && d.classes().includes('absolute')
      );
      expect(dropdown).toBeTruthy();
    });

    it('list view kebab dropdown uses z-[100]', async () => {
      const wrapper = mountCard({}, { view: 'list' });
      const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
      await kebab.trigger('click');

      const dropdown = wrapper.findAll('div').find((d) =>
        d.classes().some((c) => c.includes('z-[100]')) && d.classes().includes('absolute')
      );
      expect(dropdown).toBeTruthy();
    });
  });

  it('menu works in list view', async () => {
    const wrapper = mountCard({}, { view: 'list' });
    const kebab = wrapper.findAll('button').find((b) => b.attributes('title') === 'More actions')!;
    expect(kebab).toBeTruthy();
    await kebab.trigger('click');
    expect(wrapper.findAll('.kebab-menu-item').length).toBeGreaterThan(0);
  });

  it('list view row does not use overflow-hidden so dropdown is not clipped', () => {
    const wrapper = mountCard({}, { view: 'list' });
    const row = wrapper.find('.container-row');
    expect(row.classes()).not.toContain('overflow-hidden');
  });

  describe('action loading states', () => {
    it('shows spinner and status text when actionInProgress is set (grid)', () => {
      const wrapper = mountCard({}, { actionInProgress: 'stop' });
      expect(wrapper.find('.animate-spin').exists()).toBe(true);
      expect(wrapper.text()).toContain('Stopping...');
    });

    it('shows spinner and status text when actionInProgress is set (list)', () => {
      const wrapper = mountCard({}, { actionInProgress: 'restart', view: 'list' });
      expect(wrapper.find('.animate-spin').exists()).toBe(true);
      expect(wrapper.text()).toContain('Restarting...');
    });

    it('hides action buttons when actionInProgress is set (grid)', () => {
      const wrapper = mountCard({ state: 'running' }, { actionInProgress: 'stop' });
      const stopBtn = wrapper.findAll('button').find((b) => b.attributes('title') === 'Stop');
      expect(stopBtn).toBeUndefined();
    });

    it('hides action buttons when actionInProgress is set (list)', () => {
      const wrapper = mountCard({ state: 'running' }, { actionInProgress: 'stop', view: 'list' });
      const stopBtn = wrapper.findAll('button').find((b) => b.attributes('title') === 'Stop');
      expect(stopBtn).toBeUndefined();
    });

    it('shows action buttons when actionInProgress is null', () => {
      const wrapper = mountCard({ state: 'running' }, { actionInProgress: null });
      const stopBtn = wrapper.findAll('button').find((b) => b.attributes('title') === 'Stop');
      expect(stopBtn).toBeTruthy();
    });

    it('displays correct text for each action type', () => {
      const actions = [
        { action: 'start', text: 'Starting...' },
        { action: 'resume', text: 'Resuming...' },
        { action: 'stop', text: 'Stopping...' },
        { action: 'restart', text: 'Restarting...' },
        { action: 'remove', text: 'Removing...' },
      ];
      for (const { action, text } of actions) {
        const wrapper = mountCard({}, { actionInProgress: action });
        expect(wrapper.text()).toContain(text);
      }
    });
  });

  describe('inline logs panel', () => {
    const MOCK_LOGS = '2026-02-28T10:00:00Z [info] server started\n2026-02-28T10:01:00Z [info] ready';

    const FAKE_STATS = {
      cpuPercent: 5,
      memoryUsage: 1024 * 1024 * 100,
      memoryLimit: 1024 * 1024 * 1024,
      memoryPercent: 10,
      blockRead: 0,
      blockWrite: 0,
      netRx: 0,
      netTx: 0,
      pids: 4,
      restartCount: 0,
      startedAt: new Date().toISOString(),
      imageSize: 1024 * 1024 * 200,
      logSize: 1024 * 50,
    };

    /**
     * Mount a card that shares a single pinia with the test so we can
     * pre-configure settings and stats stores before the component reads them.
     */
    function mountCardWithSharedPinia(
      container: Partial<Container>,
      props: Record<string, unknown>,
      opts: { enableLogs?: boolean; seedStatsId?: string } = {},
    ) {
      const pinia = createPinia();
      setActivePinia(pinia);

      // Configure stores on the shared pinia BEFORE mounting
      const settingsStore = useSettingsStore();
      if (opts.enableLogs) {
        settingsStore.showInlineLogs = true;
      }

      if (opts.seedStatsId) {
        const statsStore = useStatsStore();
        statsStore.stats[opts.seedStatsId] = { ...FAKE_STATS };
        // Registering starts a real stats fetch after 50ms, and its empty
        // answer replaces the seeded stats. On a slow run that lands before
        // the assertions, so these layout tests register nothing.
        statsStore.registerVisible = vi.fn();
        statsStore.registerExpanded = vi.fn();
      }

      return mount(ContainerCard, {
        props: {
          container: makeContainer(container),
          view: 'grid' as const,
          ...props,
        },
        global: {
          plugins: [pinia],
          stubs: { Teleport: true },
        },
      });
    }

    /** Mount a list-view card, expand it, and optionally enable inline logs */
    async function mountExpandedListCard(
      opts: { enableLogs?: boolean; containerOverrides?: Partial<Container> } = {},
    ) {
      const { enableLogs = false, containerOverrides = {} } = opts;
      const containerId = containerOverrides.id ?? 'abc123';

      const wrapper = mountCardWithSharedPinia(
        { state: 'running', ...containerOverrides },
        { view: 'list' },
        { enableLogs, seedStatsId: containerId },
      );

      // Expand the card by clicking the row
      const row = wrapper.find('.container-row > div');
      await row.trigger('click');
      await flushPromises();

      return wrapper;
    }

    /** Count how many fetch calls targeted the logs endpoint */
    function logsCallCount() {
      return fetchedUrls(fetchSpy).filter((u) => u.includes('action=logs')).length;
    }

    /** Find the first fetch call targeting the logs endpoint */
    function findLogsCall() {
      return fetchSpy.mock.calls.find(
        (call: unknown[]) => {
          const input = call[0];
          const url = typeof input === 'string' ? input : (input as Request).url;
          return url.includes('action=logs');
        },
      );
    }

    let fetchSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      // Mock global fetch to return fake logs for the logs endpoint
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('action=logs')) {
          return new Response(JSON.stringify({ logs: MOCK_LOGS }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Return empty/error for other fetch calls (stats, etc.)
        return new Response(JSON.stringify({}), { status: 200 });
      });
    });

    afterEach(() => {
      fetchSpy.mockRestore();
    });

    it('does not show log panel when showInlineLogs setting is off', async () => {
      const wrapper = await mountExpandedListCard({ enableLogs: false });

      expect(wrapper.text()).toContain('Resource Usage');
      expect(wrapper.text()).not.toContain('Loading logs...');
      // No "Logs" label in the stats section (the kebab menu "Logs" item is separate)
      const logsHeaders = wrapper.findAll('p').filter((p) => p.text() === 'Logs');
      expect(logsHeaders.length).toBe(0);
    });

    /** Mount a grid-view card and expand it, optionally enabling inline logs */
    async function mountExpandedGridCard(enableLogs: boolean) {
      const wrapper = mountCardWithSharedPinia(
        { state: 'running' },
        { view: 'grid' },
        { enableLogs, seedStatsId: 'abc123' },
      );
      await wrapper.find('.cursor-pointer').trigger('click');
      await flushPromises();
      return wrapper;
    }

    it('shows the log panel in grid view when the setting is on', async () => {
      const wrapper = await mountExpandedGridCard(true);

      expect(logsCallCount()).toBeGreaterThan(0);
      expect(wrapper.text()).toContain('server started');
      const refreshBtn = wrapper.findAll('button').find((b) => b.attributes('title') === 'Refresh logs');
      expect(refreshBtn).toBeDefined();
    });

    it('does not show the log panel in grid view when the setting is off', async () => {
      const wrapper = await mountExpandedGridCard(false);

      expect(logsCallCount()).toBe(0);
      const refreshBtn = wrapper.findAll('button').find((b) => b.attributes('title') === 'Refresh logs');
      expect(refreshBtn).toBeUndefined();
    });

    it('shows log panel with fetched logs when setting is on in list view', async () => {
      const wrapper = await mountExpandedListCard({ enableLogs: true });

      // The logs endpoint should have been called
      expect(logsCallCount()).toBeGreaterThan(0);

      // The log content should be rendered
      expect(wrapper.text()).toContain('server started');
      expect(wrapper.text()).toContain('ready');
    });

    it('surfaces the API error instead of the empty-state text', async () => {
      // Docker refuses to serve logs (e.g. --log-driver=none): the API answers
      // 200 with an explicit reason, which must not look like "container is quiet".
      fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('action=logs')) {
          return new Response(
            JSON.stringify({
              logs: '',
              error: true,
              message: "Docker API HTTP 400 — this container's logging driver may not support reading logs",
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });

      const wrapper = await mountExpandedListCard({ enableLogs: true });

      expect(wrapper.text()).toContain('logging driver may not support reading logs');
      expect(wrapper.text()).not.toContain('No logs available.');
    });

    it('still shows the empty state when the container is simply quiet', async () => {
      fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('action=logs')) {
          return new Response(JSON.stringify({ logs: '' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });

      const wrapper = await mountExpandedListCard({ enableLogs: true });

      expect(wrapper.text()).toContain('No logs available.');
    });

    it('shows a "Logs" header label in the panel', async () => {
      const wrapper = await mountExpandedListCard({ enableLogs: true });

      const logsHeaders = wrapper.findAll('p').filter((p) => p.text() === 'Logs');
      expect(logsHeaders.length).toBe(1);
    });

    it('shows a refresh button that re-fetches logs', async () => {
      const wrapper = await mountExpandedListCard({ enableLogs: true });

      const refreshBtn = wrapper.findAll('button').find((b) => b.attributes('title') === 'Refresh logs');
      expect(refreshBtn).toBeTruthy();

      // Count fetch calls before clicking refresh
      const callsBefore = logsCallCount();

      await refreshBtn!.trigger('click');
      await flushPromises();

      expect(logsCallCount()).toBe(callsBefore + 1);
    });

    it('renders the same expanded detail layout in grid view as in list view', async () => {
      const findInfoRow = (w: ReturnType<typeof mount>) =>
        w.findAll('div').find((d) => d.classes().includes('md:grid-cols-2'));

      const listRow = findInfoRow(await mountExpandedListCard({ enableLogs: true }));

      const gridCard = mountCardWithSharedPinia(
        { state: 'running' },
        { view: 'grid' },
        { enableLogs: true, seedStatsId: 'abc123' },
      );
      await gridCard.find('.cursor-pointer').trigger('click');
      await flushPromises();
      const gridRow = findInfoRow(gridCard);

      expect(listRow).toBeTruthy();
      expect(gridRow).toBeTruthy();
      // Same info-row grid definition, and the same sections underneath.
      expect(gridRow!.classes()).toEqual(listRow!.classes());
      for (const section of ['Resource Usage', 'Block I/O', 'Net I/O', 'Uptime']) {
        expect(gridCard.text()).toContain(section);
      }
    });

    it('renders the logs panel as a full-width row, not a column beside the stats', async () => {
      const wrapper = await mountExpandedListCard({ enableLogs: true });

      // The log pane must not sit inside a multi-column grid — it owns its own row.
      const logPane = wrapper.findAll('div').find((d) => d.text().includes('server started') && d.classes().includes('font-mono'));
      expect(logPane).toBeTruthy();

      const splitGrid = wrapper.findAll('div').find((d) =>
        d.classes().includes('lg:grid-cols-2') && d.text().includes('server started'),
      );
      expect(splitGrid).toBeUndefined();
    });

    it('keeps the full-width stats row and two-column info row regardless of the inline logs setting', async () => {
      for (const enableLogs of [true, false]) {
        const wrapper = await mountExpandedListCard({ enableLogs });

        // Resource usage owns its own row — not a cell in a multi-column grid.
        const statsRow = wrapper.findAll('div').find((d) => d.text().startsWith('Resource Usage'));
        expect(statsRow).toBeTruthy();
        expect(statsRow!.classes().some((c) => c.startsWith('md:grid-cols'))).toBe(false);

        // Metadata sits to the left of the I/O counters in the info row below.
        const infoRow = wrapper.findAll('div').find((d) => d.classes().includes('md:grid-cols-2'));
        expect(infoRow).toBeTruthy();
        expect(infoRow!.text()).toContain('Block I/O');
        expect(infoRow!.text()).toContain('Image');
        expect(infoRow!.text()).toContain('Ports');
      }
    });

    it('shows the log panel for exited containers even with the setting off', async () => {
      const wrapper = mountCardWithSharedPinia(
        { state: 'exited' },
        { view: 'list' },
        { enableLogs: false },
      );

      // Expand
      const row = wrapper.find('.container-row > div');
      await row.trigger('click');
      await flushPromises();

      const refreshBtn = wrapper.findAll('button').find((b) => b.attributes('title') === 'Refresh logs');
      expect(refreshBtn).toBeDefined();
      expect(findLogsCall()?.[0]).toContain('tail=200');
    });

    it('passes container name in the logs fetch URL', async () => {
      await mountExpandedListCard({
        enableLogs: true,
        containerOverrides: { name: 'my-app' },
      });

      const logsCall = findLogsCall();
      expect(logsCall).toBeTruthy();
      const url = typeof logsCall![0] === 'string' ? logsCall![0] : (logsCall![0] as Request).url;
      expect(url).toContain('id=my-app');
      expect(url).toContain('tail=50');
    });

    it('shows "No logs available." when API returns empty logs', async () => {
      fetchSpy.mockRestore();
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('action=logs')) {
          return new Response(JSON.stringify({ logs: '' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });

      const wrapper = await mountExpandedListCard({ enableLogs: true });

      expect(wrapper.text()).toContain('No logs available.');
    });

    it('shows "Failed to load logs." when fetch throws', async () => {
      fetchSpy.mockRestore();
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('action=logs')) {
          throw new Error('network failure');
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });

      const wrapper = await mountExpandedListCard({ enableLogs: true });

      expect(wrapper.text()).toContain('Failed to load logs.');
    });

    describe('auto-refresh polling', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('auto-refreshes logs on interval when panel is open', async () => {
        const pinia = createPinia();
        setActivePinia(pinia);

        const settingsStore = useSettingsStore();
        settingsStore.showInlineLogs = true;
        settingsStore.logRefreshInterval = 10;

        const statsStore = useStatsStore();
        statsStore.stats['abc123'] = { ...FAKE_STATS };

        const wrapper = mount(ContainerCard, {
          props: {
            container: makeContainer({ state: 'running' }),
            view: 'list' as const,
          },
          global: {
            plugins: [pinia],
            stubs: { Teleport: true },
          },
        });

        // Expand
        const row = wrapper.find('.container-row > div');
        await row.trigger('click');
        await flushPromises();

        const callsAfterOpen = logsCallCount();
        expect(callsAfterOpen).toBeGreaterThanOrEqual(1);

        // Advance timer by 10 seconds
        vi.advanceTimersByTime(10000);
        await flushPromises();

        expect(logsCallCount()).toBeGreaterThan(callsAfterOpen);

        wrapper.unmount();
      });

      it('stops polling when panel is collapsed', async () => {
        const pinia = createPinia();
        setActivePinia(pinia);

        const settingsStore = useSettingsStore();
        settingsStore.showInlineLogs = true;
        settingsStore.logRefreshInterval = 5;

        const statsStore = useStatsStore();
        statsStore.stats['abc123'] = { ...FAKE_STATS };

        const wrapper = mount(ContainerCard, {
          props: {
            container: makeContainer({ state: 'running' }),
            view: 'list' as const,
          },
          global: {
            plugins: [pinia],
            stubs: { Teleport: true },
          },
        });

        // Expand
        const row = wrapper.find('.container-row > div');
        await row.trigger('click');
        await flushPromises();

        // Collapse
        await row.trigger('click');
        await flushPromises();

        const callsAfterCollapse = logsCallCount();

        // Advance timer — should NOT trigger more fetches
        vi.advanceTimersByTime(15000);
        await flushPromises();

        expect(logsCallCount()).toBe(callsAfterCollapse);

        wrapper.unmount();
      });

      it('does not poll when interval is 0 (disabled)', async () => {
        const pinia = createPinia();
        setActivePinia(pinia);

        const settingsStore = useSettingsStore();
        settingsStore.showInlineLogs = true;
        settingsStore.logRefreshInterval = 0;

        const statsStore = useStatsStore();
        statsStore.stats['abc123'] = { ...FAKE_STATS };

        const wrapper = mount(ContainerCard, {
          props: {
            container: makeContainer({ state: 'running' }),
            view: 'list' as const,
          },
          global: {
            plugins: [pinia],
            stubs: { Teleport: true },
          },
        });

        // Expand
        const row = wrapper.find('.container-row > div');
        await row.trigger('click');
        await flushPromises();

        // Initial fetch happens
        const callsAfterOpen = logsCallCount();
        expect(callsAfterOpen).toBeGreaterThanOrEqual(1);

        // Advance timer — no additional fetches
        vi.advanceTimersByTime(30000);
        await flushPromises();

        expect(logsCallCount()).toBe(callsAfterOpen);

        wrapper.unmount();
      });
    });

    describe('port conflicts in expanded details', () => {
      /** Seed the docker store with a running holder + the card's stopped container. */
      function mountConflictCard(view: 'grid' | 'list', cardConflicts = true) {
        const pinia = createPinia();
        setActivePinia(pinia);

        const docker = useDockerStore();
        docker.containers = [
          makeContainer({
            id: 'run-grafana', name: 'grafana', state: 'running',
            ports: [{ IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 3000, Type: 'tcp' }],
            hostPorts: [{ hostIp: '0.0.0.0', hostPort: 3000, containerPort: 3000, type: 'tcp' }],
          }),
          makeContainer({
            id: 'stop-grafana', name: 'grafana-canary', state: 'exited',
            ports: [{ IP: '', PrivatePort: 3000, Type: 'tcp' }],
            // When cardConflicts is false, bind a free host port instead.
            hostPorts: [{ hostIp: '0.0.0.0', hostPort: cardConflicts ? 3000 : 3001, containerPort: 3000, type: 'tcp' }],
          }),
        ];

        return mount(ContainerCard, {
          props: { container: docker.containers[1], view },
          global: { plugins: [pinia], stubs: { Teleport: true } },
        });
      }

      it('shows the conflicting port in red with holder names (grid view)', async () => {
        const wrapper = mountConflictCard('grid');
        // Expand via the summary row.
        await wrapper.find('.cursor-pointer').trigger('click');
        await flushPromises();

        const portLine = wrapper.findAll('p').find((p) => p.text().includes('3000/tcp'));
        expect(portLine).toBeTruthy();
        expect(portLine!.text()).toContain('conflicts with grafana');
        expect(portLine!.classes()).toContain('text-error');
      });

      it('shows the conflicting port in red with holder names (list view)', async () => {
        const wrapper = mountConflictCard('list');
        await wrapper.find('.container-row > div').trigger('click');
        await flushPromises();

        const portLine = wrapper.findAll('p').find((p) => p.text().includes('3000/tcp'));
        expect(portLine).toBeTruthy();
        expect(portLine!.text()).toContain('conflicts with grafana');
        expect(portLine!.classes()).toContain('text-error');
      });

      it('does not flag the port when there is no conflict', async () => {
        const wrapper = mountConflictCard('grid', false);
        await wrapper.find('.cursor-pointer').trigger('click');
        await flushPromises();

        const portLine = wrapper.findAll('p').find((p) => p.text().includes('3000/tcp'));
        expect(portLine).toBeTruthy();
        expect(portLine!.text()).not.toContain('conflicts with');
        expect(portLine!.classes()).not.toContain('text-error');
      });
    });
  });

  /**
   * Adopting hands the container to Unraid's own container manager, which
   * removes and recreates it. The entry must therefore appear on exactly the
   * containers that need it and on no others.
   */
  describe('Adopt into Unraid', () => {
    async function menuLabels(container: Partial<Container>) {
      const wrapper = mountCard(container);
      return await allMenuLabels(wrapper);
    }

    it('offers it for a container Unraid does not manage', async () => {
      expect(await menuLabels({ managed: null })).toContain('Adopt into Unraid');
    });

    it('hides it once the container is managed', async () => {
      expect(await menuLabels({ managed: 'dockerman' })).not.toContain('Adopt into Unraid');
    });

    it('hides it for a compose container', async () => {
      // Adopting one would detach it from its stack, and `docker compose up`
      // would then fight Unraid over the same container.
      const labels = await menuLabels({
        managed: null,
        labels: { 'com.docker.compose.project': 'db-stack' },
      });
      expect(labels).not.toContain('Adopt into Unraid');
    });

    it('offers it for a container managed by something else', async () => {
      expect(await menuLabels({ managed: 'portainer' })).toContain('Adopt into Unraid');
    });

    /**
     * The kebab entry alone was invisible in practice: on a typical box almost
     * every container is already managed, so the entry never appeared and read
     * as broken. The action row carries a button of its own.
     */
    describe('action row button', () => {
      function mountWithSettings(
        container: Partial<Container>,
        settings: { loaded?: boolean; enableAdopt?: boolean } = {},
        view: 'grid' | 'list' = 'grid',
      ) {
        const pinia = createPinia();
        setActivePinia(pinia);

        const settingsStore = useSettingsStore();
        if (settings.enableAdopt !== undefined) settingsStore.enableAdopt = settings.enableAdopt;
        if (settings.loaded !== undefined) settingsStore.loaded = settings.loaded;

        return mount(ContainerCard, {
          props: { container: makeContainer(container), view },
          global: { plugins: [pinia], stubs: { Teleport: true } },
        });
      }

      function adoptButton(wrapper: ReturnType<typeof mount>) {
        return wrapper
          .findAll('button')
          .find((b) => (b.attributes('title') ?? '').startsWith('Adopt into Unraid'));
      }

      for (const view of ['grid', 'list'] as const) {
        it(`shows the button for an unmanaged container (${view})`, () => {
          expect(adoptButton(mountWithSettings({ managed: null }, {}, view))).toBeTruthy();
        });

        it(`hides the button once Unraid manages the container (${view})`, () => {
          expect(adoptButton(mountWithSettings({ managed: 'dockerman' }, {}, view))).toBeFalsy();
        });
      }

      it('hides the button for a compose container', () => {
        const wrapper = mountWithSettings({
          managed: null,
          labels: { 'com.docker.compose.project': 'db-stack' },
        });
        expect(adoptButton(wrapper)).toBeFalsy();
      });

      it('hides the button when adoption is turned off in settings', () => {
        const wrapper = mountWithSettings({ managed: null }, { loaded: true, enableAdopt: false });
        expect(adoptButton(wrapper)).toBeFalsy();
      });

      it('shows the button before settings arrive, because the setting defaults on', () => {
        // Otherwise the action row reflows a moment after the page settles.
        const wrapper = mountWithSettings({ managed: null }, { loaded: false, enableAdopt: false });
        expect(adoptButton(wrapper)).toBeTruthy();
      });

      it('drops the kebab entry when adoption is turned off', async () => {
        const wrapper = mountWithSettings({ managed: null }, { loaded: true, enableAdopt: false });
        const labels = await allMenuLabels(wrapper);
        expect(labels).not.toContain('Adopt into Unraid');
      });
    });
  });

  /**
   * Hiding an Unraid-only action made an unadopted container look identical to
   * a broken one. The entries stay, greyed out, and say why.
   */
  describe('Unraid-only actions on an unadopted container', () => {
    function mountCard(container: Partial<Container>, enableAdopt = true) {
      const pinia = createPinia();
      setActivePinia(pinia);

      const settingsStore = useSettingsStore();
      settingsStore.enableAdopt = enableAdopt;
      settingsStore.loaded = true;

      return mount(ContainerCard, {
        props: { container: makeContainer(container), view: 'grid' as const },
        global: { plugins: [pinia], stubs: { Teleport: true } },
      });
    }

    function findEntry(wrapper: ReturnType<typeof mountCard>, label: string) {
      return wrapper.findAll('.kebab-menu-item').find((el) => el.text().trim().startsWith(label));
    }

    // Edit is a top quick action when it can run (a template or a compose
    // file), and sits under Actions, disabled, when it cannot.
    async function findEditEntry(wrapper: ReturnType<typeof mountCard>) {
      await openKebab(wrapper);
      if (!findEntry(wrapper, 'Edit')) await openSubmenu(wrapper, 'Actions');
      return findEntry(wrapper, 'Edit');
    }

    // Most tests here only need the entry. A test that also asserts on the
    // emitted event mounts through mountCard directly, so the setup stays in
    // one place rather than drifting between two copies.
    async function menuEntry(container: Partial<Container>, label: string, enableAdopt = true) {
      const wrapper = mountCard(container, enableAdopt);

      if (label === 'Edit') return findEditEntry(wrapper);
      await openSubmenu(wrapper, 'Autostart');
      return findEntry(wrapper, label);
    }

    for (const label of ['Edit', 'Enable Autostart', 'Autostart Delay']) {
      it(`keeps ${label} visible but disabled, and points at adoption`, async () => {
        const entry = await menuEntry({ managed: null }, label);

        expect(entry).toBeTruthy();
        expect(entry!.attributes('disabled')).toBeDefined();
        expect(entry!.attributes('title')).toContain('Adopt into Unraid');
      });
    }

    it('opens the stack file instead of adoption for a compose container', async () => {
      // Unraid writes no XML template for a compose container, so there is
      // nothing for the usual Edit link to open. The compose file is what
      // defines it, so Edit stays live and opens that instead.
      const entry = await menuEntry(
        { managed: null, labels: { 'com.docker.compose.project': 'db-stack' } },
        'Edit',
      );

      expect(entry!.attributes('disabled')).toBeUndefined();
      expect(entry!.attributes('href')).toBeUndefined();
      expect(entry!.attributes('title')).toContain('db-stack');
      expect(entry!.attributes('title')).not.toContain('Adopt into Unraid');
    });

    it('asks for the stack file by name when Edit is clicked on a compose container', async () => {
      const wrapper = mountCard({
        managed: null,
        labels: { 'com.docker.compose.project': 'db-stack' },
      });

      await (await findEditEntry(wrapper))!.trigger('click');

      // The project name, not the container name: the editor is keyed by stack.
      expect(wrapper.emitted('edit-compose')).toEqual([['db-stack']]);
    });

    it('points at the settings page when adoption is turned off', async () => {
      const entry = await menuEntry({ managed: null }, 'Edit', false);

      expect(entry!.attributes('title')).toContain('Settings > Docker Folders');
    });

    it('still hides Autostart Delay on a managed container that has autostart off', async () => {
      // The entry is `!isManaged || autostart`. This is the branch a future edit
      // to that expression would break without any other test noticing.
      const entry = await menuEntry({ managed: 'dockerman', autostart: false }, 'Autostart Delay');

      expect(entry).toBeFalsy();
    });

    it('leaves Edit live for a managed container', async () => {
      const entry = await menuEntry({ managed: 'dockerman', name: 'jellyfin' }, 'Edit');

      expect(entry!.attributes('disabled')).toBeUndefined();
      expect(entry!.attributes('href')).toContain('my-jellyfin.xml');
    });

    it('keeps the Unraid template when a container somehow has both', async () => {
      // Adoption refuses compose containers, so the plugin cannot produce this.
      // If one turns up anyway, the template Unraid wrote is the thing Unraid
      // can actually open, so Edit keeps pointing at it.
      const entry = await menuEntry(
        {
          managed: 'dockerman',
          name: 'jellyfin',
          labels: { 'com.docker.compose.project': 'db-stack' },
        },
        'Edit',
      );

      expect(entry!.attributes('href')).toContain('my-jellyfin.xml');
    });
  });

  describe('paused container', () => {
    it.each(['grid', 'list'] as const)('shows a single Resume action and hides Start/Stop/Restart/Remove (%s)', (view) => {
      const wrapper = mountCard({ state: 'paused' }, { view });
      const titles = wrapper.findAll('button').map((b) => b.attributes('title'));
      expect(titles).toContain('Resume');
      expect(titles).not.toContain('Start');
      expect(titles).not.toContain('Stop');
      expect(titles).not.toContain('Restart');
      expect(titles).not.toContain('Remove');
    });

    it('emits resume when the Resume button is clicked', async () => {
      const wrapper = mountCard({ state: 'paused', id: 'paused-1' });
      const resumeBtn = wrapper.findAll('button').find((b) => b.attributes('title') === 'Resume')!;
      await resumeBtn.trigger('click');
      expect(wrapper.emitted('resume')).toEqual([['paused-1']]);
    });

    it('gives the icon a warning halo with a Paused tooltip', () => {
      const wrapper = mountCard({ state: 'paused' });
      const icon = wrapper.find('img').element.parentElement!;
      expect(icon.className.split(' ')).toContain('status-halo-warning');
      expect(icon.getAttribute('title')).toBe('Paused');
    });
  });

  describe('Force Update', () => {
    it('shows Force Update in the kebab menu when there is no update available', async () => {
      const wrapper = mountCard();
      const labels = await allMenuLabels(wrapper);
      expect(labels).toContain('Force Update');
    });

    it('hides Force Update when an update is already available', async () => {
      // Configure the stores on a shared pinia BEFORE mounting, mirroring the
      // pattern in the "inline logs panel" tests above — mutating a store
      // fetched after mountCard() would touch a different pinia instance.
      const pinia = createPinia();
      setActivePinia(pinia);
      const settingsStore = useSettingsStore();
      settingsStore.enableUpdateChecks = true;
      const updatesStore = useUpdatesStore();
      updatesStore.updates = {
        'nginx:latest': {
          image: 'nginx:latest',
          local_digest: 'a',
          remote_digest: 'b',
          update_available: true,
          checked_at: 0,
          error: null,
          source_url: null,
          source_repo: null,
          release: null,
        },
      };

      const wrapper = mount(ContainerCard, {
        props: { container: makeContainer({ image: 'nginx:latest' }), view: 'grid' as const },
        global: { plugins: [pinia], stubs: { Teleport: true } },
      });

      const labels = await allMenuLabels(wrapper);
      expect(labels).not.toContain('Force Update');
    });

    it('hides Force Update for a compose-labelled container', async () => {
      const wrapper = mountCard({ labels: { 'com.docker.compose.project': 'db-stack' } });
      const labels = await allMenuLabels(wrapper);
      expect(labels).not.toContain('Force Update');
    });

    it('confirming Force Update emits pull with force: true and the container id', async () => {
      const wrapper = mountCard({ id: 'force-1', name: 'my-app', image: 'nginx:latest', managed: 'dockerman' });
      await openSubmenu(wrapper, 'Actions');      const item = wrapper.findAll('.kebab-menu-item').find((el) => el.text().trim() === 'Force Update')!;
      await item.trigger('click');
      await wrapper.vm.$nextTick();

      const confirmBtn = wrapper.findAll('button').find((b) => b.text() === 'Force Update')!;
      await confirmBtn.trigger('click');

      expect(wrapper.emitted('pull')).toEqual([
        [{ image: 'nginx:latest', name: 'my-app', managed: 'dockerman', id: 'force-1', force: true }],
      ]);
    });
  });

  describe('pulled image not applied', () => {
    it('shows Not Applied when the container runs an older image than its tag', () => {
      const wrapper = mountCard({ imageOutdated: true });
      expect(wrapper.text()).toContain('Not Applied');
    });

    it('shows nothing when the container runs the image its tag names', () => {
      const wrapper = mountCard({ imageOutdated: false });
      expect(wrapper.text()).not.toContain('Not Applied');
    });

    it('confirming Apply Update recreates the container without pulling', async () => {
      const wrapper = mountCard({ id: 'stale-1', name: 'my-app', image: 'nginx:latest', managed: null, imageOutdated: true });
      await openKebab(wrapper);
      const item = wrapper.findAll('.kebab-menu-item').find((el) => el.text().trim() === 'Apply Update')!;
      await item.trigger('click');
      await wrapper.vm.$nextTick();

      const confirmBtn = wrapper.findAll('button').find((b) => b.text() === 'Recreate')!;
      await confirmBtn.trigger('click');

      expect(wrapper.emitted('pull')).toEqual([
        [{ image: 'nginx:latest', name: 'my-app', managed: null, id: 'stale-1', recreateOnly: true }],
      ]);
    });

    it('offers no Apply Update for a compose container, whose stack owns the recreate', async () => {
      const wrapper = mountCard({ imageOutdated: true, labels: { 'com.docker.compose.project': 'db-stack' } });
      expect(wrapper.text()).toContain('Not Applied');
      await openKebab(wrapper);
      const labels = wrapper.findAll('.kebab-menu-item').map((el) => el.text().trim());
      expect(labels).not.toContain('Apply Update');
    });
  });

  describe('security badge', () => {
    /** The shield button, found by the aria-label it carries. */
    const badge = (wrapper: CardWrapper) =>
      wrapper.findAll('button').find((b) => /security finding/.test(b.attributes('aria-label') ?? ''));

    /** The pill inside it, which is where the styling lives. */
    const pill = (wrapper: CardWrapper) => badge(wrapper)!.find('span');

    it('is absent when nothing is flagged', () => {
      expect(badge(mountCard())).toBeUndefined();
    });

    it('shows the finding count and turns red for a critical finding', () => {
      const wrapper = mountCard({ privileged: true, capAdd: ['NET_ADMIN'] });
      const el = badge(wrapper)!;
      expect(el.text()).toBe('2');
      expect(el.find('svg').exists()).toBe(true);
      expect(pill(wrapper).classes()).toContain('text-error');
      expect(el.attributes('title')).toContain('Runs in privileged mode');
      expect(el.attributes('aria-label')).toBe('2 security findings on test-container');
    });

    it('stays amber when every finding is a warning', () => {
      const wrapper = mountCard({ capAdd: ['NET_ADMIN'] });
      expect(pill(wrapper).classes()).toContain('text-warning');
      expect(pill(wrapper).classes()).not.toContain('text-error');
    });

    it('clicking it emits security with the container id', async () => {
      const wrapper = mountCard({ id: 'badge-1', privileged: true });
      await badge(wrapper)!.trigger('click');
      expect(wrapper.emitted('security')).toEqual([['badge-1']]);
    });

    it('clicking it does not expand the card', async () => {
      const wrapper = mountCard({ privileged: true });
      await badge(wrapper)!.trigger('click');
      expect(wrapper.classes()).not.toContain('col-span-full');
    });

    it('is absent on a stopped container', () => {
      expect(badge(mountCard({ state: 'exited', privileged: true }))).toBeUndefined();
    });

    it('is absent when the setting is off', () => {
      const pinia = createPinia();
      setActivePinia(pinia);
      useSettingsStore().enableSecurityAdvisor = false;

      const wrapper = mount(ContainerCard, {
        props: { container: makeContainer({ privileged: true }), view: 'grid' as const },
        global: { plugins: [pinia], stubs: { Teleport: true } },
      });
      expect(badge(wrapper)).toBeUndefined();
    });

    // The grid and list branches carry their own copy of the badge markup, the
    // way the port-conflict pill already does. Covering both keeps one from
    // losing the badge while the other keeps it.
    it('renders the same badge in list view', async () => {
      const wrapper = mountCard({ id: 'badge-2', privileged: true }, { view: 'list' as const });
      const el = badge(wrapper)!;
      expect(el.text()).toBe('1');
      expect(pill(wrapper).classes()).toContain('text-error');
      await el.trigger('click');
      expect(wrapper.emitted('security')).toEqual([['badge-2']]);
    });

    it('the kebab entry emits security with the container id', async () => {
      const wrapper = mountCard({ id: 'sec-1', privileged: true });
      await openSubmenu(wrapper, 'Options');
      const item = wrapper
        .findAll('.kebab-menu-item')
        .find((el) => el.text().trim() === 'Security Findings (1)')!;
      await item.trigger('click');

      expect(wrapper.emitted('security')).toEqual([['sec-1']]);
    });
  });

});

describe('ContainerCard – failed action', () => {
  const REASON = 'Could not start container: endpoint with name web already exists in network bridge';

  for (const view of ['grid', 'list'] as const) {
    it(`shows Docker's reason in the ${view} view, and dismisses it on click`, async () => {
      const wrapper = mountCard({ name: 'web', state: 'exited' }, { view });
      const docker = useDockerStore();
      docker.actionFailures.set('web', { action: 'start', error: REASON, state: 'exited' });
      await flushPromises();

      const line = wrapper.findAll('button').find((b) => b.text() === REASON);
      expect(line).toBeTruthy();
      await line!.trigger('click');
      expect(docker.actionFailures.has('web')).toBe(false);
    });
  }
});

describe('ContainerCard – crashed', () => {
  for (const view of ['grid', 'list'] as const) {
    it(`colors a crash's status line as an error in the ${view} view`, () => {
      const wrapper = mountCard({ state: 'exited', status: 'Exited (1) 12 hours ago' }, { view });
      const line = wrapper.findAll('span').find((s) => s.text() === 'Exited (1) 12 hours ago');
      expect(line?.classes()).toContain('text-error');
      expect(line?.attributes('title')).toBe('Crashed (exit code 1)');
    });
  }

  it('leaves a stopped container\'s status line alone', () => {
    const wrapper = mountCard({ state: 'exited', status: 'Exited (0) 2 days ago' });
    const line = wrapper.findAll('span').find((s) => s.text() === 'Exited (0) 2 days ago');
    expect(line?.classes()).not.toContain('text-error');
  });
});

describe('ContainerCard remove dialog and schedules (#62)', () => {
  async function openRemove(count: number) {
    const wrapper = mountCard({ state: 'exited', name: 'test-app' });
    const schedules = useScheduleStore();
    schedules.schedules = Array.from({ length: count }, (_, i) => makeSchedule({ id: i + 1, target_id: 'test-app' }))
      .concat([makeSchedule({ id: 99, target_id: 'other' }), makeSchedule({ id: 98, target_type: 'stack', target_id: 'test-app' })]);
    await wrapper.findAll('button[title="Remove"]')[0]!.trigger('click');
    return wrapper;
  }

  it('offers "Also delete N schedules" only when the container has schedules', async () => {
    const setup = createPinia();
    setActivePinia(setup);
    const some = await openRemove(2);
    expect(some.findComponent(ConfirmModal).props('secondCheckboxLabel')).toBe('Also delete 2 schedules');

    setActivePinia(createPinia());
    const one = await openRemove(1);
    expect(one.findComponent(ConfirmModal).props('secondCheckboxLabel')).toBe('Also delete 1 schedule');

    setActivePinia(createPinia());
    const none = await openRemove(0);
    expect(none.findComponent(ConfirmModal).props('secondCheckboxLabel')).toBeUndefined();
  });

  it('emits remove with the schedule flag from the dialog', async () => {
    const wrapper = await openRemove(2);
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, true);
    expect(wrapper.emitted('remove')![0]).toEqual([expect.any(String), false, true]);
  });
});
