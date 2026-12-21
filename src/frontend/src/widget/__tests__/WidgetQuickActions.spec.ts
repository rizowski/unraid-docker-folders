import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import WidgetContainerRow from '../WidgetContainerRow.vue';
import WidgetSettingsPanel from '../WidgetSettings.vue';
import { DEFAULT_WIDGET_SETTINGS } from '../widgetSettings';
import { useDockerStore } from '@/stores/docker';
import { makeContainer } from '@/test/fixtures';
import * as display from '@/utils/containerDisplay';
import { QUICK_ACTION_CHOSEN_KEY, QUICK_ACTION_USAGE_KEY, recordQuickAction } from '@/utils/quickActions';

// Rows share one media query listener; unmounting releases it between tests.
const mounted: { unmount: () => void }[] = [];
afterEach(() => mounted.splice(0).forEach((w) => w.unmount()));

function mountRow(overrides = {}, narrow = false, rowProps = {}) {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: narrow,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  const pinia = createPinia();
  setActivePinia(pinia);
  const docker = useDockerStore();
  docker.stopContainer = vi.fn(async () => true);
  docker.startContainer = vi.fn(async () => true);
  docker.restartContainer = vi.fn(async () => true);
  const wrapper = mount(WidgetContainerRow, {
    global: { plugins: [pinia] },
    props: {
      container: makeContainer({ id: 'c1', name: 'app', managed: 'dockerman', ...overrides }),
      distinguishHealthy: false,
      showIcon: false,
      showWebui: false,
      showStats: false,
      showTags: false,
      failedSchedules: [],
      ...rowProps,
    },
  });
  mounted.push(wrapper);
  return { wrapper, docker };
}

const labels = (w: ReturnType<typeof mountRow>['wrapper']) =>
  w.findAll('[data-quick-action]').map((b) => b.attributes('title'));

async function confirm(w: ReturnType<typeof mountRow>['wrapper'], label: string) {
  await w.findAll('[role="alertdialog"] button').find((b) => b.text() === label)!.trigger('click');
  await flushPromises();
}

const usage = () => JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY) ?? '{}');

function reset() {
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
}

describe('widget row quick actions', () => {
  beforeEach(reset);

  const choose = (ids: string[]) => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, JSON.stringify(ids));
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  };

  it('first use shows Edit, Stop and Logs', () => {
    const { wrapper } = mountRow();
    expect(labels(wrapper)).toEqual(['Edit', 'Stop', 'Logs']);
  });

  it('shows Start on a stopped container', () => {
    const { wrapper } = mountRow({ state: 'exited' });
    expect(labels(wrapper)).toEqual(['Edit', 'Start', 'Logs']);
  });

  it('follows the usage counts shared with the Folders tab, without moving the other slots', async () => {
    recordQuickAction('console');
    recordQuickAction('console');
    const { wrapper } = mountRow();
    expect(labels(wrapper)).toEqual(['Edit', 'Stop', 'Console']);
  });

  it('clicking a button does not reorder the row', async () => {
    vi.spyOn(display, 'openContainerTerminal').mockImplementation(() => {});
    const { wrapper } = mountRow();
    for (let i = 0; i < 3; i++) await wrapper.get('[data-quick-action][title="Logs"]').trigger('click');
    expect(labels(wrapper)).toEqual(['Edit', 'Stop', 'Logs']);
  });

  it('greys out a slot that does not fit the container instead of filling it', async () => {
    choose(['restart', 'logs', 'console']);
    const { wrapper, docker } = mountRow({ state: 'exited' });
    const slots = wrapper.findAll('[data-quick-action]');
    expect(slots.map((b) => b.attributes('aria-label'))).toEqual(['Restart app (unavailable)', 'Logs app', 'Console app (unavailable)']);
    expect(slots[0].element.tagName).toBe('SPAN');
    expect(slots[0].attributes('title')).toBe('Restart: Only available while the container runs.');
    expect(slots[0].classes()).toContain('opacity-30');
    await slots[0].trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false);
    expect(docker.restartContainer).not.toHaveBeenCalled();
    expect(usage()).toEqual({});
  });

  it('greys out Logs on a Compose container and Edit on an unmanaged one', () => {
    const { wrapper } = mountRow({ managed: null, labels: { 'com.docker.compose.project': 'stack' } });
    expect(wrapper.findAll('[data-unavailable]').map((b) => b.attributes('aria-label'))).toEqual(['Edit app (unavailable)', 'Logs app (unavailable)']);
    expect(wrapper.findAll('[data-quick-action]')).toHaveLength(3);
  });

  it('shows only the first two slots on a narrow frame', () => {
    const { wrapper } = mountRow({}, true);
    expect(labels(wrapper)).toEqual(['Edit', 'Stop']);
  });

  it('keeps the WebUI link beside the four buttons, not among them', () => {
    const { wrapper } = mountRow({ webui: 'http://[IP]:[PORT:80]/' }, false, { showWebui: true });
    expect(wrapper.find('a[title="Open WebUI for app"]').attributes('data-quick-action')).toBeUndefined();
    expect(labels(wrapper)).toHaveLength(3);
  });

  it('shows no buttons for an empty chosen set', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '[]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    const { wrapper } = mountRow();
    expect(labels(wrapper)).toEqual([]);
  });

  it('a chosen set of card-only actions shows no quick buttons and does not backfill', () => {
    choose(['force-update', 'schedules']);
    const { wrapper } = mountRow();
    expect(labels(wrapper)).toEqual([]);
  });

  it('a chosen set is filtered to what the widget supports', () => {
    choose(['force-update', 'logs']);
    const { wrapper } = mountRow();
    expect(labels(wrapper)).toEqual(['Logs']);
  });

  it('a stored chosen set of four widget actions keeps its first three', () => {
    choose(['console', 'restart', 'start-stop', 'edit']);
    const { wrapper } = mountRow();
    expect(labels(wrapper)).toEqual(['Console', 'Restart', 'Stop']);
  });

  it('the Start/Stop icon is solid, like the old Play and Stop icons', () => {
    const { wrapper } = mountRow();
    const svg = wrapper.get('[data-quick-action][title="Stop"] svg');
    expect(svg.attributes('fill')).toBe('currentColor');
    expect(svg.attributes('stroke')).toBe('currentColor');
  });

  it('the Start/Stop button acts and counts as one action', async () => {
    const { wrapper, docker } = mountRow();
    await wrapper.get('[data-quick-action][title="Stop"]').trigger('click');
    await confirm(wrapper, 'Stop');
    expect(docker.stopContainer).toHaveBeenCalledWith('c1');
    expect(usage()).toEqual({ 'start-stop': 1 });
  });

  it('Stop does nothing until confirmed, and Cancel drops it uncounted', async () => {
    const { wrapper, docker } = mountRow();
    await wrapper.get('[data-quick-action][title="Stop"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alertdialog"]').text()).toContain('Stop "app"?');
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(usage()).toEqual({});
    await confirm(wrapper, 'Cancel');
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false);
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(usage()).toEqual({});
  });

  it('Restart does nothing until confirmed', async () => {
    choose(['restart']);
    const { wrapper, docker } = mountRow();
    await wrapper.get('[data-quick-action][title="Restart"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alertdialog"]').text()).toContain('Restart "app"?');
    expect(docker.restartContainer).not.toHaveBeenCalled();
    await confirm(wrapper, 'Restart');
    expect(docker.restartContainer).toHaveBeenCalledWith('c1');
  });

  it('Start does not ask for confirmation', async () => {
    const { wrapper, docker } = mountRow({ state: 'exited' });
    await wrapper.get('[data-quick-action][title="Start"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false);
    expect(docker.startContainer).toHaveBeenCalledWith('c1');
  });

  it('the Start button starts a stopped container', async () => {
    const { wrapper, docker } = mountRow({ state: 'exited' });
    await wrapper.get('[data-quick-action][title="Start"]').trigger('click');
    await flushPromises();
    expect(docker.startContainer).toHaveBeenCalledWith('c1');
  });

  it('the Restart button restarts and counts', async () => {
    choose(['restart']);
    const { wrapper, docker } = mountRow();
    await wrapper.get('[data-quick-action][title="Restart"]').trigger('click');
    await confirm(wrapper, 'Restart');
    expect(docker.restartContainer).toHaveBeenCalledWith('c1');
    expect(usage()).toEqual({ restart: 1 });
  });

  it('the kebab lists the three slots, then the rest, with no repeats', async () => {
    const { wrapper } = mountRow();
    await wrapper.get('button[title="Actions for app"]').trigger('click');
    await flushPromises();
    const items = wrapper.findAll('.kebab-menu-item').map((i) => i.text());
    expect(items).toEqual(['Edit', 'Stop', 'Logs', 'Restart', 'Console']);
    expect(wrapper.findAll('.kebab-menu-item + hr')).toHaveLength(1);
    expect(wrapper.findAll('hr')[0].element.previousElementSibling!.textContent).toContain('Logs');
  });

  it('counts a kebab pick of Restart too', async () => {
    const { wrapper, docker } = mountRow();
    await wrapper.get('button[title="Actions for app"]').trigger('click');
    await flushPromises();
    await wrapper.findAll('.kebab-menu-item').find((i) => i.text() === 'Restart')!.trigger('click');
    await flushPromises();
    expect(docker.restartContainer).not.toHaveBeenCalled();
    expect(usage()).toEqual({});
    await confirm(wrapper, 'Restart');
    expect(docker.restartContainer).toHaveBeenCalledWith('c1');
    expect(usage()).toEqual({ restart: 1 });
  });

  it('a quick button runs the action and counts it', async () => {
    const spy = vi.spyOn(display, 'openContainerTerminal').mockImplementation(() => {});
    const { wrapper } = mountRow();
    await wrapper.get('[data-quick-action][title="Logs"]').trigger('click');
    expect(spy).toHaveBeenCalledWith('app', 'logs');
    expect(usage()).toEqual({ logs: 1 });
  });

  it('counts a kebab pick of Logs too', async () => {
    vi.spyOn(display, 'openContainerTerminal').mockImplementation(() => {});
    const { wrapper } = mountRow();
    await wrapper.get('button[title="Actions for app"]').trigger('click');
    await flushPromises();
    const logs = wrapper.findAll('.kebab-menu-item').find((i) => i.text() === 'Logs')!;
    await logs.trigger('click');
    expect(usage()).toEqual({ logs: 1 });
  });
});

describe('widget settings quick actions', () => {
  beforeEach(reset);

  const mountPanel = () => mount(WidgetSettingsPanel, { props: { settings: { ...DEFAULT_WIDGET_SETTINGS } } });

  it('shows the Automatic control and saves a choice', async () => {
    const w = mountPanel();
    expect(w.get('[data-test="quick-mode"]').text()).toContain('Automatic');
    await w.get('[data-test="quick-edit"]').setValue(false);
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)!)).toEqual(['start-stop', 'logs']);
    expect(w.get('[data-test="quick-mode"]').text()).toContain('Chosen by you');
  });

  it('shows card-only actions disabled with a note', () => {
    const w = mountPanel();
    for (const id of ['force-update', 'check-updates', 'schedules']) {
      const box = w.get(`[data-test="quick-${id}"]`);
      expect(box.attributes('disabled')).toBeDefined();
      expect(box.element.closest('label')!.querySelector('[data-test="quick-note"]')!.textContent).toContain('Folders tab only');
    }
    expect(w.get('[data-test="quick-edit"]').attributes('disabled')).toBeUndefined();
    expect(w.findAll('[data-test="quick-note"]')).toHaveLength(3);
  });

  it('automatic mode in the widget picker checks only supported actions', () => {
    recordQuickAction('schedules');
    recordQuickAction('schedules');
    const w = mountPanel();
    expect((w.get('[data-test="quick-schedules"]').element as HTMLInputElement).checked).toBe(false);
    expect((w.get('[data-test="quick-edit"]').element as HTMLInputElement).checked).toBe(true);
  });

  it('allows an empty chosen set and resets to automatic', async () => {
    const w = mountPanel();
    await w.get('[data-test="quick-edit"]').setValue(false);
    await w.get('[data-test="quick-start-stop"]').setValue(false);
    await w.get('[data-test="quick-logs"]').setValue(false);
    expect(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)).toBe('[]');
    await w.get('[data-test="quick-reset"]').trigger('click');
    expect(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)).toBeNull();
    expect(w.get('[data-test="quick-mode"]').text()).toContain('Automatic');
  });
});
