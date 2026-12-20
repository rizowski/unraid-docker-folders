import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import StackTeardownNotice from '../StackTeardownNotice.vue';
import { useComposeStore } from '@/stores/compose';

let pinia: Pinia;

const mountNotice = () => mount(StackTeardownNotice, { global: { plugins: [pinia] } });

describe('StackTeardownNotice', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('shows nothing until a teardown ran', () => {
    expect(mountNotice().find('[data-testid="stack-teardown-notice"]').exists()).toBe(false);
  });

  it('lists the containers and images removed, and each image kept with its reason', async () => {
    useComposeStore().teardownOutcome = {
      project: 'blog',
      error: null,
      teardown: {
        containers_removed: ['blog-web-1', 'blog-db-1'],
        containers_left: [],
        images_removed: ['nginx:1'],
        images_kept: [
          { image: 'postgres:16', reason: 'Used by other-db' },
          { image: 'redis:7', reason: 'Docker did not remove it' },
        ],
        output: '',
      },
    };
    const wrapper = mountNotice();
    const notice = wrapper.find('[data-testid="stack-teardown-notice"]');
    expect(notice.attributes('role')).toBe('status');
    expect(notice.text()).toContain('Removed stack blog.');
    expect(wrapper.find('[data-testid="stack-teardown-containers"]').text()).toBe('Containers removed: blog-web-1, blog-db-1');
    expect(wrapper.find('[data-testid="stack-teardown-images"]').text()).toBe('Images removed: nginx:1');
    expect(wrapper.find('[data-testid="stack-teardown-kept"]').text()).toBe(
      'Images kept: postgres:16 (Used by other-db); redis:7 (Docker did not remove it)',
    );
    expect(notice.text()).toContain('Volumes were kept.');
  });

  it('says none rather than an empty list, and leaves out the kept line when nothing was kept', () => {
    useComposeStore().teardownOutcome = {
      project: 'blog',
      error: null,
      teardown: { containers_removed: ['blog-web-1'], containers_left: [], images_removed: [], images_kept: [], output: '' },
    };
    const wrapper = mountNotice();
    expect(wrapper.find('[data-testid="stack-teardown-images"]').text()).toBe('Images removed: none');
    expect(wrapper.find('[data-testid="stack-teardown-kept"]').exists()).toBe(false);
  });

  it('says so when the stack had no containers left to stop', () => {
    useComposeStore().teardownOutcome = { project: 'blog', error: null, teardown: null };
    expect(mountNotice().text()).toContain('It had no containers to stop.');
  });

  it('shows a failure with its reason, which names the containers left', () => {
    useComposeStore().teardownOutcome = { project: 'blog', error: 'Some containers could not be removed. Containers left: blog-db-1.', teardown: null };
    const wrapper = mountNotice();
    expect(wrapper.find('[data-testid="stack-teardown-notice"]').attributes('role')).toBe('alert');
    expect(wrapper.find('[data-testid="stack-teardown-failure"]').text()).toBe(
      'Could not remove stack blog: Some containers could not be removed. Containers left: blog-db-1.',
    );
    expect(wrapper.text()).toContain('tick Force');
  });

  it('goes away when dismissed', async () => {
    const store = useComposeStore();
    store.teardownOutcome = { project: 'blog', error: null, teardown: null };
    const wrapper = mountNotice();
    await wrapper.find('[data-testid="stack-teardown-dismiss"]').trigger('click');
    expect(store.teardownOutcome).toBeNull();
    expect(wrapper.find('[data-testid="stack-teardown-notice"]').exists()).toBe(false);
  });
});
