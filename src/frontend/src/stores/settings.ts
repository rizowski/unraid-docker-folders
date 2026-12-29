/**
 * Settings Store - Manages plugin settings persisted in backend SQLite
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { useBackend } from '@/backends';
import { SORT_MODE_OPTIONS, type SortMode } from '@/types/folder';
import {
  parseNonTailscaleWebuiHost,
  type NonTailscaleWebuiHost,
  type WebuiUrlOptions,
} from '@/utils/containerDisplay';
import { formatTimestamp } from '@/utils/format';
import { applyQuickActionSetting, formatQuickActionSetting, savedQuickActionSetting, type QuickActionSetting } from '@/utils/quickActions';
import { parseMemoryPercentBasis, type MemoryPercentBasis } from '@/utils/memoryPercent';

/** A stack action that deletes containers, so it asks first unless turned off. */
export type DestructiveStackAction = 'down' | 'recompose';

const CONFIRM_SETTING_KEYS: Record<DestructiveStackAction, string> = {
  down: 'confirm_stack_down',
  recompose: 'confirm_recompose',
};

/** Matches the settings page default for `stats_refresh_interval`. */
export const DEFAULT_STATS_REFRESH_INTERVAL = 2;

export const useSettingsStore = defineStore('settings', () => {
  const distinguishHealthy = ref(true);
  const sortMode = ref<SortMode>('manual');
  /** Whether an automatic sort mode also reorders folders. Off keeps the folder drag order. */
  const sortFolders = ref(false);
  const showStats = ref(true);
  /** What a container's memory percent is of: its own limit, or total host memory. */
  const memoryPercentBasis = ref<MemoryPercentBasis>('limit');
  const replaceDockerSection = ref(true);
  const showFolderPorts = ref(true);
  const showInlineLogs = ref(false);
  /** Offer to hand a CLI-created container over to Unraid's container manager. */
  const enableAdopt = ref(true);
  const enableSecurityAdvisor = ref(true);
  /** Whether each destructive stack action asks first. Both default on. */
  const confirmStackActions = ref<Record<DestructiveStackAction, boolean>>({ down: true, recompose: true });
  /** Turn a schedule back on when its missing container returns. Off by default. Set on the settings page. */
  const schedulesReenableOnReturn = ref(false);
  const logRefreshInterval = ref(10);
  /** Seconds between live stats pushes when the backend streams them (GraphQL mode). */
  const statsRefreshInterval = ref(DEFAULT_STATS_REFRESH_INTERVAL);
  const enableUpdateChecks = ref(false);
  const updateCheckSchedule = ref('disabled');
  const notifyOnUpdates = ref(false);
  const updateCheckExclude = ref('');
  const postPullAction = ref('pull_only');
  /** How many containers to pull + recreate at once during a batch update. */
  const updateConcurrency = ref(3);
  const backupDestination = ref('/mnt/user/backups/docker-folders');
  const defaultRetentionCount = ref(7);
  /** Read-only: the timezone the backend PHP process is actually running in. */
  const serverTimezone = ref<string | null>(null);
  /** Prefer each container's Tailscale Serve/Funnel URL when available. Default off. */
  const useTailscaleWebui = ref(false);
  /** Host substituted for `[IP]` on non-Serve containers. Default auto (browser hostname). */
  const nonTailscaleWebuiHost = ref<NonTailscaleWebuiHost>('auto');
  /** Read-only host network facts auto-detected by the backend. */
  const tailscaleEnabled = ref(false);
  const tailscaleHostFqdn = ref<string | null>(null);
  const tailscaleHostIp = ref<string | null>(null);
  const tailscaleMagicDns = ref<string | null>(null);
  const serverLanIp = ref<string | null>(null);
  const loaded = ref(false);

  const webuiUrlOptions = computed<WebuiUrlOptions>(() => ({
    useTailscaleWebui: useTailscaleWebui.value,
    nonTailscaleHost: nonTailscaleWebuiHost.value,
    // Prefer MagicDNS FQDN, falling back to Tailscale IPv4, only while host Tailscale is active.
    tailscaleHost: tailscaleEnabled.value ? (tailscaleHostFqdn.value || tailscaleHostIp.value || null) : null,
    lanIp: serverLanIp.value,
  }));

  async function fetchSettings() {
    const picksBefore = quickActionPicks;
    const picksSettled = quickActionsSave === null;
    try {
      const { ok, data } = await useBackend().settings.getAll();
      if (!ok) return;

      const settings = data.settings || {};

      if ('distinguish_healthy' in settings) {
        distinguishHealthy.value = settings.distinguish_healthy !== '0';
      }
      if ('sort_mode' in settings) {
        const mode = settings.sort_mode as SortMode;
        sortMode.value = SORT_MODE_OPTIONS.some((o) => o.value === mode) ? mode : 'manual';
      }
      if ('sort_folders' in settings) {
        sortFolders.value = settings.sort_folders === '1';
      }
      if ('show_stats' in settings) {
        showStats.value = settings.show_stats !== '0';
      }
      if ('memory_percent_basis' in settings) {
        memoryPercentBasis.value = parseMemoryPercentBasis(settings.memory_percent_basis);
      }
      // An answer from before a pick was saved would undo that pick.
      if (picksSettled && picksBefore === quickActionPicks) applyQuickActionSetting(settings.quick_actions);
      if ('replace_docker_section' in settings) {
        replaceDockerSection.value = settings.replace_docker_section === '1';
      }
      if ('show_folder_ports' in settings) {
        showFolderPorts.value = settings.show_folder_ports !== '0';
      }
      if ('show_inline_logs' in settings) {
        showInlineLogs.value = settings.show_inline_logs === '1';
      }
      if ('enable_adopt' in settings) {
        enableAdopt.value = settings.enable_adopt !== '0';
      }
      if ('enable_security_advisor' in settings) {
        enableSecurityAdvisor.value = settings.enable_security_advisor !== '0';
      }
      for (const [action, key] of Object.entries(CONFIRM_SETTING_KEYS) as [DestructiveStackAction, string][]) {
        if (key in settings) confirmStackActions.value[action] = settings[key] !== '0';
      }
      if ('schedules_reenable_on_return' in settings) {
        schedulesReenableOnReturn.value = settings.schedules_reenable_on_return === '1';
      }
      if ('log_refresh_interval' in settings) {
        const parsed = parseInt(settings.log_refresh_interval, 10);
        logRefreshInterval.value = Number.isNaN(parsed) ? 10 : parsed;
      }
      if ('stats_refresh_interval' in settings) {
        const parsed = parseInt(settings.stats_refresh_interval, 10);
        statsRefreshInterval.value = parsed >= 1 ? parsed : DEFAULT_STATS_REFRESH_INTERVAL;
      }
      if ('enable_update_checks' in settings) {
        enableUpdateChecks.value = settings.enable_update_checks === '1';
      }
      if ('update_check_schedule' in settings) {
        updateCheckSchedule.value = settings.update_check_schedule || 'disabled';
      }
      if ('notify_on_updates' in settings) {
        notifyOnUpdates.value = settings.notify_on_updates === '1';
      }
      if ('update_check_exclude' in settings) {
        updateCheckExclude.value = settings.update_check_exclude || '';
      }
      if ('post_pull_action' in settings) {
        postPullAction.value = settings.post_pull_action || 'pull_only';
      }
      if ('update_concurrency' in settings) {
        const parsed = parseInt(settings.update_concurrency, 10);
        updateConcurrency.value = Number.isNaN(parsed) ? 3 : Math.min(5, Math.max(1, parsed));
      }
      if ('backup_destination' in settings) {
        backupDestination.value = settings.backup_destination || '/mnt/user/backups/docker-folders';
      }
      if ('default_retention_count' in settings) {
        const parsed = parseInt(settings.default_retention_count, 10);
        defaultRetentionCount.value = Number.isNaN(parsed) ? 7 : parsed;
      }
      if ('server_timezone' in settings) {
        serverTimezone.value = settings.server_timezone || null;
      }
      if ('use_tailscale_webui' in settings) {
        useTailscaleWebui.value = settings.use_tailscale_webui === '1';
      }
      if ('non_tailscale_webui_host' in settings) {
        nonTailscaleWebuiHost.value = parseNonTailscaleWebuiHost(settings.non_tailscale_webui_host);
      }
      if ('tailscale_enabled' in settings) {
        tailscaleEnabled.value = settings.tailscale_enabled === '1';
      }
      if ('tailscale_host_fqdn' in settings) {
        tailscaleHostFqdn.value = settings.tailscale_host_fqdn || null;
      }
      if ('tailscale_host_ip' in settings) {
        tailscaleHostIp.value = settings.tailscale_host_ip || null;
      }
      if ('tailscale_magicdns' in settings) {
        tailscaleMagicDns.value = settings.tailscale_magicdns || null;
      }
      if ('server_lan_ip' in settings) {
        serverLanIp.value = settings.server_lan_ip || null;
      }

      loaded.value = true;
    } catch (e) {
      console.error('Error fetching settings:', e);
    }
  }

  async function setDistinguishHealthy(value: boolean) {
    distinguishHealthy.value = value;

    try {
      await useBackend().settings.set('distinguish_healthy', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setSortMode(value: SortMode) {
    sortMode.value = value;

    try {
      await useBackend().settings.set('sort_mode', value);
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setSortFolders(value: boolean) {
    sortFolders.value = value;

    try {
      await useBackend().settings.set('sort_folders', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setShowStats(value: boolean) {
    showStats.value = value;

    try {
      await useBackend().settings.set('show_stats', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setShowFolderPorts(value: boolean) {
    showFolderPorts.value = value;

    try {
      await useBackend().settings.set('show_folder_ports', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setShowInlineLogs(value: boolean) {
    showInlineLogs.value = value;

    try {
      await useBackend().settings.set('show_inline_logs', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setEnableAdopt(value: boolean) {
    enableAdopt.value = value;

    try {
      await useBackend().settings.set('enable_adopt', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setConfirmStackAction(action: DestructiveStackAction, value: boolean) {
    confirmStackActions.value[action] = value;

    // On a failed save, go back to the saved value, so the dialog never stops
    // asking for a choice the server did not keep.
    try {
      const { ok } = await useBackend().settings.set(CONFIRM_SETTING_KEYS[action], value ? '1' : '0');
      if (ok) return;
      console.error(`Setting ${CONFIRM_SETTING_KEYS[action]} was not saved`);
    } catch (e) {
      console.error('Error saving setting:', e);
    }
    confirmStackActions.value[action] = !value;
  }

  /**
   * The last quick actions save, null when none is running. Saves run one at a
   * time, so the last pick also reaches the server last.
   */
  let quickActionsSave: Promise<unknown> | null = null;
  /** Counts the picks, so an older request can tell that a newer pick was made. */
  let quickActionPicks = 0;
  /** What the server has while saves run: a failed save goes back to this. */
  let quickActionsOnServer: string | null = null;

  /**
   * Save the container action buttons for every browser. The buttons change at
   * once; a failed save puts the old ones back and returns false.
   */
  function setQuickActions(setting: QuickActionSetting): Promise<boolean> {
    if (!quickActionsSave) quickActionsOnServer = savedQuickActionSetting();
    const value = formatQuickActionSetting(setting);
    applyQuickActionSetting(value);
    const pick = ++quickActionPicks;
    const save = (quickActionsSave ?? Promise.resolve()).then(() => sendQuickActions(value, pick));
    quickActionsSave = save;
    return save;
  }

  async function sendQuickActions(value: string, pick: number): Promise<boolean> {
    try {
      const { ok } = await useBackend().settings.set('quick_actions', value);
      if (ok) {
        quickActionsOnServer = value;
        return true;
      }
      console.error('Setting quick_actions was not saved');
    } catch (e) {
      console.error('Error saving setting:', e);
    } finally {
      if (pick === quickActionPicks) quickActionsSave = null;
    }
    // A later pick may already be on screen; leave that one to its own save.
    if (pick === quickActionPicks && savedQuickActionSetting() === value) applyQuickActionSetting(quickActionsOnServer);
    return false;
  }

  async function setEnableSecurityAdvisor(value: boolean) {
    enableSecurityAdvisor.value = value;

    try {
      await useBackend().settings.set('enable_security_advisor', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setLogRefreshInterval(value: number) {
    logRefreshInterval.value = value;

    try {
      await useBackend().settings.set('log_refresh_interval', String(value));
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setEnableUpdateChecks(value: boolean) {
    enableUpdateChecks.value = value;

    try {
      await useBackend().settings.set('enable_update_checks', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setUpdateCheckSchedule(value: string) {
    updateCheckSchedule.value = value;

    try {
      await useBackend().settings.set('update_check_schedule', value);
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setNotifyOnUpdates(value: boolean) {
    notifyOnUpdates.value = value;

    try {
      await useBackend().settings.set('notify_on_updates', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setUpdateCheckExclude(value: string) {
    updateCheckExclude.value = value;

    try {
      await useBackend().settings.set('update_check_exclude', value);
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setPostPullAction(value: string) {
    postPullAction.value = value;

    try {
      await useBackend().settings.set('post_pull_action', value);
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setUpdateConcurrency(value: number) {
    const clamped = Math.min(5, Math.max(1, Math.round(value)));
    updateConcurrency.value = clamped;

    try {
      await useBackend().settings.set('update_concurrency', String(clamped));
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setBackupDestination(value: string) {
    backupDestination.value = value;

    try {
      await useBackend().settings.set('backup_destination', value);
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setDefaultRetentionCount(value: number) {
    defaultRetentionCount.value = value;

    try {
      await useBackend().settings.set('default_retention_count', String(value));
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  async function setReplaceDockerSection(value: boolean) {
    replaceDockerSection.value = value;

    try {
      await useBackend().settings.set('replace_docker_section', value ? '1' : '0');
    } catch (e) {
      console.error('Error saving setting:', e);
    }
  }

  /** Render a unix timestamp in the server zone when it is known. */
  function formatServerTime(unixSeconds: number): string {
    return formatTimestamp(unixSeconds, serverTimezone.value);
  }

  return {
    distinguishHealthy,
    sortMode,
    sortFolders,
    setSortFolders,
    showStats,
    memoryPercentBasis,
    setQuickActions,
    replaceDockerSection,
    showFolderPorts,
    showInlineLogs,
    enableAdopt,
    enableSecurityAdvisor,
    confirmStackActions,
    setConfirmStackAction,
    schedulesReenableOnReturn,
    logRefreshInterval,
    statsRefreshInterval,
    enableUpdateChecks,
    updateCheckSchedule,
    notifyOnUpdates,
    updateCheckExclude,
    postPullAction,
    updateConcurrency,
    backupDestination,
    defaultRetentionCount,
    serverTimezone,
    formatServerTime,
    useTailscaleWebui,
    nonTailscaleWebuiHost,
    tailscaleEnabled,
    tailscaleHostFqdn,
    tailscaleHostIp,
    tailscaleMagicDns,
    serverLanIp,
    webuiUrlOptions,
    loaded,
    fetchSettings,
    setDistinguishHealthy,
    setSortMode,
    setShowStats,
    setShowFolderPorts,
    setShowInlineLogs,
    setEnableAdopt,
    setEnableSecurityAdvisor,
    setLogRefreshInterval,
    setEnableUpdateChecks,
    setUpdateCheckSchedule,
    setNotifyOnUpdates,
    setUpdateCheckExclude,
    setPostPullAction,
    setUpdateConcurrency,
    setBackupDestination,
    setDefaultRetentionCount,
    setReplaceDockerSection,
  };
});
