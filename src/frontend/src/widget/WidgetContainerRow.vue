<template>
  <div class="widget-row flex items-center gap-2 py-1 pl-2 pr-1 min-w-0" :class="{ 'opacity-60': busy }">
    <ContainerIcon
      v-if="showIcon"
      :src="container.icon || FALLBACK_CONTAINER_ICON"
      :alt="container.name"
      :halo-class="status.halo"
      :status-tooltip="status.tooltip"
      :href="null"
    />
    <span v-else class="inline-block size-2 rounded-full shrink-0 bg-(--halo-color)" :class="status.halo" :title="status.tooltip" />
    <!-- Name and tags share one column, so the tags wrap under the name instead
         of squeezing it. -->
    <span class="flex-1 min-w-0 flex flex-col items-start">
      <span class="max-w-full text-sm text-text truncate" :title="container.name">{{ container.name }}</span>
      <!-- Crashed is state, not a tag, so it shows whatever the tag setting. -->
      <span v-if="(showTags && hasTags) || status.crashed" class="flex flex-wrap items-center gap-1 mt-0.5">
        <span
          v-if="status.crashed"
          class="shrink-0 px-1.5 py-0.5 text-[10px] font-semibold rounded bg-error/15 text-error"
          :title="status.tooltip"
        >Crashed</span>
        <template v-if="showTags">
          <a
            v-if="hasUpdate && releaseNotesUrl"
            :href="releaseNotesUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="shrink-0 px-1.5 py-0.5 text-[10px] font-semibold rounded bg-warning/20 text-warning hover:bg-warning/30"
            title="View release notes"
          >Update</a>
          <span v-else-if="hasUpdate" class="shrink-0 px-1.5 py-0.5 text-[10px] font-semibold rounded bg-warning/20 text-warning">Update</span>
          <span
            v-if="restartCount >= RESTART_TAG_MIN"
            class="shrink-0 px-1.5 py-0.5 text-[10px] font-semibold font-mono rounded bg-error/15 text-error"
            :title="`${restartCount} restarts`"
          >{{ restartCount }} rst</span>
          <span
            v-if="failedSchedules.length"
            class="shrink-0 px-1.5 py-0.5 text-[10px] font-semibold rounded bg-error/15 text-error"
            :title="failedTitle"
          >Failed</span>
        </template>
      </span>
      <!-- A failed start, resume or stop shows whatever the tag setting, with
           Docker's reason on hover. Clicking dismisses it. -->
      <ActionFailureLine :container="container" class="max-w-full mt-0.5" />
      <PortProblemLine :container="container" class="max-w-full mt-0.5" />
    </span>
    <WidgetStatGauges
      v-if="showStats && isRunning"
      :title="statsTitle"
      :cpu="stats?.cpuPercent"
      :memory="memoryView?.percent"
      :memory-level="memoryView?.level"
    />
    <!-- Always rendered while the setting is on, disabled when there is no page
         to open, so every row's kebab lands in the same column. The disabled
         state is a span, not a link: `.icon-btn` only styles a and button, so
         it repeats that box (6px padding) as utilities. -->
    <template v-if="showWebui">
      <a
        v-if="webuiUrl"
        :href="webuiUrl"
        target="_blank"
        rel="noopener"
        class="icon-btn shrink-0 text-text"
        :title="`Open WebUI for ${container.name}`"
      ><IconGlobe :size="14" /></a>
      <span
        v-else
        class="inline-flex items-center justify-center p-[6px] shrink-0 text-text-secondary opacity-30"
        :title="webuiDisabledTitle"
      ><IconGlobe :size="14" /></span>
    </template>
    <svg
      v-if="busy"
      class="animate-spin h-3.5 w-3.5 shrink-0 text-text-secondary"
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      viewBox="0 0 24 24"
      aria-label="Working"
    >
      <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
      <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
    </svg>
    <!-- Start/Stop is always first; the quick buttons follow it. -->
    <button
      v-if="!busy"
      type="button"
      class="icon-btn shrink-0"
      :class="isRunning || isPaused ? (isPaused ? 'text-success' : 'text-error') : 'text-success'"
      :title="primary.label"
      :aria-label="`${primary.label} ${container.name}`"
      data-widget-primary
      @click="onSelect(primary.action)"
    >
      <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path :d="primary.icon" /></svg>
    </button>
    <QuickActionButtons :items="quickButtons" :container-name="container.name" :size="14" button-class="icon-btn shrink-0 text-text-secondary hover:text-text" @run="runQuickAction" />
    <KebabMenu
      :items="menuItems"
      :fit-viewport="false"
      :icon-size="14"
      button-class="icon-btn text-text-secondary hover:text-text"
      :button-title="`Actions for ${container.name}`"
      @select="onSelect"
      @track="recordQuickAction"
      @open-change="(open, bottom) => emit('menu-open-change', open, bottom)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import ContainerIcon from '@/components/docker/ContainerIcon.vue';
import ActionFailureLine from '@/components/docker/ActionFailureLine.vue';
import PortProblemLine from '@/components/docker/PortProblemLine.vue';
import WidgetStatGauges from './WidgetStatGauges.vue';
import IconGlobe from '@/components/icons/IconGlobe.vue';
import QuickActionButtons, { type QuickActionButton } from '@/components/docker/QuickActionButtons.vue';
import KebabMenu, { type KebabMenuItem } from '@/components/KebabMenu.vue';
import { useDockerStore, type Container } from '@/stores/docker';
import { useSettingsStore } from '@/stores/settings';
import { useStatsStore } from '@/stores/stats';
import { useUpdatesStore } from '@/stores/updates';
import type { Schedule } from '@/types/schedule';
import { containerEditUrl, containerStatus, containerWebuiUrl, FALLBACK_CONTAINER_ICON, openContainerTerminal } from '@/utils/containerDisplay';
import { QUICK_ACTIONS, QUICK_ACTION_SLOTS, recordQuickAction, resolveQuickActions, type QuickActionId } from '@/utils/quickActions';
import { CONSOLE_ICON, EDIT_ICON, LOGS_ICON } from '@/utils/menuIcons';
import { useNarrowFrame } from './useNarrowFrame';
import { formatPercent } from '@/utils/format';
import { memoryPercentView } from '@/utils/memoryPercent';
import { releaseIndexUrl } from '@/utils/updateUnits';

/** One or two restarts are often a deliberate restart. Three or more point at a restart loop. */
const RESTART_TAG_MIN = 3;

const props = defineProps<{
  container: Container;
  distinguishHealthy: boolean;
  showIcon: boolean;
  showWebui: boolean;
  showStats: boolean;
  showTags: boolean;
  /** Enabled schedules for this container or its stack whose last run failed. */
  failedSchedules: Schedule[];
}>();

const emit = defineEmits<{
  'menu-open-change': [open: boolean, bottom: number];
}>();

const dockerStore = useDockerStore();
const settingsStore = useSettingsStore();
const statsStore = useStatsStore();
const updatesStore = useUpdatesStore();

const busy = ref(false);

const status = computed(() => containerStatus(props.container, props.distinguishHealthy));
const isRunning = computed(() => props.container.state === 'running');
const isPaused = computed(() => props.container.state === 'paused');
const isCompose = computed(() => !!props.container.labels?.['com.docker.compose.project']);
const editUrl = computed(() => containerEditUrl(props.container));
// Only while running, the same rule as the Folders page card: a stopped container serves no page.
const webuiUrl = computed(() => (props.showWebui && isRunning.value ? containerWebuiUrl(props.container) : null));
// The two reasons the icon is disabled need different wording, because "no
// WebUI configured" is wrong for a configured container that is stopped.
const webuiDisabledTitle = computed(() =>
  containerWebuiUrl(props.container)
    ? `${props.container.name} is not running, so its WebUI is unavailable.`
    : "No WebUI configured. Set the WebUI field in the container's Unraid template to enable this.",
);

// Stats are registered by WidgetApp for every running container, not per row:
// the all-running total needs them while a folder is collapsed, and a row
// unregistering on unmount would drop an id the total still reads.
const stats = computed(() => (props.showStats ? statsStore.getStats(props.container.id) : null));
const restartCount = computed(() => stats.value?.restartCount ?? 0);
const memoryView = computed(() => (stats.value ? memoryPercentView(stats.value, settingsStore.memoryPercentBasis) : null));
const statsTitle = computed(() =>
  stats.value && memoryView.value
    ? `CPU ${formatPercent(stats.value.cpuPercent)} · Memory ${formatPercent(memoryView.value.percent)} ${memoryView.value.suffix}. ${memoryView.value.title}`
    : 'Loading stats',
);
const hasUpdate = computed(() => settingsStore.enableUpdateChecks && updatesStore.hasUpdate(props.container.image));
const releaseNotesUrl = computed(() => releaseIndexUrl(updatesStore.updates[props.container.image]));
const hasTags = computed(
  () => hasUpdate.value || restartCount.value >= RESTART_TAG_MIN || props.failedSchedules.length > 0,
);
const failedTitle = computed(() =>
  props.failedSchedules.map((s) => `${s.name}: ${s.last_run_message || 'failed'}`).join('\n'),
);

const START = { label: 'Start', icon: 'M6 4l14 8-14 8z', action: 'start' };
const primary = computed(() =>
  isPaused.value ? { ...START, label: 'Resume', action: 'resume' }
  : isRunning.value ? { label: 'Stop', icon: 'M6 6h12v12H6z', action: 'stop' }
  : START,
);

const menuItems = computed<KebabMenuItem[]>(() => [
  { label: 'Start', icon: START.icon, action: 'start', class: 'text-success', show: !isRunning.value && !isPaused.value, disabled: busy.value },
  { label: 'Resume', icon: START.icon, action: 'resume', class: 'text-success', show: isPaused.value, disabled: busy.value },
  { label: 'Stop', icon: 'M6 6h12v12H6z', action: 'stop', class: 'text-error', show: isRunning.value, disabled: busy.value },
  // `href` is empty for an unmanaged container, so KebabMenu falls through to
  // its button branch, which is the only one that honours disabled/title.
  {
    label: 'Edit',
    icon: EDIT_ICON,
    href: editUrl.value || '',
    track: 'edit',
    disabled: !editUrl.value,
    title: editUrl.value ? undefined : 'Only available for containers that Unraid manages.',
  },
  { label: 'Console', icon: CONSOLE_ICON, action: 'console', track: 'console', show: isRunning.value && !isCompose.value },
  { label: 'Logs', icon: LOGS_ICON, action: 'logs', track: 'logs', show: !isCompose.value },
]);

// The widget runs only the quick actions it has a handler for. Force Update,
// Check for Updates and Schedules need dialogs that live on the Folders page.
const availableQuickActions = computed<QuickActionId[]>(() => {
  const ok: Partial<Record<QuickActionId, boolean>> = {
    edit: !!editUrl.value,
    logs: !isCompose.value,
    console: isRunning.value && !isCompose.value,
  };
  return QUICK_ACTIONS.map((a) => a.id).filter((id) => ok[id]);
});

// A narrow tile has room for one button beside Start/Stop.
const narrow = useNarrowFrame();
const quickButtons = computed<QuickActionButton[]>(() =>
  resolveQuickActions(availableQuickActions.value, narrow.value ? 1 : QUICK_ACTION_SLOTS).map((id) => {
    const meta = QUICK_ACTIONS.find((a) => a.id === id)!;
    return { id, label: meta.label, icon: meta.icon, ...(id === 'edit' && editUrl.value ? { href: editUrl.value } : {}) };
  }),
);

function runQuickAction(id: QuickActionId) {
  recordQuickAction(id);
  // An Edit link navigates itself.
  if (id !== 'edit') onSelect(id);
}

async function run(action: (id: string) => Promise<boolean>) {
  busy.value = true;
  try {
    await action(props.container.id);
  } finally {
    busy.value = false;
  }
}

function onSelect(action: string) {
  if (action === 'start') void run(dockerStore.startContainer);
  else if (action === 'resume') void run(dockerStore.resumeContainer);
  else if (action === 'stop') void run(dockerStore.stopContainer);
  else if (action === 'logs') openContainerTerminal(props.container.name, 'logs');
  else if (action === 'console') openContainerTerminal(props.container.name, 'console');
}
</script>
