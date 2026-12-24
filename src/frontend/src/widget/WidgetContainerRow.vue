<template>
  <div class="widget-row min-w-0" :class="{ 'opacity-60': busy }">
  <div class="flex items-center gap-2 py-1 pl-2 pr-1 min-w-0">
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
        rel="noopener noreferrer"
        class="icon-btn shrink-0 text-text"
        :title="webuiTitle"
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
    <!-- Start/Stop and Restart are quick actions like the rest. -->
    <QuickActionButtons :disabled="busy" :items="quickButtons" :container-name="container.name" :size="14" button-class="icon-btn shrink-0" unavailable-class="items-center justify-center p-[6px] shrink-0 rounded" @run="runQuickAction" />
    <KebabMenu
      :items="menuItems"
      :fit-viewport="false"
      :icon-size="14"
      button-class="icon-btn text-text-secondary hover:text-text"
      :button-title="`Actions for ${container.name}`"
      @select="onSelect"
      @track="trackQuick"
      @open-change="(open, bottom) => emit('menu-open-change', open, bottom)"
    />
  </div>
    <!-- Stop and Restart ask first, with the card's wording. The Folders page
         dialog is drawn by Folders.page in the parent, and the dashboard tile
         has no such handler, so the confirm sits inline under the row. -->
    <div v-if="confirmAction" class="flex flex-wrap items-center gap-2 py-1 pl-2 pr-1 text-sm text-text" role="alertdialog" :aria-label="confirmConfig.title" @keydown.esc="confirmAction = null">
      <span class="flex-1 min-w-[8rem] break-words">{{ confirmConfig.message }}</span>
      <button ref="cancelBtn" type="button" class="nav-btn" @click="confirmAction = null">Cancel</button>
      <button type="button" class="nav-btn" :class="confirmConfig.variant === 'danger' ? 'warning' : 'active'" @click="handleConfirm">{{ confirmConfig.label }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import ContainerIcon from '@/components/docker/ContainerIcon.vue';
import ActionFailureLine from '@/components/docker/ActionFailureLine.vue';
import PortProblemLine from '@/components/docker/PortProblemLine.vue';
import WidgetStatGauges from './WidgetStatGauges.vue';
import IconGlobe from '@/components/icons/IconGlobe.vue';
import QuickActionButtons from '@/components/docker/QuickActionButtons.vue';
import KebabMenu, { type KebabMenuItem } from '@/components/KebabMenu.vue';
import { useDockerStore, type Container } from '@/stores/docker';
import { useSettingsStore } from '@/stores/settings';
import { useStatsStore } from '@/stores/stats';
import { useUpdatesStore } from '@/stores/updates';
import type { Schedule } from '@/types/schedule';
import { containerEditUrl, containerStatus, containerWebuiDisabledTitle, containerWebuiUrl, FALLBACK_CONTAINER_ICON, networkOwnerOf, openContainerTerminal, resolveTailscaleWebuiUrl } from '@/utils/containerDisplay';
import { WIDGET_QUICK_ACTIONS, coreQuickMenuItems, coreQuickUnavailable, quickCommand, quickNeedsConfirm, recordQuickAction, resolveQuickActions, toQuickButtons, topMenuItems, visibleQuickIds, withoutTop, type QuickActionId } from '@/utils/quickActions';
import { useNarrowFrame } from './useNarrowFrame';
import { formatPercent } from '@/utils/format';
import { memoryPercentView } from '@/utils/memoryPercent';
import { releaseIndexUrl } from '@/utils/updateUnits';

const EDIT_HINT = 'Only available for containers that Unraid manages.';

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
const isCompose = computed(() => !!props.container.labels?.['com.docker.compose.project']);
const editUrl = computed(() => containerEditUrl(props.container));
const webuiOptions = computed(() => ({
  ...settingsStore.webuiUrlOptions,
  networkOwner: networkOwnerOf(props.container, dockerStore.containers),
}));
// Only while running, the same rule as the Folders page card: a stopped container serves no page.
const webuiUrl = computed(() =>
  props.showWebui && isRunning.value ? containerWebuiUrl(props.container, webuiOptions.value) : null,
);
const webuiTitle = computed(() => {
  const tsUrl = settingsStore.useTailscaleWebui ? resolveTailscaleWebuiUrl(props.container) : null;
  return tsUrl && webuiUrl.value === tsUrl
    ? `Open Tailscale WebUI for ${props.container.name}`
    : `Open WebUI for ${props.container.name}`;
});
// The two reasons the icon is disabled need different wording, because "no
// WebUI configured" is wrong for a configured container that is stopped.
const webuiDisabledTitle = computed(() =>
  containerWebuiDisabledTitle(props.container, webuiOptions.value),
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

// The slot actions come first, then a divider, then the rest. Every entry
// is tagged with its id so the kebab counts a pick like a button press.
const quickMenuItems = computed(() =>
  coreQuickMenuItems({
    state: props.container.state,
    compose: isCompose.value,
    busy: busy.value,
    // `href` is empty for an unmanaged container, so KebabMenu falls through to
    // its button branch, which is the only one that honours disabled/title.
    edit: {
      href: editUrl.value || '',
      disabled: !editUrl.value,
      title: editUrl.value ? undefined : EDIT_HINT,
    },
  }),
);

const menuItems = computed<KebabMenuItem[]>(() => {
  const q = quickMenuItems.value;
  return [
    ...topMenuItems(quickIds.value, q, quickUnavailable.value),
    ...withoutTop(WIDGET_QUICK_ACTIONS.map((id) => q[id]), quickIds.value),
  ];
});

// The widget's own slots: only the quick actions it has a handler for. Force
// Update, Check for Updates and Schedules need dialogs that live on the
// Folders page. A slot that does not fit this container is greyed out.
const quickIds = computed(() => resolveQuickActions('widget'));
const quickUnavailable = computed(() =>
  coreQuickUnavailable({ running: isRunning.value, compose: isCompose.value, editHint: editUrl.value ? undefined : EDIT_HINT }),
);
// A narrow tile has room for fewer buttons; the kebab still lists every slot action.
const narrow = useNarrowFrame();
const quickButtons = computed(() => toQuickButtons(visibleQuickIds(quickIds.value, narrow.value), { editUrl: editUrl.value || undefined, state: props.container.state, unavailable: quickUnavailable.value }));

const confirmAction = ref<'stop' | 'restart' | null>(null);

const cancelBtn = ref<HTMLButtonElement | null>(null);
// Focus the safe choice, and drop a prompt the container's state has outrun.
watch(confirmAction, (a) => { if (a) void nextTick(() => cancelBtn.value?.focus()); });
watch(() => [props.container.id, props.container.state], () => { confirmAction.value = null; });

// Same title, message and button labels as the Folders page card.
const confirmConfig = computed(() =>
  confirmAction.value === 'restart'
    ? { title: 'Restart Container', message: `Restart "${props.container.name}"?`, label: 'Restart', variant: 'default' as const }
    : { title: 'Stop Container', message: `Stop "${props.container.name}"?`, label: 'Stop', variant: 'danger' as const },
);

// Stop and Restart count once confirmed (handleConfirm), not when picked.
function trackQuick(id: string) {
  if (!quickNeedsConfirm(quickCommand(id as QuickActionId, props.container.state))) recordQuickAction(id);
}

function handleConfirm() {
  const action = confirmAction.value;
  confirmAction.value = null;
  if (action === 'stop') recordQuickAction('start-stop');
  else if (action === 'restart') recordQuickAction('restart');
  if (action) void run(action === 'stop' ? dockerStore.stopContainer : dockerStore.restartContainer);
}

function runQuickAction(id: QuickActionId) {
  trackQuick(id);
  // An Edit link navigates itself.
  if (id !== 'edit') onSelect(quickCommand(id, props.container.state));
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
  if (quickNeedsConfirm(action)) confirmAction.value = action;
  else if (action === 'start') void run(dockerStore.startContainer);
  else if (action === 'resume') void run(dockerStore.resumeContainer);
  else if (action === 'logs') openContainerTerminal(props.container.name, 'logs');
  else if (action === 'console') openContainerTerminal(props.container.name, 'console');
}
</script>
