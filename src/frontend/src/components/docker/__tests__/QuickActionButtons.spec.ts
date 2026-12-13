import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import QuickActionButtons from '../QuickActionButtons.vue';
import { toQuickButtons } from '@/utils/quickActions';

describe('QuickActionButtons disabled', () => {
  const mountIt = (disabled: boolean) =>
    mount(QuickActionButtons, {
      props: { items: toQuickButtons(['edit', 'logs'], { editUrl: '/Docker/UpdateContainer?x=web' }), containerName: 'web', disabled },
    });

  it('disables buttons and drops the link href', async () => {
    const w = mountIt(true);
    expect(w.get('a[data-quick-action]').attributes('href')).toBeUndefined();
    expect(w.get('a[data-quick-action]').attributes('aria-disabled')).toBe('true');
    expect(w.get('button[data-quick-action]').attributes('disabled')).toBeDefined();
  });

  it('stays enabled by default', () => {
    const w = mountIt(false);
    expect(w.get('a[data-quick-action]').attributes('href')).toBe('/Docker/UpdateContainer?x=web');
    expect(w.get('button[data-quick-action]').attributes('disabled')).toBeUndefined();
  });
});
