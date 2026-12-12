import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import WidgetContainerRow from '../WidgetContainerRow.vue';
import WidgetSettingsPanel from '../WidgetSettings.vue';
import { DEFAULT_WIDGET_SETTINGS } from '../widgetSettings';
import { useDockerStore } from '@/stores/docker';
import { makeContainer } from '@/test/fixtures';
import * as display from '@/utils/containerDisplay';
import { QUICK_ACTION_CHOSEN_KEY, QUICK_ACTION_USAGE_KEY, recordQuickAction } from '@/utils/quickActions';

function mountRow(overrides = {}, narrow = false) {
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
    },
  });
  return { wrapper, docker };
}

const labels = (w: ReturnType<typeof mountRow>['wrapper']) =>
  w.findAll('[data-quick-action]').map((b) => b.attributes('title'));

const usage = () => JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY) ?? '{}');

function reset() {
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
}

describe('widget row quick actions', () => {
  beforeEach(reset);

  it('first use shows Start/Stop, Edit and Logs', () => {
    const { wrapper } = mountRow();
    expect(wrapper.find('[data-widget-primary]').attributes('title')).toBe('Stop');
    expect(labels(wrapper)).toEqual(['Edit', 'Logs']);
  });

  it('shows Start on a stopped container and drops Console from the choices', () => {
    const { wrapper } = mountRow({ state: 'exited' });
    expect(wrapper.find('[data-widget-primary]').attributes('title')).toBe('Start');
    expect(labels(wrapper)).toEqual(['Edit', 'Logs']);
  });

  it('follows the usage counts shared with the Folders tab', async () => {
    recordQuickAction('console');
    recordQuickAction('console');
    const { wrapper } = mountRow();
    expect(labels(wrapper)).toEqual(['Console', 'Edit']);
  });

  it('shows one quick button on a narrow frame', () => {
    const { wrapper } = mountRow({}, true);
    expect(labels(wrapper)).toEqual(['Edit']);
  });

  it('shows no quick buttons for an empty chosen set', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '[]');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    const { wrapper } = mountRow();
    expect(labels(wrapper)).toEqual([]);
    expect(wrapper.find('[data-widget-primary]').exists()).toBe(true);
  });

  const choose = (ids: string[]) => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, JSON.stringify(ids));
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  };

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

  it('the Start/Stop icon is a stroke icon', () => {
    const { wrapper } = mountRow();
    const svg = wrapper.get('[data-widget-primary] svg');
    expect(svg.attributes('fill')).toBe('none');
    expect(svg.attributes('stroke')).toBe('currentColor');
  });

  it('the Start/Stop button acts and is not counted as a quick action', async () => {
    const { wrapper, docker } = mountRow();
    await wrapper.get('[data-widget-primary]').trigger('click');
    await flushPromises();
    expect(docker.stopContainer).toHaveBeenCalledWith('c1');
    expect(usage()).toEqual({});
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
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)!)).toEqual(['logs']);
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
    await w.get('[data-test="quick-logs"]').setValue(false);
    expect(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)).toBe('[]');
    await w.get('[data-test="quick-reset"]').trigger('click');
    expect(localStorage.getItem(QUICK_ACTION_CHOSEN_KEY)).toBeNull();
    expect(w.get('[data-test="quick-mode"]').text()).toContain('Automatic');
  });
});
