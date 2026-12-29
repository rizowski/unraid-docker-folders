import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { resolveQuickActions } from '@/utils/quickActions';
import { useSettingsStore } from '../settings';

// Mock apiFetch so no real HTTP requests are made
vi.mock('@/utils/csrf', () => ({
  apiFetch: vi.fn(),
  getCsrfToken: vi.fn(() => ''),
}));

import { apiFetch } from '@/utils/csrf';

const mockApiFetch = vi.mocked(apiFetch);

describe('settings store – showInlineLogs', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('defaults showInlineLogs to false', () => {
    const store = useSettingsStore();
    expect(store.showInlineLogs).toBe(false);
  });

  it('fetchSettings reads show_inline_logs="1" as true', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { show_inline_logs: '1' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.showInlineLogs).toBe(true);
  });

  it('fetchSettings reads show_inline_logs="0" as false', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { show_inline_logs: '0' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.showInlineLogs).toBe(false);
  });

  it('fetchSettings leaves showInlineLogs as default when key is absent', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: {} }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.showInlineLogs).toBe(false);
  });

  it('setShowInlineLogs(true) updates the ref and POSTs to the API', async () => {
    mockApiFetch.mockResolvedValueOnce({ ok: true } as Response);

    const store = useSettingsStore();
    await store.setShowInlineLogs(true);

    expect(store.showInlineLogs).toBe(true);
    expect(mockApiFetch).toHaveBeenCalledOnce();

    const [url, opts] = mockApiFetch.mock.calls[0];
    expect(url).toContain('settings.php');
    expect(opts?.method).toBe('POST');
    expect(opts?.body).toContain('show_inline_logs');
    expect(opts?.body).toContain('"1"');
  });

  it('setShowInlineLogs(false) updates the ref and POSTs "0"', async () => {
    mockApiFetch.mockResolvedValueOnce({ ok: true } as Response);

    const store = useSettingsStore();
    store.showInlineLogs = true; // pre-set
    await store.setShowInlineLogs(false);

    expect(store.showInlineLogs).toBe(false);

    const [, opts] = mockApiFetch.mock.calls[0];
    expect(opts?.body).toContain('"0"');
  });

  it('setShowInlineLogs still updates the ref when the API call fails', async () => {
    mockApiFetch.mockRejectedValueOnce(new Error('network failure'));

    const store = useSettingsStore();
    await store.setShowInlineLogs(true);

    // Ref is set optimistically before await
    expect(store.showInlineLogs).toBe(true);
  });
});

describe('settings store – logRefreshInterval', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('defaults logRefreshInterval to 10', () => {
    const store = useSettingsStore();
    expect(store.logRefreshInterval).toBe(10);
  });

  it('fetchSettings reads log_refresh_interval string as number', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { log_refresh_interval: '30' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.logRefreshInterval).toBe(30);
  });

  it('fetchSettings defaults to 10 for non-numeric value', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { log_refresh_interval: 'abc' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.logRefreshInterval).toBe(10);
  });

  it('fetchSettings reads "0" as 0 (disabled)', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { log_refresh_interval: '0' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.logRefreshInterval).toBe(0);
  });

  it('setLogRefreshInterval updates ref and POSTs string value', async () => {
    mockApiFetch.mockResolvedValueOnce({ ok: true } as Response);

    const store = useSettingsStore();
    await store.setLogRefreshInterval(30);

    expect(store.logRefreshInterval).toBe(30);
    expect(mockApiFetch).toHaveBeenCalledOnce();

    const [url, opts] = mockApiFetch.mock.calls[0];
    expect(url).toContain('settings.php');
    expect(opts?.method).toBe('POST');
    expect(opts?.body).toContain('log_refresh_interval');
    expect(opts?.body).toContain('"30"');
  });
});

describe('settings store – enableAdopt', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('defaults enableAdopt to true', () => {
    // Default off would hide the button, which is the fault this setting fixes.
    const store = useSettingsStore();
    expect(store.enableAdopt).toBe(true);
  });

  it('fetchSettings reads enable_adopt="0" as false', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { enable_adopt: '0' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.enableAdopt).toBe(false);
  });

  it('fetchSettings leaves enableAdopt on when the key is absent', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: {} }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.enableAdopt).toBe(true);
  });

  it('setEnableAdopt posts the key the backend allowlist expects', async () => {
    mockApiFetch.mockResolvedValueOnce({ ok: true } as Response);

    const store = useSettingsStore();
    await store.setEnableAdopt(false);

    expect(store.enableAdopt).toBe(false);
    const [, options] = mockApiFetch.mock.calls[0];
    expect(JSON.parse(options!.body as string)).toEqual({ key: 'enable_adopt', value: '0' });
  });
});

describe('settings store – serverTimezone', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('defaults serverTimezone to null', () => {
    const store = useSettingsStore();
    expect(store.serverTimezone).toBeNull();
  });

  it('fetchSettings reads server_timezone from the payload', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { server_timezone: 'America/Denver' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.serverTimezone).toBe('America/Denver');
  });

  it('fetchSettings leaves serverTimezone null when the key is absent', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: {} }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.serverTimezone).toBeNull();
  });
});

describe('settings store – enableSecurityAdvisor', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('defaults enableSecurityAdvisor to true', () => {
    const store = useSettingsStore();
    expect(store.enableSecurityAdvisor).toBe(true);
  });

  it('fetchSettings reads enable_security_advisor="0" as false', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { enable_security_advisor: '0' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.enableSecurityAdvisor).toBe(false);
  });

  // The case that matters. Nothing writes this row until the user first
  // touches the checkbox, so most installs never have one. Dropping the
  // `in` guard in the store, or flipping the ref default, silently turns
  // the advisor off for all of them.
  it('fetchSettings leaves enableSecurityAdvisor on when the key is absent', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: {} }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.enableSecurityAdvisor).toBe(true);
  });

  it('setEnableSecurityAdvisor posts the key the backend allowlist expects', async () => {
    mockApiFetch.mockResolvedValueOnce({ ok: true } as Response);

    const store = useSettingsStore();
    await store.setEnableSecurityAdvisor(false);

    expect(store.enableSecurityAdvisor).toBe(false);
    const [, options] = mockApiFetch.mock.calls[0];
    expect(JSON.parse(options!.body as string)).toEqual({
      key: 'enable_security_advisor',
      value: '0',
    });
  });
});

describe('settings store – statsRefreshInterval', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('defaults to 2 seconds', () => {
    expect(useSettingsStore().statsRefreshInterval).toBe(2);
  });

  it('reads stats_refresh_interval, and keeps the default for a value below 1', async () => {
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ settings: { stats_refresh_interval: '15' } }) } as Response);
    const store = useSettingsStore();
    await store.fetchSettings();
    expect(store.statsRefreshInterval).toBe(15);

    mockApiFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ settings: { stats_refresh_interval: '0' } }) } as Response);
    await store.fetchSettings();
    expect(store.statsRefreshInterval).toBe(2);
  });
});

describe('settings store – confirmStackActions', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('asks before both actions by default', () => {
    expect(useSettingsStore().confirmStackActions).toEqual({ down: true, recompose: true });
  });

  it('fetchSettings reads each action from its own key', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { confirm_stack_down: '0', confirm_recompose: '1' } }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.confirmStackActions).toEqual({ down: false, recompose: true });
  });

  it('setConfirmStackAction saves that action\'s key', async () => {
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) } as Response);

    const store = useSettingsStore();
    await store.setConfirmStackAction('recompose', false);

    expect(store.confirmStackActions.recompose).toBe(false);
    const body = String(mockApiFetch.mock.calls[0][1]?.body ?? '');
    expect(decodeURIComponent(body)).toContain('"key":"confirm_recompose","value":"0"');
  });

  it('setConfirmStackAction goes back to asking when the save fails', async () => {
    mockApiFetch.mockResolvedValueOnce({ ok: false, json: async () => ({ message: 'Invalid settings key' }) } as Response);

    const store = useSettingsStore();
    await store.setConfirmStackAction('down', false);

    expect(store.confirmStackActions.down).toBe(true);
  });
});

describe('settings store – schedulesReenableOnReturn', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('is off by default', () => {
    expect(useSettingsStore().schedulesReenableOnReturn).toBe(false);
  });

  it('fetchSettings reads schedules_reenable_on_return', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ settings: { schedules_reenable_on_return: '1' } }),
    } as Response);
    const store = useSettingsStore();
    await store.fetchSettings();
    expect(store.schedulesReenableOnReturn).toBe(true);
  });
});

describe('settings store – Tailscale WebUI routing', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
  });

  it('defaults useTailscaleWebui to false and nonTailscaleWebuiHost to auto', () => {
    const store = useSettingsStore();
    expect(store.useTailscaleWebui).toBe(false);
    expect(store.nonTailscaleWebuiHost).toBe('auto');
    expect(store.tailscaleEnabled).toBe(false);
    expect(store.webuiUrlOptions).toEqual({
      useTailscaleWebui: false,
      nonTailscaleHost: 'auto',
      tailscaleHost: null,
      lanIp: null,
    });
  });

  it('hydrates persisted and synthetic Tailscale keys and prefers MagicDNS FQDN over IPv4', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        settings: {
          use_tailscale_webui: '1',
          non_tailscale_webui_host: 'tailscale',
          tailscale_enabled: '1',
          tailscale_host_fqdn: 'tower.tailnet.ts.net',
          tailscale_host_ip: '100.64.0.10',
          tailscale_magicdns: 'tailnet.ts.net',
          server_lan_ip: '192.168.1.10',
        },
      }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.useTailscaleWebui).toBe(true);
    expect(store.nonTailscaleWebuiHost).toBe('tailscale');
    expect(store.tailscaleEnabled).toBe(true);
    expect(store.tailscaleMagicDns).toBe('tailnet.ts.net');
    expect(store.webuiUrlOptions).toEqual({
      useTailscaleWebui: true,
      nonTailscaleHost: 'tailscale',
      tailscaleHost: 'tower.tailnet.ts.net',
      lanIp: '192.168.1.10',
    });
  });

  it('falls back to Tailscale IPv4 when FQDN is empty, and clears tailscaleHost when host Tailscale is disabled', async () => {
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        settings: {
          tailscale_enabled: '1',
          tailscale_host_fqdn: '',
          tailscale_host_ip: '100.64.0.10',
          non_tailscale_webui_host: 'invalid-mode',
          server_lan_ip: '',
        },
      }),
    } as Response);

    const store = useSettingsStore();
    await store.fetchSettings();

    expect(store.webuiUrlOptions.tailscaleHost).toBe('100.64.0.10');
    expect(store.nonTailscaleWebuiHost).toBe('auto');
    expect(store.webuiUrlOptions.lanIp).toBeNull();

    // Turning tailscale_enabled off gates tailscaleHost to null
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        settings: {
          use_tailscale_webui: '0',
          tailscale_enabled: '0',
          tailscale_host_fqdn: 'stale.ts.net',
          tailscale_host_ip: '100.64.0.10',
        },
      }),
    } as Response);
    await store.fetchSettings();

    expect(store.useTailscaleWebui).toBe(false);
    expect(store.webuiUrlOptions.tailscaleHost).toBeNull();
  });
});

describe('settings store – quick actions', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });

  const serve = (settings: Record<string, string>) =>
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ settings }) } as Response);

  it('fetchSettings applies the favorites, and their absence', async () => {
    const store = useSettingsStore();
    serve({ quick_actions: 'favorites:console,logs' });
    await store.fetchSettings();
    expect(resolveQuickActions('folders')).toEqual(['console', 'logs']);
    serve({});
    await store.fetchSettings();
    expect(resolveQuickActions('folders')).toEqual(['edit', 'start-stop', 'logs']);
  });

  it('a failed save keeps a newer pick that is already on screen', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = useSettingsStore();
    let failFirst!: () => void;
    mockApiFetch.mockReturnValueOnce(new Promise((_, reject) => { failFirst = () => reject(new Error('offline')); }));
    const first = store.setQuickActions({ mode: 'favorites', favorites: ['edit'] });
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) } as Response);
    const second = store.setQuickActions({ mode: 'favorites', favorites: ['console'] });
    await Promise.resolve();
    // One at a time: the second waits, so it cannot reach the server first.
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    failFirst();
    expect(await Promise.all([first, second])).toEqual([false, true]);
    expect(resolveQuickActions('folders')).toEqual(['console']);
  });

  it('two failed saves in a row go back to what the server has, not to the first failed pick', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = useSettingsStore();
    serve({ quick_actions: 'favorites:logs' });
    await store.fetchSettings();
    mockApiFetch.mockRejectedValue(new Error('offline'));
    const first = store.setQuickActions({ mode: 'favorites', favorites: ['edit'] });
    const second = store.setQuickActions({ mode: 'favorites', favorites: ['console'] });
    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(resolveQuickActions('folders')).toEqual(['logs']);
  });

  it('a failed save after a good one goes back to the good one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = useSettingsStore();
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) } as Response);
    mockApiFetch.mockRejectedValueOnce(new Error('offline'));
    const first = store.setQuickActions({ mode: 'favorites', favorites: ['edit'] });
    const second = store.setQuickActions({ mode: 'favorites', favorites: ['console'] });
    expect(await Promise.all([first, second])).toEqual([true, false]);
    expect(resolveQuickActions('folders')).toEqual(['edit']);
  });

  it('an earlier failed save does not undo a later pick of the same actions', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = useSettingsStore();
    serve({ quick_actions: 'most-used:edit' });
    await store.fetchSettings();
    mockApiFetch.mockRejectedValueOnce(new Error('offline'));
    mockApiFetch.mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
    await Promise.all((['favorites', 'most-used', 'favorites'] as const).map((mode) => store.setQuickActions({ mode, favorites: ['edit'] })));
    expect(resolveQuickActions('folders')).toEqual(['edit']);
  });

  it('settings requested before a pick do not undo it', async () => {
    const store = useSettingsStore();
    let answer!: (r: Response) => void;
    mockApiFetch.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const loading = store.fetchSettings();
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) } as Response);
    await store.setQuickActions({ mode: 'favorites', favorites: ['console'] });
    answer({ ok: true, json: async () => ({ settings: {} }) } as Response);
    await loading;
    expect(resolveQuickActions('folders')).toEqual(['console']);
  });
});
