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

  it('first use shows Edit and Logs, named after the container', () => {
    const w = mountCard({ name: 'web' });
    expect(quickLabels(w)).toEqual(['Edit web', 'Logs web']);
  });

  it('shows the same two buttons in a list row, hidden below sm', () => {
    const w = mountCard({ name: 'web' }, 'list');
    expect(quickLabels(w)).toEqual(['Edit web', 'Logs web']);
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

  it('shows two buttons at most', () => {
    expect(mountCard().findAll('[data-quick-action]')).toHaveLength(2);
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

  it('keeps every action in the kebab, with the picker entry', async () => {
    const w = mountCard();
    await w.findAll('button').find((b) => b.attributes('title') === 'More actions')!.trigger('click');
    const parent = (label: string) => w.findAll('button[aria-haspopup="menu"]').find((el) => el.text().trim() === label)!;
    await parent('Actions').trigger('click');
    expect(w.find('[role="menu"]').text()).toContain('Logs');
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
