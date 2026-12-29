import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ContainerCard from '../ContainerCard.vue';
import IconGlobe from '@/components/icons/IconGlobe.vue';
import { makeContainer } from '@/test/fixtures';
import type { Container } from '@/stores/docker';
import { QUICK_ACTION_USAGE_KEY, applyQuickActionSetting, recordQuickAction } from '@/utils/quickActions';

function mountCard(container: Partial<Container> = {}, view: 'grid' | 'list' = 'grid') {
  return mount(ContainerCard, {
    props: { container: makeContainer(container), view },
    global: { plugins: [createPinia()], stubs: { Teleport: true } },
  });
}

const quickLabels = (w: ReturnType<typeof mountCard>) =>
  w.findAll('[data-quick-action]').map((b) => b.attributes('aria-label'));

describe('ContainerCard quick actions', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });

  it('first use shows Edit, Stop and Logs, named after the container', () => {
    const w = mountCard({ name: 'web' });
    expect(quickLabels(w)).toEqual(['Edit web', 'Stop web', 'Logs web']);
  });

  it('first use on a stopped container shows Start in the same slot', () => {
    const w = mountCard({ name: 'web', state: 'exited' });
    expect(quickLabels(w)).toEqual(['Edit web', 'Start web', 'Logs web']);
  });

  it('greys out a slot that does not fit the container instead of filling it', async () => {
    applyQuickActionSetting('favorites:restart,console,schedules');
    for (const view of ['grid', 'list'] as const) {
      const w = mountCard({ name: 'web', state: 'exited' }, view);
      expect(quickLabels(w)).toEqual(['Restart web (unavailable)', 'Console web (unavailable)', 'Schedules web']);
      const restart = w.get('[data-unavailable]');
      expect(restart.element.tagName).toBe('SPAN');
      expect(restart.attributes('title')).toBe('Restart: Only available while the container runs.');
      expect(restart.classes()).toEqual(expect.arrayContaining(['opacity-30', 'w-8', 'h-8']));
      await restart.trigger('click');
      expect(w.text()).not.toContain('Restart Container');
      expect(localStorage.getItem(QUICK_ACTION_USAGE_KEY)).toBeNull();
    }
  });

  it('the kebab keeps an unavailable slot at the top, disabled, with the reason', async () => {
    applyQuickActionSetting('favorites:restart,console,logs');
    const w = mountCard({ name: 'web', state: 'exited' });
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    const top = w.findAll('.kebab-menu-item:not([aria-haspopup])');
    expect(top.map((el) => el.text().trim())).toEqual(['Restart', 'Console', 'Logs']);
    expect(top[0].attributes('disabled')).toBeDefined();
    expect(top[0].attributes('title')).toBe('Only available while the container runs.');
    expect(top[2].attributes('disabled')).toBeUndefined();
  });

  it('greys out Edit with the reason when the container cannot be edited', () => {
    const w = mountCard({ name: 'web', managed: null, labels: {} });
    const edit = w.get('[data-unavailable]');
    expect(edit.attributes('aria-label')).toBe('Edit web (unavailable)');
    expect(edit.attributes('title')).toMatch(/^Edit: Only available for containers that Unraid manages/);
  });

  it('clicking a quick button does not reorder the buttons', async () => {
    const w = mountCard({ name: 'web' });
    for (let i = 0; i < 3; i++) await w.get('[data-quick-action][aria-label="Logs web"]').trigger('click');
    expect(quickLabels(w)).toEqual(['Edit web', 'Stop web', 'Logs web']);
  });

  it('a used action takes the slot of the one it pushes out, in the buttons and the kebab', async () => {
    recordQuickAction('schedules');
    const w = mountCard({ name: 'web' });
    expect(quickLabels(w)).toEqual(['Edit web', 'Stop web', 'Schedules web']);
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    expect(w.findAll('.kebab-menu-item:not([aria-haspopup])').map((el) => el.text().trim())).toEqual(['Edit', 'Stop', 'Schedules']);
  });

  it('puts Remove and Adopt before the WebUI globe, the quick buttons and Autostart', () => {
    for (const view of ['grid', 'list'] as const) {
      // Stopped and unmanaged: Remove and Adopt show.
      const w = mountCard({ name: 'web', state: 'exited', managed: null }, view);
      const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      const remove = w.get('[title="Remove"]').element;
      const adopt = w.get('[title^="Adopt into Unraid"]').element;
      const fixed = [
        w.findComponent(IconGlobe).element.parentElement!,
        w.get('[data-quick-action]').element,
        w.get('[title^="Autostart"]').element,
      ];
      for (const el of fixed) {
        expect(before(remove, el)).toBe(true);
        expect(before(adopt, el)).toBe(true);
      }
    }
  });

  it('shows the same three buttons in a list row, hidden below sm', () => {
    const w = mountCard({ name: 'web' }, 'list');
    expect(quickLabels(w)).toEqual(['Edit web', 'Stop web', 'Logs web']);
    expect(w.findAll('[data-quick-action]').every((b) => b.classes().includes('hidden') && b.classes().includes('sm:flex'))).toBe(true);
  });

  it('shows no quick buttons while an action runs', () => {
    for (const view of ['grid', 'list'] as const) {
      const w = mount(ContainerCard, {
        props: { container: makeContainer({ name: 'web' }), view, actionInProgress: 'stop' },
        global: { plugins: [createPinia()], stubs: { Teleport: true } },
      });
      expect(w.findAll('[data-quick-action]')).toHaveLength(0);
    }
  });

  it('shows three buttons at most', () => {
    expect(mountCard().findAll('[data-quick-action]')).toHaveLength(3);
  });

  it('keeps the WebUI button beside the three, not among them', () => {
    const w = mountCard({ name: 'web', webui: 'http://[IP]:[PORT:80]/' });
    const webui = w.get('a[title="Open WebUI"]');
    expect(webui.attributes('data-quick-action')).toBeUndefined();
    expect(w.findAll('[data-quick-action]')).toHaveLength(3);
    applyQuickActionSetting('favorites:');
    expect(mountCard({ name: 'web', webui: 'http://[IP]:[PORT:80]/' }).find('a[title="Open WebUI"]').exists()).toBe(true);
  });

  it('a chosen set replaces the automatic slots, and greys out Console on a stopped container', () => {
    applyQuickActionSetting('favorites:console,schedules');
    expect(quickLabels(mountCard({ name: 'web', state: 'exited' }))).toEqual(['Console web (unavailable)', 'Schedules web']);
    expect(quickLabels(mountCard({ name: 'web', state: 'running' }))).toEqual(['Console web', 'Schedules web']);
  });

  it('an empty chosen set shows no quick buttons', () => {
    applyQuickActionSetting('favorites:');
    expect(mountCard().findAll('[data-quick-action]')).toHaveLength(0);
  });

  it('clicking a quick button counts it and emits the action', async () => {
    applyQuickActionSetting('favorites:schedules');
    const w = mountCard({ name: 'web' });
    await w.get('[data-quick-action]').trigger('click');
    expect(w.emitted('schedules')![0]).toEqual(['container', 'web']);
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY)!)).toEqual({ schedules: 1 });
  });

  it('the kebab lists the same three slots first, then a divider, then the submenus', async () => {
    const w = mountCard({ name: 'web' });
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    const top = w.findAll('.kebab-menu-item:not([aria-haspopup])').map((el) => el.text().trim());
    expect(top).toEqual(['Edit', 'Stop', 'Logs']);
    const dropdown = w.get('.kebab-menu-item').element.parentElement!;
    const kinds = [...dropdown.children].map((el) => (el.tagName === 'HR' ? 'hr' : el.hasAttribute('aria-haspopup') ? 'parent' : 'item'));
    expect(kinds.join(' ')).toBe('item item item hr parent parent parent parent');
  });

  it('lists no action twice across the top and the submenus', async () => {
    const w = mountCard({ name: 'web' });
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    const labels = w.findAll('.kebab-menu-item:not([aria-haspopup])').map((el) => el.text().trim());
    for (const parent of w.findAll('button[aria-haspopup="menu"]').map((el) => el.text().trim())) {
      await w.findAll('button[aria-haspopup="menu"]').find((el) => el.text().trim() === parent)!.trigger('click');
      labels.push(...w.get('[role="menu"]').findAll('.kebab-menu-item').map((el) => el.text().trim()));
    }
    expect(labels.filter((l) => l === 'Edit' || l === 'Logs' || l === 'Restart' || l === 'Stop')).toHaveLength(4);
    expect(labels).toContain('Console');
  });

  it('the kebab follows the ranking: a used action moves to the top', async () => {
    applyQuickActionSetting('favorites:schedules');
    const w = mountCard({ name: 'web' });
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    expect(w.findAll('.kebab-menu-item:not([aria-haspopup])').map((el) => el.text().trim())).toEqual(['Schedules']);
  });

  it('clicking Stop asks to confirm, and counts only once confirmed', async () => {
    const w = mountCard({ name: 'web' });
    await w.get('[data-quick-action][aria-label="Stop web"]').trigger('click');
    expect(w.text()).toContain('Stop Container');
    expect(localStorage.getItem(QUICK_ACTION_USAGE_KEY)).toBeNull();
    await w.findAll('button').find((b) => b.text() === 'Stop')!.trigger('click');
    expect(w.emitted('stop')![0]).toEqual(['abc123']);
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY)!)).toEqual({ 'start-stop': 1 });
  });

  it('cancelling the Restart dialog does not count it', async () => {
    applyQuickActionSetting('favorites:restart');
    const w = mountCard({ name: 'web' });
    await w.get('[data-quick-action][aria-label="Restart web"]').trigger('click');
    await w.findAll('button').find((b) => b.text() === 'Cancel')!.trigger('click');
    expect(w.emitted('restart')).toBeUndefined();
    expect(localStorage.getItem(QUICK_ACTION_USAGE_KEY)).toBeNull();
  });

  it('clicking Start emits start', async () => {
    const w = mountCard({ name: 'web', state: 'exited' });
    await w.get('[data-quick-action][aria-label="Start web"]').trigger('click');
    expect(w.emitted('start')![0]).toEqual(['abc123']);
  });

  it('clicking Restart asks to confirm', async () => {
    applyQuickActionSetting('favorites:restart');
    const w = mountCard({ name: 'web' });
    await w.get('[data-quick-action][aria-label="Restart web"]').trigger('click');
    expect(w.text()).toContain('Restart Container');
    await w.findAll('button').find((b) => b.text() === 'Restart')!.trigger('click');
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY)!)).toEqual({ restart: 1 });
  });

  it('keeps every action in the kebab, with the picker entry', async () => {
    const w = mountCard();
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    const parent = (label: string) => w.findAll('button[aria-haspopup="menu"]').find((el) => el.text().trim() === label)!;
    // Logs is a top action; Console is below the divider, in Actions.
    expect(w.findAll('.kebab-menu-item:not([aria-haspopup])').map((el) => el.text().trim())).toContain('Logs');
    await parent('Actions').trigger('click');
    expect(w.find('[role="menu"]').text()).toContain('Console');
    await parent('Options').trigger('click');
    expect(w.find('[role="menu"]').text()).toContain('Quick actions');
  });

  it('counts a kebab pick too', async () => {
    const w = mountCard();
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    await w.findAll('button[aria-haspopup="menu"]').find((el) => el.text().trim() === 'Options')!.trigger('click');
    const item = w.findAll('.kebab-menu-item').find((el) => el.text() === 'Schedules')!;
    await item.trigger('click');
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY)!)).toEqual({ schedules: 1 });
  });
});
