import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import ComposeProgressModal from '../ComposeProgressModal.vue';

type Emit = (event: string, data: unknown) => void;

const mocks = vi.hoisted(() => ({ compose: vi.fn() }));

vi.mock('@/backends', () => ({
  useBackend: () => ({ streams: { compose: mocks.compose } }),
}));

async function run(script: (emit: Emit) => void) {
  mocks.compose.mockImplementation(async (_p: string, _m: string, _o: unknown, onEvent: Emit) => {
    script(onEvent);
    onEvent('done', { finished: true });
  });
  const wrapper = mount(ComposeProgressModal, {
    props: { isOpen: false, projectName: 'web', mode: 'pull' },
    global: { stubs: { Teleport: true } },
  });
  await wrapper.setProps({ isOpen: true });
  await flushPromises();
  return wrapper;
}

describe('ComposeProgressModal explanations', () => {
  beforeEach(() => {
    mocks.compose.mockReset();
  });

  it('shows the explanation above the original error, and keeps the original log', async () => {
    const wrapper = await run((emit) => {
      emit('log', { line: 'no port specified: 192.0.2.1:/x.sock<empty>', stream: 'err' });
      emit('error', {
        message: 'Failed to pull images for web: the compose file did not pass its check: no port specified: 192.0.2.1:/x.sock<empty>',
        explanation: {
          code: 'invalid_port',
          summary: 'A port in the compose file is not valid.',
          hint: 'A ports entry resolved to something that is not a port number.',
          subject: '192.0.2.1:/x.sock',
          service: 'api',
          env_vars: ['PORT'],
        },
      });
    });

    const box = wrapper.find('[data-testid="compose-explanation"]');
    expect(box.exists()).toBe(true);
    expect(box.text()).toContain('A port in the compose file is not valid.');
    expect(box.text()).toContain('api');
    expect(box.text()).toContain('192.0.2.1:/x.sock');
    expect(box.text()).toContain('PORT');
    expect(wrapper.find('pre').text()).toContain('no port specified');
    expect(wrapper.text()).toContain('Failed to pull images for web');
  });

  it('shows no explanation box for an error the backend did not explain', async () => {
    const wrapper = await run((emit) => emit('error', { message: 'Failed to pull images for web: Exit code 1' }));

    expect(wrapper.find('[data-testid="compose-explanation"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Exit code 1');
  });

  it('hides the variable line when the list is empty', async () => {
    const wrapper = await run((emit) =>
      emit('error', {
        message: 'x',
        explanation: { code: 'port_in_use', summary: 'A port is already in use.', hint: 'h', subject: null, service: null },
      }),
    );

    const box = wrapper.find('[data-testid="compose-explanation"]');
    expect(box.text()).toContain('A port is already in use.');
    expect(box.text()).not.toContain('already set in the environment');
  });
});
