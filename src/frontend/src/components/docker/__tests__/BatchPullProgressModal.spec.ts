import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import BatchPullProgressModal from '../BatchPullProgressModal.vue';
import { useSettingsStore } from '@/stores/settings';
import { makeContainer } from '@/test/fixtures';
import { useDockerStore } from '@/stores/docker';
import type { UpdateUnit } from '@/utils/updateUnits';

/**
 * A pull that stays open until the test releases it, so several units can be
 * observed in flight at the same moment.
 */
interface PendingPull {
  url: string;
  body: string;
  /** Emit `before` (raw SSE), then `complete` + `done`, and close the stream. */
  finish: (event?: 'complete' | 'error', before?: string) => void;
  /** Push raw SSE and keep the stream open. */
  send: (chunk: string) => void;
  aborted: () => boolean;
}

let pending: PendingPull[] = [];
let inFlight = 0;
let maxInFlight = 0;
let pinia: ReturnType<typeof createPinia>;
/** What the container list answers with, as the container ids change mid-batch. */
let listed: { id: string; name: string }[] = [];
/** How many times the container list was asked for, and whether it fails. */
let listCalls = 0;
let listFails = false;

function installFetchMock() {
  const encoder = new TextEncoder();

  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      if (url.includes('containers.php')) {
        listCalls++;
        if (listFails) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'boom' }) });
        const containers = listed.map((c) => makeContainer(c));
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ containers }) });
      }
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);

      const signal = init.signal as AbortSignal;
      let release: ((event: 'complete' | 'error', before: string) => void) | null = null;
      const queue: Uint8Array[] = [];
      let waiter: ((v: any) => void) | null = null;
      let closed = false;

      function push(chunk: string) {
        const bytes = encoder.encode(chunk);
        if (waiter) {
          const resolve = waiter;
          waiter = null;
          resolve({ done: false, value: bytes });
        } else {
          queue.push(bytes);
        }
      }

      const entry: PendingPull = {
        url,
        body: String(init.body ?? ''),
        finish(event = 'complete', before = '') {
          release?.(event, before);
        },
        send: push,
        aborted: () => signal?.aborted ?? false,
      };
      pending.push(entry);

      release = (event, before) => {
        if (before) push(before);
        push(`event: ${event}\ndata: {"message":"done"}\n\n`);
        push('event: done\ndata: {"finished":true}\n\n');
        closed = true;
        inFlight--;
        if (waiter) {
          const resolve = waiter;
          waiter = null;
          resolve({ done: true, value: undefined });
        }
      };

      return Promise.resolve({
        ok: true,
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve) => {
                if (queue.length > 0) {
                  resolve({ done: false, value: queue.shift() });
                } else if (closed) {
                  resolve({ done: true, value: undefined });
                } else {
                  waiter = resolve;
                }
              }),
          }),
        },
      });
    }),
  );
}

/** `modes` gives a container's `networkMode`, as `name => 'container:<ref>'`. */
function imageUnit(image: string, names: string[], modes: Record<string, string> = {}): UpdateUnit {
  return {
    kind: 'image',
    id: `image:${image}`,
    image,
    containers: names.map((name) => makeContainer({ id: `id-${name}`, name, image, networkMode: modes[name] ?? 'bridge' })),
  };
}

function composeUnit(project: string): UpdateUnit {
  return {
    kind: 'compose',
    id: `compose:${project}`,
    project,
    containers: [makeContainer({ id: `id-${project}`, name: project })],
  };
}

/**
 * Mount closed, then open — mirroring App.vue, which flips `isOpen` when the
 * unit list becomes non-empty. The batch starts on that transition.
 */
async function mountModal(units: UpdateUnit[]) {
  const wrapper = mount(BatchPullProgressModal, {
    props: { isOpen: false, units },
    global: {
      // The suite's own pinia, so settings set in a test are the ones the
      // component reads. A fresh createPinia() here would silently detach them.
      plugins: [pinia],
      stubs: { Teleport: true },
    },
  });
  await wrapper.setProps({ isOpen: true });
  return wrapper;
}

/** Let the pool spin until it stops opening new requests. */
async function settle() {
  for (let i = 0; i < 10; i++) await flushPromises();
}

describe('BatchPullProgressModal', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    pending = [];
    listed = [];
    listCalls = 0;
    listFails = false;
    inFlight = 0;
    maxInFlight = 0;
    installFetchMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('runs at most `updateConcurrency` units at a time and completes all of them', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 3;

    const units = ['a', 'b', 'c', 'd', 'e'].map((n) => imageUnit(`img-${n}:latest`, [n]));
    const wrapper = await mountModal(units);
    await settle();

    // Pool is saturated at the limit, not running everything at once.
    expect(pending.length).toBe(3);
    expect(maxInFlight).toBe(3);

    // Releasing one frees exactly one slot for the next unit.
    pending[0].finish();
    await settle();
    expect(pending.length).toBe(4);

    for (const p of pending) p.finish();
    await settle();
    for (const p of pending) p.finish();
    await settle();

    expect(pending.length).toBe(5);
    expect(maxInFlight).toBe(3);
    expect(wrapper.emitted('complete')).toBeTruthy();
  });

  it('sends the id a container has now, not the one the dialog captured', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;

    // The vpn unit recreates app, which joins its network, so app has a new id
    // by the time the app unit runs. A name that is gone keeps its captured id.
    const units = [imageUnit('img-vpn:latest', ['vpn']), imageUnit('img-app:latest', ['app', 'gone'])];
    await mountModal(units);
    await settle();
    listed = [
      { id: 'new-vpn', name: 'vpn' },
      { id: 'new-app', name: 'app' },
    ];
    pending[0].finish('complete', 'event: recreated\ndata: {"container":"app","message":"app recreated"}\n\n');
    await settle();

    expect(new URLSearchParams(pending[0].body).get('containers')).toBe('id-vpn');
    expect(new URLSearchParams(pending[1].body).get('containers')).toBe('new-app,id-gone');
  });

  it('holds a unit back until the unit that owns its network parent has finished', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 3;

    // app joins vpn's network. At concurrency 3 both would start at once, and
    // vpn's recreate would then give app a new id under the app unit's feet.
    const units = [
      imageUnit('img-app:latest', ['app'], { app: 'container:id-vpn' }),
      imageUnit('img-vpn:latest', ['vpn']),
      imageUnit('img-other:latest', ['other']),
    ];
    await mountModal(units);
    await settle();

    expect(pending.map((p) => new URLSearchParams(p.body).get('containers'))).toEqual(['id-vpn', 'id-other']);

    listed = [
      { id: 'new-app', name: 'app' },
      { id: 'new-vpn', name: 'vpn' },
    ];
    pending[0].finish('complete', 'event: recreated\ndata: {"container":"app","message":"app recreated"}\n\n');
    await settle();

    expect(pending.length).toBe(3);
    expect(new URLSearchParams(pending[2].body).get('containers')).toBe('new-app');
  });

  it('waits on a parent named by container name too', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 3;

    await mountModal([
      imageUnit('img-app:latest', ['app'], { app: 'container:vpn' }),
      imageUnit('img-vpn:latest', ['vpn']),
    ]);
    await settle();
    expect(pending.length).toBe(1);

    pending[0].finish();
    await settle();
    expect(pending.length).toBe(2);
  });

  it('runs units as before when their parents form a cycle', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 3;

    await mountModal([
      imageUnit('img-a:latest', ['a'], { a: 'container:id-b' }),
      imageUnit('img-b:latest', ['b'], { b: 'container:id-a' }),
    ]);
    await settle();

    expect(pending.length).toBe(2);
  });

  it.each(['ipcMode', 'pidMode'] as const)('holds a unit back until the owner of its %s parent has finished', async (field) => {
    useSettingsStore().updateConcurrency = 3;
    const app = imageUnit('img-app:latest', ['app']);
    app.containers[0] = makeContainer({ id: 'id-app', name: 'app', [field]: 'container:id-vpn' });

    await mountModal([app, imageUnit('img-vpn:latest', ['vpn'])]);
    await settle();
    expect(pending.length).toBe(1);

    pending[0].finish();
    await settle();
    expect(pending.length).toBe(2);
  });

  it('waits through a container that is in no unit', async () => {
    useSettingsStore().updateConcurrency = 3;
    // c joins b, b joins a. Only a and c are selected.
    useDockerStore().containers = [
      makeContainer({ id: 'id-a', name: 'a' }),
      makeContainer({ id: 'id-b', name: 'b', networkMode: 'container:id-a' }),
      makeContainer({ id: 'id-c', name: 'c', networkMode: 'container:id-b' }),
    ];

    await mountModal([imageUnit('img-c:latest', ['c'], { c: 'container:id-b' }), imageUnit('img-a:latest', ['a'])]);
    await settle();
    expect(pending.map((p) => new URLSearchParams(p.body).get('containers'))).toEqual(['id-a']);

    pending[0].finish();
    await settle();
    expect(pending.length).toBe(2);
  });

  it('keeps an unrelated wait when two other units form a cycle', async () => {
    useSettingsStore().updateConcurrency = 3;

    await mountModal([
      imageUnit('img-a:latest', ['a'], { a: 'container:id-b' }),
      imageUnit('img-b:latest', ['b'], { b: 'container:id-a' }),
      imageUnit('img-app:latest', ['app'], { app: 'container:id-vpn' }),
      imageUnit('img-vpn:latest', ['vpn']),
    ]);
    await settle();

    // a and b start together, vpn starts at once, and app waits for vpn.
    expect(pending.map((p) => new URLSearchParams(p.body).get('containers'))).toEqual(['id-a', 'id-b', 'id-vpn']);
  });

  it('does not look ids up after a recreate_error that names no other unit', async () => {
    useSettingsStore().updateConcurrency = 1;

    await mountModal(['a', 'b'].map((n) => imageUnit(`img-${n}:latest`, [n])));
    await settle();
    pending[0].finish(
      'complete',
      'event: recreate_error\ndata: {"container":"0123456789ab","message":"Container 0123456789ab was not recreated"}\n\n',
    );
    await settle();

    expect(pending.length).toBe(2);
    expect(listCalls).toBe(0);
  });

  it('looks ids up again after a dependent was recreated but failed to start', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;

    await mountModal([imageUnit('img-vpn:latest', ['vpn']), imageUnit('img-app:latest', ['app'])]);
    await settle();
    listed = [
      { id: 'new-vpn', name: 'vpn' },
      { id: 'new-app', name: 'app' },
    ];
    // db joins vpn's network: it was recreated (new id), then failed to start.
    pending[0].finish(
      'complete',
      'event: recreate_error\ndata: {"container":"db","recreated":true,"message":"vpn was updated, but db was not recreated: it did not start"}\n\n',
    );
    await settle();

    expect(listCalls).toBe(1);
    expect(new URLSearchParams(pending[1].body).get('containers')).toBe('new-app');
  });

  it('does not look ids up for a unit that waits on nothing and follows no dependent recreate', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;

    await mountModal(['a', 'b'].map((n) => imageUnit(`img-${n}:latest`, [n])));
    await settle();
    pending[0].finish();
    await settle();

    expect(pending.length).toBe(2);
    expect(listCalls).toBe(0);
  });

  it('keeps the captured ids and leaves the app-wide error alone when the list fails', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 3;
    listFails = true;

    await mountModal([
      imageUnit('img-app:latest', ['app'], { app: 'container:id-vpn' }),
      imageUnit('img-vpn:latest', ['vpn']),
    ]);
    await settle();
    pending[0].finish();
    await settle();

    expect(listCalls).toBe(1);
    expect(pending.length).toBe(2);
    expect(new URLSearchParams(pending[1].body).get('containers')).toBe('id-app');
    expect(useDockerStore().error).toBeNull();
  });

  it('runs strictly one at a time when concurrency is 1', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;

    const units = ['a', 'b', 'c'].map((n) => imageUnit(`img-${n}:latest`, [n]));
    await mountModal(units);
    await settle();

    expect(pending.length).toBe(1);
    expect(maxInFlight).toBe(1);

    pending[0].finish();
    await settle();
    expect(pending.length).toBe(2);
    expect(maxInFlight).toBe(1);
  });

  it('sends the exact container set to pull.php so extras are not recreated', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;

    await mountModal([imageUnit('nginx:latest', ['web', 'web-2'])]);
    await settle();

    expect(pending[0].url).toContain('pull.php?image=nginx%3Alatest');
    const body = new URLSearchParams(pending[0].body);
    expect(body.get('containers')).toBe('id-web,id-web-2');
  });

  it('routes compose units to the compose CLI endpoint', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;
    settings.postPullAction = 'pull_and_auto_recreate';

    await mountModal([composeUnit('blog')]);
    await settle();

    expect(pending[0].url).toContain('compose-stream.php');
    expect(pending[0].url).toContain('action=up');
    expect(pending[0].url).toContain('project=blog');
  });

  it('uses compose pull (not up) when auto-recreate is off', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;
    settings.postPullAction = 'pull_only';

    await mountModal([composeUnit('blog')]);
    await settle();

    expect(pending[0].url).toContain('action=pull');
  });

  it('offers Recreate once the pulls are in, and recreates only the units that pulled', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;
    settings.postPullAction = 'pull_and_offer_restart';

    const wrapper = await mountModal([
      imageUnit('nginx:latest', ['web']),
      composeUnit('blog'),
      imageUnit('redis:7', ['cache']),
    ]);
    await settle();
    pending[0].finish();
    await settle();
    pending[1].finish();
    await settle();
    pending[2].finish('error');
    await settle();

    expect(pending[1].url).toContain('action=pull');
    const recreate = wrapper.findAll('button').find((b) => b.text() === 'Recreate');
    expect(recreate).toBeDefined();

    await recreate!.trigger('click');
    await settle();
    pending[3].finish();
    await settle();
    pending[4].finish();
    await settle();

    // The failed redis unit is not recreated.
    expect(pending.length).toBe(5);
    expect(pending[3].url).toContain('pull.php?image=nginx%3Alatest');
    const body = new URLSearchParams(pending[3].body);
    expect(body.get('containers')).toBe('id-web');
    expect(body.get('recreate_only')).toBe('1');
    expect(body.get('recreate')).toBeNull();
    expect(pending[4].url).toContain('compose-stream.php');
    expect(pending[4].url).toContain('action=up');
    // Offered once.
    expect(wrapper.findAll('button').find((b) => b.text() === 'Recreate')).toBeUndefined();
    expect(wrapper.emitted('complete')).toHaveLength(2);
  });

  it('does not offer Recreate for pull only', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;
    settings.postPullAction = 'pull_only';

    const wrapper = await mountModal([imageUnit('nginx:latest', ['web'])]);
    await settle();
    pending[0].finish();
    await settle();

    expect(wrapper.findAll('button').find((b) => b.text() === 'Recreate')).toBeUndefined();
  });

  it('marks a unit failed when its container did not recreate', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;
    settings.postPullAction = 'pull_and_auto_recreate';

    const wrapper = await mountModal([imageUnit('nginx:latest', ['web'])]);
    await settle();
    pending[0].finish(
      'complete',
      'event: recreate_error\ndata: {"container":"web","message":"Failed to recreate web: port in use"}\n\n',
    );
    await settle();

    expect(wrapper.text()).toContain('Error');
    expect(wrapper.text()).toContain('Failed to recreate web: port in use');
  });

  it('shows the registry rate limit wait on the unit while it waits', async () => {
    const wrapper = await mountModal([imageUnit('nginx:latest', ['web'])]);
    await settle();

    // The two events pull.php sends: the notice as a status event, then the
    // retry's first layer. The notice must be visible while the wait runs.
    pending[0].send('event: status\ndata: {"message":"Pulling nginx:latest..."}\n\n');
    pending[0].send('event: status\ndata: {"message":"Rate limited by the registry, retrying in 6s"}\n\n');
    await settle();
    expect(wrapper.text()).toContain('Rate limited by the registry, retrying in 6s');

    pending[0].send('event: status\ndata: {"message":"Pulling nginx:latest..."}\n\n');
    pending[0].send('event: progress\ndata: {"id":"abc","status":"Downloading","current":1,"total":4}\n\n');
    await settle();
    expect(wrapper.text()).not.toContain('retrying in');
  });

  it('aborts every in-flight unit on cancel', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 3;

    const units = ['a', 'b', 'c'].map((n) => imageUnit(`img-${n}:latest`, [n]));
    const wrapper = await mountModal(units);
    await settle();

    expect(pending.length).toBe(3);
    expect(pending.every((p) => !p.aborted())).toBe(true);

    await wrapper.find('button').trigger('click'); // Cancel
    expect(pending.every((p) => p.aborted())).toBe(true);
  });

  it('does not emit complete when the modal closed mid-batch', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 2;

    const units = ['a', 'b'].map((n) => imageUnit(`img-${n}:latest`, [n]));
    const wrapper = await mountModal(units);
    await settle();

    await wrapper.setProps({ isOpen: false });
    for (const p of pending) p.finish();
    await settle();

    expect(wrapper.emitted('complete')).toBeFalsy();
  });
});

/** The surface users see on Unraid: the parent page draws the modal. */
describe('BatchPullProgressModal – parent-window (iframe) path', () => {
  let parentPostMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    pending = [];
    inFlight = 0;
    maxInFlight = 0;
    installFetchMock();
    parentPostMessage = vi.fn();
    Object.defineProperty(window, 'parent', {
      value: { postMessage: parentPostMessage },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(window, 'parent', { value: window, configurable: true, writable: true });
  });

  const messages = () => parentPostMessage.mock.calls.map((c) => c[0]);

  function latestActions(): string[] {
    const patches = messages().filter((m) => m?.type === 'docker-folders-modal-update' && m.patch?.actions);
    const actions = patches[patches.length - 1].patch.actions as { id: string; variant?: string }[];
    return actions.map((a) => (a.variant === 'primary' ? `${a.id}:primary` : a.id));
  }

  async function hostPresses(actionId: string) {
    const open = messages().find((m) => m?.type === 'docker-folders-modal' && m.open);
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'docker-folders-modal-action', id: open.modal.id, actionId, values: {} },
      }),
    );
    await settle();
  }

  it('offers Recreate after the batch, and runs it when the parent asks', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;
    settings.postPullAction = 'pull_and_offer_restart';

    await mountModal([imageUnit('nginx:latest', ['web'])]);
    await settle();
    pending[0].finish();
    await settle();

    expect(latestActions()).toEqual(['close', 'recreate:primary']);

    await hostPresses('recreate');
    expect(latestActions()).toEqual(['cancel']);
    expect(new URLSearchParams(pending[1].body).get('recreate_only')).toBe('1');

    pending[1].finish();
    await settle();
    expect(latestActions()).toEqual(['close']);
  });

  it('offers only Close for pull only', async () => {
    const settings = useSettingsStore();
    settings.updateConcurrency = 1;
    settings.postPullAction = 'pull_only';

    await mountModal([imageUnit('nginx:latest', ['web'])]);
    await settle();
    pending[0].finish();
    await settle();

    expect(latestActions()).toEqual(['close']);
  });
});
