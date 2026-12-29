import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import QuickActionsModal from '../QuickActionsModal.vue';

function mountModal() {
  return mount(QuickActionsModal, {
    props: { isOpen: true },
    global: { stubs: { Teleport: true } },
  });
}

describe('QuickActionsModal', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });

  it('shows the picker and says the choice is not per browser', () => {
    const w = mountModal();
    expect(w.find('[data-test="quick-slot-3"]').exists()).toBe(true);
    expect(w.text()).toContain('Your own choice applies in every browser.');
  });

  it('Done emits close', async () => {
    const w = mountModal();
    await w.findAll('button').find((b) => b.text() === 'Done')!.trigger('click');
    expect(w.emitted('close')).toBeTruthy();
  });
});
