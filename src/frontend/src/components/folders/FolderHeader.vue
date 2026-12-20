<template>
  <div
    class="folder-header relative flex justify-between items-center px-3 py-3 sm:px-6 sm:py-4 bg-bg rounded-sm mb-2 cursor-pointer select-none hover:bg-bg-card transition"
    :class="{ 'z-50': menuOpen }"
    @click="$emit('toggle-collapse')"
  >
    <!-- Folder-color tint fading to transparent on the right (the sanctioned
         gradient exception in DESIGN.md §2): faint when collapsed, full
         strength when expanded. Same gradient at two opacities so the change
         animates smoothly. Content wrappers below are positioned so they
         paint on top. -->
    <div
      class="absolute inset-0 rounded-sm pointer-events-none transition-opacity duration-200"
      :class="collapsed ? 'opacity-40' : 'opacity-100'"
      :style="{ background: `linear-gradient(to right, ${folderTint}, transparent)` }"
    ></div>
    <div class="relative flex items-center gap-2 flex-1 min-w-0">
      <DragHandle v-if="!dragLocked" handle-class="folder-drag-handle shrink-0 text-text-secondary cursor-grab active:cursor-grabbing" />
      <!-- The negative margin is important (-m-1.5!) because the Unraid reset
           `#unraid-docker-folders-modern button:not(.nav-btn) { margin: 0 }`
           is unlayered and beats the layered utility. Without it the padding
           of .icon-btn pushes the title 12px right.
           The keyboard and screen reader control for the toggle. The rest of the
           header still toggles on a mouse click. @click.stop keeps one toggle
           per activation: the click would otherwise bubble to the header.
           Space clicks once on keyup. A held Enter makes the browser repeat
           the click, so a repeated Enter keydown is cancelled. -->
      <button
        type="button"
        class="icon-btn -m-1.5! shrink-0"
        :aria-expanded="!collapsed"
        :aria-label="`${collapsed ? 'Expand' : 'Collapse'} folder ${folder.name}`"
        @keydown.enter="(e: KeyboardEvent) => e.repeat && e.preventDefault()"
        @click.stop="emit('toggle-collapse')"
      >
        <ChevronIcon :expanded="!collapsed" />
      </button>
      <div
        v-if="containerIcons.length > 0"
        class="hidden sm:grid shrink-0 gap-0.5 mr-2"
        :class="containerIcons.length > 1 ? 'grid-cols-2 w-9 h-9' : 'grid-cols-1 w-9 h-9'"
      >
        <img v-for="(icon, i) in containerIcons" :key="i" :src="icon" alt="" class="w-full h-full object-contain rounded-sm" />
      </div>
      <h2 class="text-sm font-semibold text-text mr-1 truncate min-w-0">{{ folder.name }}</h2>
      <span
        v-if="folder.compose_project"
        class="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 bg-info/15 text-info rounded text-[11px] font-medium tracking-wide uppercase mr-1"
        :title="`Auto-grouped from compose project: ${folder.compose_project}`"
      >
        <IconComposeStack :size="12" />
        Compose
      </span>
      <ComposeControls
        v-if="folder.compose_project"
        :project-name="folder.compose_project"
        :folder="folder"
        class="hidden sm:flex"
        @edit-compose="(p) => emit('edit-compose', p)"
        @compose-up="(p) => emit('compose-up', p)"
        @compose-recompose="(p) => emit('compose-recompose', p)"
        @compose-down="(p) => emit('compose-down', p)"
        @schedules="(type, id) => emit('schedules', type, id)"
      />
      <span class="shrink-0 inline-flex items-center justify-center min-w-6 h-6 px-2 rounded-full text-xs font-semibold ml-1" :class="runningCount > 0 ? 'bg-primary text-primary-text' : 'bg-border text-text-secondary'" :title="`${runningCount} running / ${existingContainerCount} total`">
        {{ runningCount }}/{{ existingContainerCount }}
      </span>
      <span v-if="crashedCount > 0" class="shrink-0 inline-flex items-center justify-center min-w-6 h-6 px-2 rounded-full text-xs font-semibold ml-1 bg-error/15 text-error" :title="crashedTitle">
        <span class="hidden sm:inline">{{ crashedCount }} crashed</span>
        <span class="sm:hidden">{{ crashedCount }}</span>
      </span>
      <span v-if="folderUpdateCount > 0" class="shrink-0 inline-flex items-center justify-center min-w-6 h-6 px-2 rounded-full text-xs font-semibold ml-1 bg-warning/20 text-warning" :title="`${folderUpdateCount} update(s) available`">
        <span class="hidden sm:inline">{{ folderUpdateCount }} update{{ folderUpdateCount > 1 ? 's' : '' }}</span>
        <span class="sm:hidden">{{ folderUpdateCount }}</span>
      </span>
      <!-- The kebab item that starts this check disappears with the menu, so
           the only sign it is running has to live in the always-visible header. -->
      <span v-if="folderCheckingUpdates" class="shrink-0 inline-flex items-center gap-1 h-6 px-2 ml-1 text-xs text-text-secondary" title="Checking for image updates">
        <svg class="animate-spin h-3.5 w-3.5" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg>
        <span class="hidden sm:inline">Checking…</span>
      </span>
      <span v-if="collapsed && collapsedPorts" class="hidden sm:inline text-[11px] text-text font-mono ml-2 truncate">Ports: {{ collapsedPorts }}</span>
      <!-- Folder total stats loading -->
      <div v-if="collapsed && settingsStore.showStats && !folderStats && runningCount > 0" class="hidden md:block ml-auto mr-4 shrink-0 w-[140px] space-y-0.5">
        <StatsBar label="CPU" :percent="null" size="inline" />
        <StatsBar label="MEM" :percent="null" size="inline" />
      </div>
      <!-- Folder total stats, as a share of the host -->
      <div v-if="collapsed && settingsStore.showStats && folderStats" class="hidden md:block ml-auto mr-4 shrink-0 w-[140px] space-y-0.5" @click.stop>
        <StatsBar label="CPU" :percent="folderStats.cpuPercent" size="inline" />
        <StatsBar label="MEM" :percent="folderStats.memPercent" size="inline" :title="folderStats.memTitle" />
      </div>
    </div>
    <div class="relative flex items-center gap-2 sm:gap-3 shrink-0" @click.stop>
      <button
        class="p-1.5 rounded cursor-pointer transition relative"
        :class="hideStopped ? 'text-text' : 'text-text-secondary hover:text-text'"
        :title="hideStopped ? 'Show stopped containers' : 'Hide stopped containers'"
        @click="$emit('toggle-hide-stopped')"
      >
        <svg v-if="hideStopped" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
          <line x1="1" y1="1" x2="23" y2="23" />
        </svg>
        <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
        <span v-if="hideStopped && hiddenCount > 0" class="absolute -top-1 -right-1 flex items-center justify-center min-w-4 h-4 px-1 bg-text-secondary text-white rounded-full text-[10px] font-bold">{{ hiddenCount }}</span>
      </button>
      <span class="p-1.5 rounded" :class="allAutostart ? 'text-success' : 'text-text-secondary opacity-30'" :title="allAutostart ? 'All containers set to autostart' : 'Not all containers set to autostart'"><IconAutostart :size="16" /></span>
    <KebabMenu
      ref="kebabMenu"
      :items="folderMenuItems"
      button-title="Folder actions"
      button-class="p-2 border-none rounded cursor-pointer transition text-text-secondary hover:text-text"
      @select="handleMenuSelect"
    />
    </div>
  </div>
  <InputModal
    :is-open="showDelayModal"
    title="Folder Autostart Delay"
    :description="`Set delay before all containers in &quot;${folder.name}&quot; start automatically (in seconds).`"
    :initial-value="String(folderAutostartDelay)"
    placeholder="0"
    suffix="Seconds to wait before starting containers on boot. Applied to all containers in this folder."
    input-type="number"
    confirm-label="Save"
    @confirm="handleFolderDelayConfirm"
    @cancel="showDelayModal = false"
  />
</template>

<script setup lang="ts">
import { computed, inject, ref, type Ref } from 'vue';
import { useDockerStore } from '@/stores/docker';
import { useFolderStore } from '@/stores/folders';
import { useSettingsStore } from '@/stores/settings';
import { formatBytes } from '@/utils/format';
import { useStatsStore, type ContainerStats } from '@/stores/stats';
import { aggregateStats } from '@/utils/aggregateStats';
import { useUpdatesStore } from '@/stores/updates';
import { useComposeStore } from '@/stores/compose';
import { useFolderRunningState } from '@/composables/useFolderRunningState';
import KebabMenu from '@/components/KebabMenu.vue';
import type { KebabMenuItem } from '@/components/KebabMenu.vue';
import { byLabel } from '@/utils/menu';
import { AUTOSTART_ICON, CLOSE_ICON, DOWNLOAD_ICON, EDIT_ICON, GEAR_ICON, PLAY_ICON, REFRESH_ICON, STOPWATCH_ICON, TRASH_ICON } from '@/utils/menuIcons';
import { stackActionItems } from '@/utils/stackMenu';
import ComposeControls from '@/components/compose/ComposeControls.vue';
import StatsBar from '@/components/common/StatsBar.vue';
import DragHandle from '@/components/common/DragHandle.vue';
import ChevronIcon from '@/components/common/ChevronIcon.vue';
import IconAutostart from '@/components/icons/IconAutostart.vue';
import IconComposeStack from '@/components/icons/IconComposeStack.vue';
import InputModal from '@/components/InputModal.vue';
import type { Folder } from '@/types/folder';
import { SORT_MODE_OPTIONS } from '@/types/folder';
import { effectiveSortMode } from '@/utils/sortMode';

const dragLocked = inject<Ref<boolean>>('dragLocked', ref(false));

const kebabMenu = ref<InstanceType<typeof KebabMenu> | null>(null);
const menuOpen = computed(() => kebabMenu.value?.menuOpen ?? false);

interface Props {
  folder: Folder;
  /** Shown state, not the saved one: a filter can hold a collapsed folder open. */
  collapsed: boolean;
  hideStopped?: boolean;
  hiddenCount?: number;
}

const props = withDefaults(defineProps<Props>(), {
  hideStopped: false,
  hiddenCount: 0,
});

// Faint tint of the folder's color for the expanded-state background.
const folderTint = computed(
  () => `color-mix(in srgb, ${props.folder.color || 'var(--header-background, #ff8c2f)'} 12%, transparent)`
);

const emit = defineEmits<{
  'toggle-collapse': [];
  'toggle-hide-stopped': [];
  edit: [];
  delete: [];
  'update-folder': [];
  'edit-compose': [project: string];
  'compose-recompose': [project: string];
  'compose-down': [project: string];
  'compose-remove': [project: string];
  'compose-pull': [project: string];
  'compose-up': [project: string];
  schedules: [targetType: string, targetId: string];
}>();

const updatesStore = useUpdatesStore();
const composeStore = useComposeStore();

const folderUpdateCount = computed(() => {
  if (!settingsStore.enableUpdateChecks) return 0;
  let count = 0;
  for (const assoc of props.folder.containers) {
    const container = dockerStore.containers.find((c) => c.name === assoc.container_name);
    if (container && updatesStore.hasUpdate(container.image)) {
      count++;
    }
  }
  return count;
});

const composeStack = computed(() =>
  props.folder.compose_project ? composeStore.getStackByProject(props.folder.compose_project) : null
);

// Unique images of containers that actually exist in this folder / stack
const folderImages = computed(() => {
  const images = new Set<string>();
  for (const c of existingContainers.value) {
    if (c.image) images.add(c.image);
  }
  return [...images];
});

const folderUpdateCheckRunning = computed(() =>
  folderImages.value.some((image) => updatesStore.isCheckingImage(image))
);

const folderCheckingUpdates = computed(() =>
  folderImages.value.some((image) => updatesStore.isTargetedCheck(image))
);

// Drive from actual docker state so stale compose metadata can't claim "running".
const {
  existingContainers,
  runningCount,
  crashedContainers,
  totalCount: existingContainerCount,
  isRunning,
} = useFolderRunningState(() => props.folder);

const crashedCount = computed(() => crashedContainers.value.length);
const crashedTitle = computed(() => crashedContainers.value.map((c) => `${c.name}: ${c.status}`).join('\n'));

const allAutostart = computed(() => {
  if (existingContainers.value.length === 0) return false;
  return existingContainers.value.every((c) => c.autostart === true);
});

const folderAutostartDelay = computed(() => {
  const delays = existingContainers.value
    .filter((c) => c.managed === 'dockerman')
    .map((c) => c.autostartDelay);
  if (delays.length === 0) return 0;
  // Show common delay if all the same, otherwise 0
  return delays.every((d) => d === delays[0]) ? delays[0] : 0;
});


/**
 * The folder kebab: a pending-update alert at the top level, then three
 * submenus in alphabetical order. Actions work on the containers and the
 * stack, Folder Options changes how the folder behaves, and Sort orders its
 * containers. A submenu with nothing to show hides itself (KebabMenu).
 */
const folderMenuItems = computed<KebabMenuItem[]>(() => {
  const items: KebabMenuItem[] = [];

  if (folderUpdateCount.value > 0) {
    items.push(
      {
        label: `Apply Update (${folderUpdateCount.value})`,
        icon: DOWNLOAD_ICON,
        action: 'update-folder',
        class: 'text-warning hover:text-warning',
      },
      { divider: true },
    );
  }

  items.push(
    { label: 'Actions', icon: PLAY_ICON, children: actionItems.value },
    { label: 'Folder Options', icon: GEAR_ICON, children: optionItems.value },
    { label: 'Sort', icon: 'M3 16l4 4 4-4|M7 20V4|M11 4h10|M11 8h7|M11 12h4', children: sortItems.value },
  );

  return items;
});

// Also off while a stop or down runs on this stack, from here or the stacks pane.
function composeAvailability(project: string) {
  return { composeDisabled: composeStore.stackActionsDisabled(project), composeReason: composeStore.stackDisabledReason(project) };
}

/** Things that act on the folder's containers or images right now. */
const actionItems = computed<KebabMenuItem[]>(() => {
  const items: KebabMenuItem[] = [];

  // The `loaded` half mirrors the header button: until settings land we don't
  // know whether update checks are on, so show the entry disabled instead of
  // letting the menu grow once the fetch resolves. The image-count half is
  // data about this folder, not a capability, so it still hides the entry.
  const updateChecksUnknownOrOn = !settingsStore.loaded || settingsStore.enableUpdateChecks;
  if (updateChecksUnknownOrOn && folderImages.value.length > 0) {
    items.push({
      label: folderUpdateCheckRunning.value ? 'Checking for Updates…' : 'Check for Updates',
      icon: REFRESH_ICON,
      action: 'check-updates',
      disabled: !settingsStore.loaded,
      title: settingsStore.loaded ? undefined : 'Loading settings…',
    });
  }

  if (props.folder.compose_project) {
    const { composeDisabled, composeReason } = composeAvailability(props.folder.compose_project);
    items.push(...stackActionItems({
      running: isRunning.value,
      disabled: composeDisabled,
      reason: composeReason,
      pluginInstalled: composeStore.composePluginInstalled,
    }));
  }

  return byLabel(items);
});

/**
 * One row per sort mode (KebabMenu has no native radio/select item type).
 * The active one is marked with the primary color and a bold label. A folder
 * on 'manual' follows the toolbar sort (see effectiveSortMode), so when the
 * toolbar is not manual that row says so.
 */
const sortItems = computed<KebabMenuItem[]>(() => {
  // What a folder left on 'manual' renders as right now.
  const manualResolvesTo = SORT_MODE_OPTIONS.find((o) => o.value === effectiveSortMode('manual', settingsStore.sortMode));
  return SORT_MODE_OPTIONS.map((opt) => {
    const followsToolbar = opt.value === 'manual' && manualResolvesTo && manualResolvesTo.value !== 'manual';
    return {
      label: followsToolbar ? `Toolbar sort: ${manualResolvesTo.label}` : opt.label,
      icon: opt.icon,
      action: `sort:${opt.value}`,
      class: props.folder.sort_mode === opt.value ? 'text-primary font-semibold' : '',
    };
  });
});

/** Settings for the folder and its stack's autostart, and deleting it. */
const optionItems = computed<KebabMenuItem[]>(() => {
  const items: KebabMenuItem[] = [{ label: 'Edit Folder', icon: EDIT_ICON, action: 'edit' }];

  if (props.folder.compose_project) {
    const { composeDisabled, composeReason } = composeAvailability(props.folder.compose_project);
    items.push(
      { label: composeStack.value?.autostart ? 'Disable Stack Autostart' : 'Enable Stack Autostart', icon: REFRESH_ICON, action: 'compose-toggle-autostart', disabled: composeDisabled, title: composeReason },
    );
  }

  // Autostart controls for non-compose folders with dockerman containers
  const hasDockermanContainers = props.folder.containers.some((assoc) => {
    const c = dockerStore.containers.find((c) => c.name === assoc.container_name);
    return c?.managed === 'dockerman';
  });
  if (hasDockermanContainers && !props.folder.compose_project) {
    items.push(
      { label: allAutostart.value ? 'Disable Autostart (all)' : 'Enable Autostart (all)', icon: AUTOSTART_ICON, action: 'toggle-folder-autostart', class: allAutostart.value ? 'text-success' : '' },
      { label: `Autostart Delay: ${folderAutostartDelay.value}s`, icon: STOPWATCH_ICON, action: 'set-folder-autostart-delay', show: allAutostart.value },
    );
  }

  // Delete stays last, under its own divider, wherever the rest sorts to.
  // Remove Stack sits beside it: it deletes the folder too, and can take the
  // stack's containers and images down first.
  const project = props.folder.compose_project;
  const busy = project ? composeStore.isStackBusy(project) : false;
  return [
    ...byLabel(items),
    { divider: true },
    {
      label: 'Remove Stack',
      icon: CLOSE_ICON,
      action: 'compose-remove',
      show: composeStack.value !== null && composeStack.value !== undefined,
      disabled: busy,
      title: busy ? 'Wait for the running action on this stack to finish' : 'Remove the stack from Docker Folders, and optionally its containers and images',
      class: 'hover:text-error',
    },
    { label: 'Delete Folder', icon: TRASH_ICON, action: 'delete', class: 'hover:text-error' },
  ];
});

async function handleMenuSelect(action: string) {
  if (action === 'edit') emit('edit');
  else if (action === 'delete') emit('delete');
  else if (action === 'update-folder') emit('update-folder');
  else if (action.startsWith('sort:')) {
    const mode = action.slice('sort:'.length) as Folder['sort_mode'];
    await folderStore.updateFolder(props.folder.id, { sort_mode: mode });
  }
  else if (action === 'check-updates') {
    if (!folderUpdateCheckRunning.value) {
      await updatesStore.checkImagesForUpdates(folderImages.value);
    }
  }
  else if (action === 'compose-up' && props.folder.compose_project) {
    emit('compose-up', props.folder.compose_project);
  } else if (action === 'compose-stop' && props.folder.compose_project) {
    await composeStore.runStackAction(props.folder.compose_project, 'stop');
  } else if (action === 'compose-pull' && props.folder.compose_project) {
    emit('compose-pull', props.folder.compose_project);
  } else if (action === 'compose-recompose' && props.folder.compose_project) {
    emit('compose-recompose', props.folder.compose_project);
  } else if (action === 'compose-remove' && props.folder.compose_project) {
    emit('compose-remove', props.folder.compose_project);
  } else if (action === 'compose-edit' && props.folder.compose_project) {
    emit('edit-compose', props.folder.compose_project);
  } else if (action === 'compose-toggle-autostart' && props.folder.compose_project && composeStack.value) {
    await composeStore.setAutostart(props.folder.compose_project, !composeStack.value.autostart);
  } else if (action === 'toggle-folder-autostart') {
    const enable = !allAutostart.value;
    const names = props.folder.containers
      .map((a) => dockerStore.containers.find((c) => c.name === a.container_name))
      .filter((c) => c?.managed === 'dockerman')
      .map((c) => c!.name);
    await Promise.all(names.map((n) => dockerStore.toggleAutostart(n, enable)));
  } else if (action === 'set-folder-autostart-delay') {
    showDelayModal.value = true;
  }
}

const showDelayModal = ref(false);

async function handleFolderDelayConfirm(value: string) {
  const delay = Math.max(0, parseInt(value) || 0);
  const names = props.folder.containers
    .map((a) => dockerStore.containers.find((c) => c.name === a.container_name))
    .filter((c) => c?.managed === 'dockerman')
    .map((c) => c!.name);
  await Promise.all(names.map((n) => dockerStore.toggleAutostart(n, true, delay)));
  showDelayModal.value = false;
}

const dockerStore = useDockerStore();
const folderStore = useFolderStore();
const settingsStore = useSettingsStore();
const statsStore = useStatsStore();

const collapsedPorts = computed(() => {
  if (!settingsStore.showFolderPorts) return '';
  const ports: number[] = [];
  for (const assoc of props.folder.containers) {
    const container = dockerStore.containers.find((c) => c.name === assoc.container_name);
    if (container?.state !== 'running' || !container.ports?.length) continue;
    for (const p of container.ports) {
      if (p.PublicPort && !ports.includes(p.PublicPort)) {
        ports.push(p.PublicPort);
      }
    }
  }
  if (!ports.length) return '';
  return ports.sort((a, b) => a - b).join(', ');
});

const containerIcons = computed(() => {
  const icons: string[] = [];
  for (const c of existingContainers.value) {
    if (c.icon) icons.push(c.icon);
    if (icons.length >= 4) break;
  }
  return icons;
});

// The members added up, not averaged: an average hides one busy container
// among idle ones. CPU is on the container rows' scale, 100% per core, so a
// container at 100% never shrinks to a sliver of the host here. See
// aggregateStats.
const folderStats = computed(() => {
  const list: ContainerStats[] = [];
  for (const assoc of props.folder.containers) {
    const container = dockerStore.containers.find((c) => c.name === assoc.container_name);
    if (!container) continue;
    const s = statsStore.getStats(container.id);
    if (s) list.push(s);
  }
  const total = aggregateStats(list);
  // A folder's memory is always a share of the host: members' limits do not add up to one.
  // Without a host figure aggregateStats falls back to the largest member limit,
  // which is not host memory, so the tooltip must not say it is.
  const hostKnown = list.some((s) => (s.hostMemory ?? 0) > 0);
  return (
    total && {
      cpuPercent: total.cpuSum,
      memPercent: total.memPercent,
      memTitle: hostKnown
        ? `Running containers here use ${formatBytes(total.memoryUsage)} of ${formatBytes(total.hostMemory)} host memory.`
        : `Running containers here use ${formatBytes(total.memoryUsage)} of ${formatBytes(total.hostMemory)}.`,
    }
  );
});
</script>
