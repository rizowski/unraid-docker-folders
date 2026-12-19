import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ContainerCard from '../ContainerCard.vue';
import { makeContainer } from '@/test/fixtures';
import type { Container } from '@/stores/docker';
import { QUICK_ACTION_USAGE_KEY, setChosenQuickActions } from '@/utils/quickActions';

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

  it('first use shows Edit, Stop, Logs and Restart, named after the container', () => {
    const w = mountCard({ name: 'web' });
    expect(quickLabels(w)).toEqual(['Edit web', 'Stop web', 'Logs web', 'Restart web']);
  });

  it('first use on a stopped container shows Start and fills the fourth slot from the ranking', () => {
    const w = mountCard({ name: 'web', state: 'exited' });
    expect(quickLabels(w)).toEqual(['Edit web', 'Start web', 'Logs web', 'Force Update web']);
  });

  it('shows Resume on a paused container', () => {
    expect(quickLabels(mountCard({ name: 'web', state: 'paused' }))).toContain('Resume web');
  });

  it('no longer has fixed Start/Stop or Restart buttons', () => {
    setChosenQuickActions(['logs']);
    const w = mountCard({ name: 'web' });
    expect(w.findAll('button[title="Stop"], button[title="Restart"], button[title="Start"]')).toHaveLength(0);
  });

  it('shows the same four buttons in a list row, hidden below sm', () => {
    const w = mountCard({ name: 'web' }, 'list');
    expect(quickLabels(w)).toEqual(['Edit web', 'Stop web', 'Logs web', 'Restart web']);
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

  it('shows four buttons at most', () => {
    expect(mountCard().findAll('[data-quick-action]')).toHaveLength(4);
  });

  it('keeps the WebUI button beside the four, not among them', () => {
    const w = mountCard({ name: 'web', webui: 'http://[IP]:[PORT:80]/' });
    const webui = w.get('a[title="Open WebUI"]');
    expect(webui.attributes('data-quick-action')).toBeUndefined();
    expect(w.findAll('[data-quick-action]')).toHaveLength(4);
    setChosenQuickActions([]);
    expect(mountCard({ name: 'web', webui: 'http://[IP]:[PORT:80]/' }).find('a[title="Open WebUI"]').exists()).toBe(true);
  });

  it('a chosen set replaces the ranking, and skips Console on a stopped container', () => {
    setChosenQuickActions(['console', 'schedules']);
    expect(quickLabels(mountCard({ name: 'web', state: 'exited' }))).toEqual(['Schedules web']);
    expect(quickLabels(mountCard({ name: 'web', state: 'running' }))).toEqual(['Console web', 'Schedules web']);
  });

  it('an empty chosen set shows no quick buttons', () => {
    setChosenQuickActions([]);
    expect(mountCard().findAll('[data-quick-action]')).toHaveLength(0);
  });

  it('clicking a quick button counts it and emits the action', async () => {
    setChosenQuickActions(['schedules']);
    const w = mountCard({ name: 'web' });
    await w.get('[data-quick-action]').trigger('click');
    expect(w.emitted('schedules')![0]).toEqual(['container', 'web']);
    expect(JSON.parse(localStorage.getItem(QUICK_ACTION_USAGE_KEY)!)).toEqual({ schedules: 1 });
  });

  it('the kebab lists the same top four first, then a divider, then the submenus', async () => {
    const w = mountCard({ name: 'web' });
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    const top = w.findAll('.kebab-menu-item:not([aria-haspopup])').map((el) => el.text().trim());
    expect(top).toEqual(['Edit', 'Stop', 'Logs', 'Restart']);
    const dropdown = w.get('.kebab-menu-item').element.parentElement!;
    const kinds = [...dropdown.children].map((el) => (el.tagName === 'HR' ? 'hr' : el.hasAttribute('aria-haspopup') ? 'parent' : 'item'));
    expect(kinds.join(' ')).toBe('item item item item hr parent parent parent parent');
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
    setChosenQuickActions(['schedules']);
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
