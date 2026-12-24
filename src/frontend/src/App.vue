<template>
  <div id="unraid-docker-folders-modern" class="unapi px-3 py-2 sm:px-6 sm:py-4 font-sans text-text bg-bg">
    <header class="flex flex-wrap justify-between items-center gap-y-3 gap-x-4 mb-4 pb-4 sm:mb-8 sm:pb-6 border-b-2 border-border">
      <div class="flex items-center gap-2 sm:gap-4 min-w-0">
        <a href="/Settings/DockerFolders" class="nav-btn shrink-0" title="Settings">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </a>
        <button
          @click="dragLocked = !dragLocked"
          class="nav-btn shrink-0"
          :class="{ warning: dragLocked }"
          :title="dragLocked ? 'Unlock drag & drop' : 'Lock drag & drop'"
        >
          <svg v-if="dragLocked" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
          <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 9.9-1" /></svg>
        </button>
        <SortMenu
          :model-value="settingsStore.sortMode"
          :sort-folders="settingsStore.sortFolders"
          @update:model-value="settingsStore.setSortMode"
          @update:sort-folders="settingsStore.setSortFolders"
        />
        <button
          @click="stacksPaneOpen = !stacksPaneOpen"
          class="nav-btn shrink-0"
          :class="{ active: stacksPaneOpen }"
          :aria-pressed="stacksPaneOpen"
          aria-controls="stacks-pane"
          aria-label="Compose stacks"
          :title="stacksPaneOpen ? 'Hide compose stacks' : 'Show compose stacks'"
        >
          <IconComposeStack />
        </button>
      </div>
      <!-- Its own header child rather than part of the button cluster so
           `flex-1` can eat the whole gap between the two groups. `.form-input`
           and not utilities: DESIGN.md §11 — the unlayered input reset kills
           `w-full`/`border`/`py-*` on a bare <input>, so the old `w-52` was
           already dead and the field had no box at all. -->
      <div class="relative order-last w-full min-w-0 sm:order-none sm:flex-1">
        <!-- Inline padding, not `.has-clear` or a `pr-*` utility: the reset owns
             input padding (DESIGN.md §11), and the reserved room has to track
             the width of the overlay, which holds the counts and the clear ×. -->
        <input
          v-model="dockerStore.searchQuery"
          type="text"
          placeholder="Search containers..."
          class="form-input subtle"
          :style="{ paddingRight: `${searchOverlayWidth + 16}px` }"
        />
        <div ref="searchOverlayEl" class="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-2">
          <span class="text-xs text-text-secondary whitespace-nowrap pointer-events-none">{{ searchCountLabel }}</span>
          <button
            v-if="dockerStore.searchQuery"
            @click="dockerStore.searchQuery = ''"
            class="text-text-secondary hover:text-text cursor-pointer bg-transparent border-none p-0 leading-none text-base"
            title="Clear search"
          >&times;</button>
        </div>
      </div>
      <div class="flex flex-wrap gap-2 sm:gap-3 items-center">
        <div class="view-mode-toggle">
          <div class="view-mode-slider" :class="{ 'slider-right': viewMode === 'list' }"></div>
          <button
            @click="viewMode = 'grid'"
            class="relative z-10 flex items-center justify-center w-8 h-7 rounded-full transition-colors duration-200 cursor-pointer"
            :class="viewMode === 'grid' ? 'text-primary-text' : 'text-text-secondary hover:text-text'"
            title="Grid view"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="3" width="7" height="7" />
              <rect x="14" y="3" width="7" height="7" />
              <rect x="3" y="14" width="7" height="7" />
              <rect x="14" y="14" width="7" height="7" />
            </svg>
          </button>
          <button
            @click="viewMode = 'list'"
            class="relative z-10 flex items-center justify-center w-8 h-7 rounded-full transition-colors duration-200 cursor-pointer"
            :class="viewMode === 'list' ? 'text-primary-text' : 'text-text-secondary hover:text-text'"
            title="List view"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="8" y1="6" x2="21" y2="6" />
              <line x1="8" y1="12" x2="21" y2="12" />
              <line x1="8" y1="18" x2="21" y2="18" />
              <line x1="3" y1="6" x2="3.01" y2="6" />
              <line x1="3" y1="12" x2="3.01" y2="12" />
              <line x1="3" y1="18" x2="3.01" y2="18" />
            </svg>
          </button>
        </div>
        <!-- Rendered before settings land so the toolbar doesn't reflow once
             they do. Until `loaded` flips we don't know whether update checks
             are on, so show the button disabled rather than guessing. -->
        <button
          v-if="!settingsStore.loaded || settingsStore.enableUpdateChecks"
          @click="handleUpdateButton"
          class="nav-btn relative"
          :disabled="updatesStore.checking || !settingsStore.loaded"
          :title="updateButtonTitle"
        >
          <svg v-if="updatesStore.checking" class="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
          </svg>
          <template v-else>
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            <span v-if="updatesStore.updatesAvailableCount > 0" class="absolute -top-1 -right-1 flex items-center justify-center min-w-4 h-4 px-1 bg-warning text-white rounded-full text-[10px] font-bold">{{ updatesStore.updatesAvailableCount }}</span>
          </template>
        </button>
        <!-- Security advisor. Hidden when nothing is flagged: an always-present
             button with a zero on it teaches people to ignore it. The count pill
             is a tinted token, not `.nav-btn.warning` — the drag-lock toggle
             owns that class (DESIGN.md §1). -->
        <button
          v-if="securityStore.enabled && securityStore.findingCount > 0"
          @click="openSecurityPanel"
          class="nav-btn relative"
          :title="securityButtonTitle"
        >
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path :d="SHIELD_ICON" />
          </svg>
          <span
            class="absolute -top-1 -right-1 flex items-center justify-center min-w-4 h-4 px-1 rounded-full text-[10px] font-bold"
            :class="securityStore.hasCritical ? 'bg-error/15 text-error' : 'bg-warning/20 text-warning'"
          >{{ securityStore.findingCount }}</span>
        </button>
        <CreateMenu
          :stack-disabled="composeStore.composeActionsDisabled"
          :stack-disabled-reason="composeStore.composeDisabledReason"
          @select="handleCreate"
        />
      </div>
    </header>

    <main class="min-h-[200px]">
      <BackendNotice />
      <ComposeSetupBanner />
      <OrphanedSchedulesNotice />
      <StackTeardownNotice />
      <!-- Pane and content wrap, so on a phone the pane sits above the folders. -->
      <div class="relative flex flex-wrap gap-4 items-start">
        <Transition name="stacks-pane" @before-leave="pinPaneWidth">
          <StacksPane
            v-if="stacksPaneOpen"
            id="stacks-pane"
            class="flex-[1_1_240px] max-w-[280px] min-w-0"
            @edit-compose="openComposeEditor"
            @compose-up="openComposeUp"
            @compose-recompose="openComposeRecompose"
            @compose-down="downConfirm.request"
            @compose-pull="handleComposePull"
            @compose-remove="removeConfirm.request"
            @schedules="openSchedules"
          />
        </Transition>
        <div ref="foldersColumn" class="flex-[999_1_560px] min-w-0">
          <LoadingSkeleton v-if="isLoading" :view="viewMode" />

          <div v-else-if="error" class="text-center py-8 px-6 text-error">
            <p>Error: {{ error }}</p>
            <button @click="loadData" class="mt-4 px-6 py-2 bg-error text-white border-none rounded cursor-pointer">Retry</button>
          </div>

          <div v-else>
            <!-- Folders -->
            <div v-if="filteredFolders.length > 0" id="folder-list" class="mb-8">
              <FolderContainer
                v-for="folder in filteredFolders"
                :key="folder.id"
                :folder="folder"
                :view="viewMode"
                :data-folder-sort-id="folder.id"

                @edit="openEditFolderModal"
                @delete="deleteFolder"
                @pull="handlePull"
                @update-folder="handleUpdateFolder"
                @edit-compose="openComposeEditor"
                @compose-up="openComposeUp"
                @compose-recompose="openComposeRecompose"
                @compose-down="downConfirm.request"
                @compose-remove="removeConfirm.request"
                @compose-pull="handleComposePull"
                @schedules="openSchedules"
                @security="openSecurity"
              />
            </div>

            <!-- Unfoldered Containers -->
            <div v-if="filteredUnfolderedContainers.length > 0" class="mt-8">
              <div
                class="flex items-center gap-2 mb-4 cursor-pointer select-none"
                @click="unfolderedCollapsed = !unfolderedCollapsed"
              >
                <ChevronIcon :expanded="!unfolderedCollapsed" />
                <h2 class="text-sm font-semibold text-text">Unfoldered Containers</h2>
                <span class="inline-flex items-center justify-center min-w-6 h-6 px-2 bg-text-secondary text-white rounded-full text-xs font-semibold">{{
                  filteredUnfolderedContainers.length
                }}</span>
              </div>

              <div class="expand-grid" :class="{ 'expand-expanded': !unfolderedCollapsed, 'expand-settled': unfolderedSettled }">
                <div class="expand-inner">
                  <div
                    class="container-list"
                    :class="viewMode === 'list' ? 'flex flex-col gap-2' : 'grid grid-cols-[repeat(auto-fill,minmax(min(280px,100%),1fr))] gap-4'"
                    id="unfoldered-containers"
                  >
                    <ContainerCard
                      v-for="container in filteredUnfolderedContainers"
                      :key="container.id"
                      :container="container"
                      :action-in-progress="actionsInProgress.get(container.id) ?? null"
                      :view="viewMode"

                      @start="handleStart"
                      @resume="handleResume"
                      @stop="handleStop"
                      @restart="handleRestart"
                      @remove="handleRemove"
                      @pull="handlePull"
                      @schedules="openSchedules"
                      @security="openSecurity"
                      @edit-compose="openComposeEditor"
                    />
                  </div>
                </div>
              </div>
            </div>

            <!-- Empty State -->
            <div v-if="dockerStore.containerCount === 0" class="text-center py-8 px-6 text-text-secondary">
              <p>No Docker containers found</p>
            </div>
            <p
              v-else-if="dockerStore.stackFilter !== null && filteredFolders.length === 0 && filteredUnfolderedContainers.length === 0"
              class="py-2 text-sm text-text-secondary"
            >{{ dockerStore.searchQuery.trim() ? `No containers in ${dockerStore.stackFilter} match the search` : `${dockerStore.stackFilter} has no containers. Use Stack Up in its menu to create them.` }}</p>
          </div>
        </div>
      </div>
    </main>

    <!-- Schedule List Modal -->
    <ScheduleList
      :is-open="!!schedulesTarget"
      :target-type="schedulesTarget?.type ?? 'container'"
      :target-id="schedulesTarget?.id ?? ''"
      @close="schedulesTarget = null"
    />

    <!-- Folder Edit Modal -->
    <FolderEditModal :is-open="isModalOpen" :folder="editingFolder" @close="closeModal" @save="saveFolder" />

    <!-- Compose File Editor -->
    <ComposeFileEditor
      :is-open="composeEditorOpen"
      :project-name="composeEditorProject"
      :read-only="composeStore.composePluginInstalled && composeEditorMode !== 'create'"
      :mode="composeEditorMode"
      @close="composeEditorOpen = false"
      @recompose="startComposeRecompose"
    />

    <!-- Compose Start / Recompose / Pull Progress -->
    <ComposeProgressModal
      :is-open="composeProgressOpen"
      :project-name="composeProgressProject"
      :mode="composeProgressMode"
      :force-recreate="composeProgressForceRecreate"
      @close="closeComposeProgress"
      @complete="handleComposeProgressComplete"
    />

    <!-- Security Advisor (one container from a card, or the whole box from the
         header button) -->
    <SecurityFindingsModal
      :is-open="securityModalOpen"
      :container="securityModalContainer"
      @close="securityModalOpen = false"
    />

    <!-- Pull Progress Modal (single container) -->
    <PullProgressModal
      :is-open="!!pullingContainer"
      :image="pullingContainer?.image ?? ''"
      :container-name="pullingContainer?.name ?? ''"
      :container-id="pullingContainer?.id ?? ''"
      :force="pullingContainer?.force ?? false"
      :recreate-only="pullingContainer?.recreateOnly ?? false"
      @close="pullingContainer = null"
      @complete="handlePullComplete"
    />

    <!-- Batch Pull Progress Modal -->
    <BatchPullProgressModal
      :is-open="batchPullUnits.length > 0"
      :units="batchPullUnits"
      @close="handleBatchPullClose"
      @complete="handleBatchPullComplete"
    />

    <!-- BaseModal teleports its own overlay to the app root, so no wrapper needed -->
    <ConfirmModal
      :is-open="!!deletingFolderId"
      title="Delete Folder"
      :message="`Delete &quot;${deletingFolderName}&quot;? Containers will be moved to unfoldered.`"
      confirm-label="Delete"
      variant="danger"
      @confirm="confirmDeleteFolder"
      @cancel="deletingFolderId = null"
    />
    <StackActionConfirmModal v-if="recomposeConfirm.pending.value" :pending="recomposeConfirm.pending.value" @confirm="recomposeConfirm.confirm" @cancel="recomposeConfirm.cancel" />
    <StackActionConfirmModal v-if="downConfirm.pending.value" :pending="downConfirm.pending.value" @confirm="downConfirm.confirm" @cancel="downConfirm.cancel" />
    <StackRemoveConfirmModal v-if="removeConfirm.pending.value" :project="removeConfirm.pending.value.project" @confirm="removeConfirm.confirm" @cancel="removeConfirm.cancel" />
    <UpdateConfirmModal
      :is-open="showBatchConfirm"
      :units="pendingUnits"
      :can-recheck="updateRecheckable"
      :checking="updatesStore.checking"
      @confirm="confirmBatchPull"
      @recheck="handleUpdateRecheck"
      @cancel="showBatchConfirm = false; pendingUnits = []"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch, nextTick, provide, toRef } from 'vue';
import { useDockerStore, type Container, type PullRequest } from '@/stores/docker';
import { useFolderStore } from '@/stores/folders';
import { useSettingsStore } from '@/stores/settings';
import { useStatsStore } from '@/stores/stats';
import { useUpdatesStore } from '@/stores/updates';
import { useComposeStore } from '@/stores/compose';
import { useSecurityStore } from '@/stores/security';
import { useScheduleStore } from '@/stores/schedules';
import { initLiveUpdates } from '@/composables/useLiveUpdates';
import FolderContainer from '@/components/folders/FolderContainer.vue';
import FolderEditModal from '@/components/folders/FolderEditModal.vue';
import ComposeSetupBanner from '@/components/compose/ComposeSetupBanner.vue';
import OrphanedSchedulesNotice from '@/components/schedules/OrphanedSchedulesNotice.vue';
import BackendNotice from '@/components/BackendNotice.vue';
import ComposeFileEditor from '@/components/compose/ComposeFileEditor.vue';
import ComposeProgressModal from '@/components/compose/ComposeProgressModal.vue';
import StacksPane from '@/components/compose/StacksPane.vue';
import IconComposeStack from '@/components/icons/IconComposeStack.vue';
import ConfirmModal from '@/components/ConfirmModal.vue';
import StackActionConfirmModal from '@/components/compose/StackActionConfirmModal.vue';
import StackRemoveConfirmModal from '@/components/compose/StackRemoveConfirmModal.vue';
import StackTeardownNotice from '@/components/compose/StackTeardownNotice.vue';
import { useStackActionConfirm } from '@/composables/useStackActionConfirm';
import { useStackRemoveConfirm } from '@/composables/useStackRemoveConfirm';
import ContainerCard from '@/components/docker/ContainerCard.vue';
import ChevronIcon from '@/components/common/ChevronIcon.vue';
import LoadingSkeleton from '@/components/common/LoadingSkeleton.vue';
import CreateMenu from '@/components/CreateMenu.vue';
import SortMenu from '@/components/SortMenu.vue';
import PullProgressModal from '@/components/docker/PullProgressModal.vue';
import SecurityFindingsModal from '@/components/docker/SecurityFindingsModal.vue';
import BatchPullProgressModal from '@/components/docker/BatchPullProgressModal.vue';
import UpdateConfirmModal from '@/components/docker/UpdateConfirmModal.vue';
import { buildUpdateUnits, type UpdateUnit } from '@/utils/updateUnits';
import ScheduleList from '@/components/schedules/ScheduleList.vue';
import { safeLocalStorageGet, safeLocalStorageSet } from '@/utils/safeStorage';
import { containerMatchesSearch } from '@/utils/search';
import { SHIELD_ICON } from '@/utils/menuIcons';
import type { Folder, FolderCreateData, FolderUpdateData, FolderContainerSelection } from '@/types/folder';
import { effectiveSortMode } from '@/utils/sortMode';
import Sortable from 'sortablejs';
import { createDropRevert } from '@/utils/dropRevert';
import { useDragAutoScroll } from '@/composables/useDragAutoScroll';

const dockerStore = useDockerStore();
const folderStore = useFolderStore();
const scheduleStore = useScheduleStore();
const settingsStore = useSettingsStore();
const statsStore = useStatsStore();
const updatesStore = useUpdatesStore();
const composeStore = useComposeStore();
const securityStore = useSecurityStore();

const actionsInProgress = ref<Map<string, string>>(new Map());
const pullingContainer = ref<PullRequest | null>(null);
const batchPullUnits = ref<UpdateUnit[]>([]);
const showBatchConfirm = ref(false);
const pendingUnits = ref<UpdateUnit[]>([]);
/**
 * Whether the open confirm modal may offer "Check Again". Only true when it was
 * opened from the header, where the scope is every container. A folder or
 * single-container open is a *subset*, and a re-check rebuilds the list from
 * everything that has an update — which would silently widen that subset.
 */
const updateRecheckable = ref(false);

/**
 * Security advisor. `securityModalContainer` null means the panel shows every
 * flagged running container; a card badge sets it to that one container.
 */
const securityModalOpen = ref(false);
const securityModalContainer = ref<Container | null>(null);

const securityButtonTitle = computed(() => {
  const n = securityStore.findingCount;
  return `${n} security finding${n === 1 ? '' : 's'} on running containers`;
});

function openSecurity(containerId: string) {
  securityModalContainer.value = dockerStore.getContainerById(containerId) ?? null;
  securityModalOpen.value = true;
}

function openSecurityPanel() {
  securityModalContainer.value = null;
  securityModalOpen.value = true;
}
const viewMode = ref<'grid' | 'list'>((safeLocalStorageGet('docker-folders-view') as 'grid' | 'list') || 'grid');
watch(viewMode, (v) => safeLocalStorageSet('docker-folders-view', v));

const unfolderedCollapsed = ref(safeLocalStorageGet('docker-folders-unfoldered-collapsed') === '1');
watch(unfolderedCollapsed, (v) => safeLocalStorageSet('docker-folders-unfoldered-collapsed', v ? '1' : '0'));

const dragLocked = ref(safeLocalStorageGet('docker-folders-drag-locked') === '1');

// The stacks pane and the filter it sets. Closing the pane drops the filter,
// so the button alone switches between one stack and every container. Only
// the open state is remembered: a remembered filter would hide containers
// with no sign why after a reload.
const stacksPaneOpen = ref(safeLocalStorageGet('docker-folders-stacks-pane') === '1');
watch(stacksPaneOpen, (open) => {
  safeLocalStorageSet('docker-folders-stacks-pane', open ? '1' : '0');
  if (!open) dockerStore.stackFilter = null;
});

// The folders column moves when the pane takes or frees its space. It slides
// there with a transform (FLIP: measure before and after, then animate the
// difference away), since DESIGN.md §6 allows no width transitions. A leaving
// pane goes out of the flow at once (`.stacks-pane-leave-active`), so the
// column moves with it instead of after the fade.
const foldersColumn = ref<HTMLElement | null>(null);
watch(stacksPaneOpen, async () => {
  const el = foldersColumn.value;
  if (!el || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const first = el.getBoundingClientRect();
  await nextTick();
  const last = el.getBoundingClientRect();
  const dx = first.left - last.left;
  const dy = first.top - last.top;
  if (!dx && !dy) return;
  el.style.transition = 'none';
  el.style.transform = `translate(${dx}px, ${dy}px)`;
  void el.offsetWidth;
  el.style.transition = 'transform 200ms ease';
  el.style.transform = '';
  // A child's own transition bubbles up too, so wait for the column's.
  const done = (e: TransitionEvent) => {
    if (e.target !== el) return;
    el.style.transition = '';
    el.removeEventListener('transitionend', done);
  };
  el.addEventListener('transitionend', done);
}, { flush: 'pre' });

/** Keep the leaving pane's width once it is out of the flow. */
function pinPaneWidth(el: Element) {
  (el as HTMLElement).style.width = `${(el as HTMLElement).offsetWidth}px`;
}

// `.expand-inner` is overflow:hidden so the collapse transition can animate, and
// that clips a kebab menu opening off the bottom of the section — visible as
// soon as the last row is near the edge, e.g. when a search matches one
// container. `.expand-settled` restores overflow:visible, but only once the
// 200ms transition has finished; flipping it early changes the grid row's
// minimum track size and breaks the animation. Mirrors FolderContainer.vue.
const unfolderedSettled = ref(!unfolderedCollapsed.value);
let unfolderedSettleTimer: ReturnType<typeof setTimeout> | undefined;
watch(unfolderedCollapsed, (collapsed) => {
  clearTimeout(unfolderedSettleTimer);
  if (collapsed) {
    unfolderedSettled.value = false;
  } else {
    unfolderedSettleTimer = setTimeout(() => {
      unfolderedSettled.value = true;
    }, 220);
  }
});
onUnmounted(() => clearTimeout(unfolderedSettleTimer));

watch(dragLocked, (v) => {
  safeLocalStorageSet('docker-folders-drag-locked', v ? '1' : '0');
  nextTick(() => initializeDragAndDrop());
});

provide('distinguishHealthy', toRef(settingsStore, 'distinguishHealthy'));
provide('dragLocked', dragLocked);
const isModalOpen = ref(false);
const editingFolder = ref<Folder | null>(null);

// Compose modal state
const composeEditorOpen = ref(false);
const composeEditorMode = ref<'edit' | 'create'>('edit');
const composeEditorProject = ref('');

// Compose progress modal (start/recompose)
const composeProgressProject = ref('');
const composeProgressMode = ref<'up' | 'pull'>('up');
const composeProgressForceRecreate = ref(false);
const composeProgressOpen = ref(false);

function openComposeEditor(project: string) {
  composeEditorProject.value = project;
  composeEditorMode.value = 'edit';
  composeEditorOpen.value = true;
}

function openCreateStack() {
  composeEditorProject.value = '';
  composeEditorMode.value = 'create';
  composeEditorOpen.value = true;
}

// "Container" is an anchor inside CreateMenu — it navigates the parent document
// rather than emitting, so it never reaches here.
function handleCreate(action: 'stack' | 'folder') {
  if (action === 'stack') openCreateStack();
  else openCreateFolderModal();
}

function openComposeUp(project: string) {
  composeStore.clearStackStatus(project);
  composeProgressProject.value = project;
  composeProgressMode.value = 'up';
  composeProgressForceRecreate.value = false;
  composeProgressOpen.value = true;
}

// Every Recompose button lands here, so this is the one place it asks. The
// editor's Save & Recompose skips it: the user just chose it in that dialog,
// and asking again would replace the editor with the confirm on Unraid.
const recomposeConfirm = useStackActionConfirm('recompose', startComposeRecompose);

// Stack Down from the stacks pane and from a folder header. Its progress and
// any failure show on both (composeStore.runStackAction). Up, Recompose and
// Pull start below, so each clears an old stop or down failure first.
const downConfirm = useStackActionConfirm('down', (project) => composeStore.runStackAction(project, 'down'));

// Remove Stack, from the stacks pane only. It always asks, and the dialog's
// checkbox decides whether the plugin's own copy of the files goes too.
const removeConfirm = useStackRemoveConfirm();

function openComposeRecompose(project: string) {
  recomposeConfirm.request(project);
}

function startComposeRecompose(project: string) {
  composeStore.clearStackStatus(project);
  composeProgressProject.value = project;
  composeProgressMode.value = 'up';
  composeProgressForceRecreate.value = true;
  composeProgressOpen.value = true;
}

// Pull streams its output into the same progress modal as up/recompose —
// a bare await gave no sign anything was happening.
function handleComposePull(project: string) {
  composeStore.clearStackStatus(project);
  composeProgressProject.value = project;
  composeProgressMode.value = 'pull';
  composeProgressForceRecreate.value = false;
  composeProgressOpen.value = true;
}

async function handleComposeProgressComplete() {
  // A pull only changes image digests on disk — nothing is created, started or
  // stopped — so the container list and folder assignments are unchanged.
  // fetchContainers() is the most expensive call the plugin makes (a Docker
  // socket enumeration plus a scan of Unraid's template directory), so don't
  // pay for it here.
  if (composeProgressMode.value === 'pull') {
    await composeStore.fetchStacks(true);
    return;
  }

  await Promise.all([
    dockerStore.fetchContainers(),
    folderStore.fetchFolders(),
    composeStore.fetchStacks(true),
  ]);
}

function closeComposeProgress() {
  composeProgressOpen.value = false;
  composeProgressProject.value = '';
  composeProgressMode.value = 'up';
  composeProgressForceRecreate.value = false;
}

const isLoading = computed(() => dockerStore.loading || folderStore.loading);
const error = computed(() => dockerStore.error || folderStore.error);

const searchCountLabel = computed(() => {
  const project = dockerStore.stackFilter;
  if (project === null) return `${dockerStore.containerCount} containers, ${folderStore.folderCount} folders`;
  const count = dockerStore.containersInStack(project).length;
  return `${project}: ${count} ${count === 1 ? 'container' : 'containers'}`;
});

// Width of the counts and clear button drawn over the right end of the search field.
const searchOverlayEl = ref<HTMLElement | null>(null);
const searchOverlayWidth = ref(0);
let searchOverlayObserver: ResizeObserver | null = null;
onMounted(() => {
  if (!searchOverlayEl.value || typeof ResizeObserver === 'undefined') return;
  searchOverlayObserver = new ResizeObserver(() => {
    searchOverlayWidth.value = searchOverlayEl.value?.offsetWidth ?? 0;
  });
  searchOverlayObserver.observe(searchOverlayEl.value);
});
onUnmounted(() => searchOverlayObserver?.disconnect());

const filteredUnfolderedContainers = computed(() => {
  if (!dockerStore.isFiltering) return dockerStore.unfolderedContainers;
  return dockerStore.unfolderedContainers.filter((c) => dockerStore.containerPassesFilters(c, c.name));
});

// A folder stays when one of its containers passes the search and the stack
// filter, or when it is the picked stack's own folder and that stack has no
// containers (see stackFilterKeepsDownStackFolder).
const filteredFolders = computed(() => {
  if (!dockerStore.isFiltering) return folderStore.sortedFolders;
  return folderStore.sortedFolders.filter((folder) => {
    const associations = folder.containers || [];
    if (associations.some((assoc) => dockerStore.containerPassesFilters(dockerStore.containersByName.get(assoc.container_name), assoc.container_name))) {
      return true;
    }
    return (
      dockerStore.stackFilterKeepsDownStackFolder(folder.compose_project) &&
      // A stack that was never brought up has no saved containers to search,
      // so an empty search must keep its folder on its own.
      (!dockerStore.searchQuery.trim() ||
        associations.some((assoc) => containerMatchesSearch(dockerStore.searchQuery, assoc.container_name)))
    );
  });
});

// Track Sortable instances so we can destroy them before re-creating
let sortableInstances: Sortable[] = [];
// Scrolls the parent page during a drag, which SortableJS cannot do from the iframe.
const dragAutoScroll = useDragAutoScroll();

const dropRevert = createDropRevert();
function startContainerDrag(evt: Sortable.SortableEvent) {
  dropRevert.remember(evt.item);
  dragAutoScroll.start();
}

onMounted(async () => {
  await loadData();
  initializeDragAndDrop();
  initLiveUpdates();
});

// Re-initialize drag-and-drop whenever folders, containers, search, or sort mode change.
watch(
  () => [folderStore.folders, dockerStore.containers, dockerStore.searchQuery, dockerStore.stackFilter, settingsStore.sortMode, settingsStore.sortFolders],
  () => {
    nextTick(() => initializeDragAndDrop());
  },
  { deep: true }
);

async function loadData() {
  try {
    await Promise.all([dockerStore.fetchContainers(), folderStore.fetchFolders(), settingsStore.fetchSettings(), composeStore.fetchStatus(), scheduleStore.fetchSchedules()]);
    if (settingsStore.enableUpdateChecks) {
      await updatesStore.fetchCachedUpdates();
    }
    // Load compose stacks after containers (needs compose_project labels)
    await composeStore.fetchStacks();
    // Pre-fetch stats for all running containers so data is ready before components mount
    if (settingsStore.showStats) {
      const runningIds = dockerStore.containers
        .filter((c) => c.state === 'running')
        .map((c) => c.id);
      for (const id of runningIds) {
        statsStore.registerVisible(id);
      }
    }
  } catch (e) {
    console.error('Failed to load data:', e);
  }
}

function destroyDragAndDrop() {
  dragAutoScroll.stop();
  for (const instance of sortableInstances) {
    instance.destroy();
  }
  sortableInstances = [];
}

function initializeDragAndDrop() {
  destroyDragAndDrop();

  // A filtered list holds only some of a folder's containers, and a reorder
  // would save that partial order.
  if (dragLocked.value || dockerStore.isFiltering) return;

  // Folder list itself: reordering only makes sense in manual folder-order mode
  // (auto modes compute the folder order every render, so a drag would be
  // silently overwritten on the next re-render).
  const folderListEl = document.getElementById('folder-list');
  if (folderListEl && folderStore.folderSortMode === 'manual') {
    sortableInstances.push(
      new Sortable(folderListEl, {
        handle: '.folder-drag-handle',
        animation: 150,
        onStart: dragAutoScroll.start,
        onEnd: async () => {
          dragAutoScroll.stop();
          const folderIds = Array.from(folderListEl.children)
            .map((child) => parseInt((child as HTMLElement).dataset.folderSortId || '0'))
            .filter((id) => id > 0);
          if (folderIds.length > 0) {
            await folderStore.reorderFolders(folderIds);
          }
        },
      })
    );
  }

  // Make each folder's container list sortable. Folders whose effective mode
  // (own mode, or the toolbar mode when the folder is on manual) is automatic
  // get `sort: false`: containers can still be dragged INTO them (onAdd), but
  // not reordered within, since the computed order would snap them back.
  // The watcher on folderStore.folders re-runs this when a sort_mode changes.
  document.querySelectorAll('.container-list[data-folder-id]').forEach((el) => {
    const folderId = parseInt((el as HTMLElement).dataset.folderId || '0');

    sortableInstances.push(
      new Sortable(el as HTMLElement, {
        group: 'containers',
        sort: effectiveSortMode(folderStore.getFolderById(folderId)?.sort_mode ?? 'manual', settingsStore.sortMode) === 'manual',
        handle: '.drag-handle',
        animation: 150,
        onStart: startContainerDrag,
        onEnd: dragAutoScroll.stop,
        onAdd: async (evt) => {
          // The card it landed in front of, read before the revert below. A
          // folder in automatic order sorts it anyway, so it passes none.
          const manual = effectiveSortMode(folderStore.getFolderById(folderId)?.sort_mode ?? 'manual', settingsStore.sortMode) === 'manual';
          const beforeId = manual ? (evt.item.nextElementSibling as HTMLElement | null)?.dataset.containerId : undefined;
          const beforeName = beforeId ? dockerStore.getContainerById(beforeId)?.name : undefined;

          // Revert SortableJS DOM move — let Vue reactivity handle rendering
          dropRevert.revert(evt.from, evt.item);

          const containerId = evt.item.dataset.containerId;
          const containerName = dockerStore.getContainerById(containerId!)?.name || '';

          if (containerId) {
            await folderStore.moveContainerToFolder(folderId, containerId, containerName, beforeName);
          }
        },
        onUpdate: async (evt) => {
          const containerIds = Array.from(el.children).map((child) => (child as HTMLElement).dataset.containerId || '');
          // Put the card back, as for a drop between lists; the store saves
          // the new order to state first, so Vue moves it straight back.
          dropRevert.revert(evt.from, evt.item);
          await folderStore.reorderContainers(folderId, containerIds);
        },
      })
    );
  });

  // Make unfoldered container list sortable. Like the folder lists, a global
  // auto-sort mode allows drops in but not a manual reorder.
  const unfolderedEl = document.getElementById('unfoldered-containers');
  if (unfolderedEl) {
    sortableInstances.push(
      new Sortable(unfolderedEl, {
        group: 'containers',
        sort: settingsStore.sortMode === 'manual',
        handle: '.drag-handle',
        animation: 150,
        onStart: startContainerDrag,
        onEnd: dragAutoScroll.stop,
        onAdd: async (evt) => {
          // Revert SortableJS DOM move — let Vue reactivity handle rendering
          dropRevert.revert(evt.from, evt.item);

          const containerId = evt.item.dataset.containerId;
          const containerName = dockerStore.getContainerById(containerId!)?.name || '';

          if (containerName) {
            await folderStore.moveContainerToFolder(null, containerId ?? '', containerName);
          }
        },
        onUpdate: async (evt) => {
          const names = Array.from(unfolderedEl.children)
            .map((child) => dockerStore.getContainerById((child as HTMLElement).dataset.containerId || '')?.name)
            .filter((n): n is string => !!n);
          dropRevert.revert(evt.from, evt.item);
          await folderStore.reorderUnfoldered(names);
        },
      })
    );
  }
}

const schedulesTarget = ref<{ type: 'container' | 'stack'; id: string } | null>(null);

function openSchedules(targetType: string, targetId: string) {
  schedulesTarget.value = { type: targetType as 'container' | 'stack', id: targetId };
}

async function handleStart(id: string) {
  actionsInProgress.value.set(id, 'start');
  try {
    await dockerStore.startContainer(id);
  } finally {
    actionsInProgress.value.delete(id);
  }
}

async function handleResume(id: string) {
  actionsInProgress.value.set(id, 'resume');
  try {
    await dockerStore.resumeContainer(id);
  } finally {
    actionsInProgress.value.delete(id);
  }
}

async function handleStop(id: string) {
  actionsInProgress.value.set(id, 'stop');
  try {
    await dockerStore.stopContainer(id);
  } finally {
    actionsInProgress.value.delete(id);
  }
}

async function handleRestart(id: string) {
  actionsInProgress.value.set(id, 'restart');
  try {
    await dockerStore.restartContainer(id);
  } finally {
    actionsInProgress.value.delete(id);
  }
}

async function handleRemove(id: string, removeImage = false, deleteSchedules = false) {
  actionsInProgress.value.set(id, 'remove');
  try {
    await dockerStore.removeContainer(id, removeImage, deleteSchedules);
  } finally {
    actionsInProgress.value.delete(id);
  }
}

function handlePull(data: PullRequest) {
  // A forced update, or applying a pulled one, targets exactly the chosen
  // container by id, so it must never fall into the sibling-batch-confirm
  // path below (which recreates every container sharing the image).
  if (data.force || data.recreateOnly) {
    pullingContainer.value = data;
    return;
  }
  // Pulling an image recreates *every* container using it. When this container
  // is the only one, go straight to the pull; when it has siblings, show them
  // first so nothing gets recreated invisibly.
  const container = dockerStore.containers.find((c) => c.name === data.name);
  if (container) {
    const units = buildUpdateUnits(
      [container],
      dockerStore.containers,
      composeStore.managementEnabled,
    );
    const affected = units.reduce((total, u) => total + u.containers.length, 0);
    if (affected > 1) {
      pendingUnits.value = units;
      showBatchConfirm.value = true;
      return;
    }
  }
  pullingContainer.value = data;
}

async function handlePullComplete(image: string) {
  updatesStore.clearUpdateForImage(image);
  await dockerStore.fetchContainers(true);
  await updatesStore.fetchCachedUpdates();
}

function openUpdateConfirm(containers: Container[]) {
  if (containers.length === 0) return;
  const units = buildUpdateUnits(
    containers,
    dockerStore.containers,
    composeStore.managementEnabled,
  );
  if (units.length === 0) return;
  updateRecheckable.value = false;
  pendingUnits.value = units;
  showBatchConfirm.value = true;
}

/**
 * The header's update button does one of two things depending on what we know:
 * with no updates on record it runs a check, and with updates on record it
 * opens the confirm list. One button, because "check" and "review what the
 * check found" are the same intent a moment apart.
 */
function handleUpdateButton() {
  if (updatesStore.updatesAvailableCount > 0) {
    handleUpdateAll();
    return;
  }
  updatesStore.checkForUpdates();
}

const updateButtonTitle = computed(() => {
  if (!settingsStore.loaded) return 'Loading settings…';
  if (updatesStore.checking) return 'Checking for image updates…';
  const n = updatesStore.updatesAvailableCount;
  if (n === 0) return 'Check for image updates';
  return n === 1 ? 'Review 1 available update' : `Review ${n} available updates`;
});

function handleUpdateAll() {
  const containers = updatesStore.getContainersWithUpdates();
  if (containers.length === 0) return;
  const units = buildUpdateUnits(
    containers,
    dockerStore.containers,
    composeStore.managementEnabled,
  );
  if (units.length === 0) return;
  updateRecheckable.value = true;
  pendingUnits.value = units;
  showBatchConfirm.value = true;
}

/**
 * "Check Again" from inside the open modal. Rebuilds the list from whatever the
 * fresh check found, so containers that gained an update appear and ones that
 * no longer have one drop out. An empty result leaves the modal open on its
 * "everything is up to date" state rather than closing under the user.
 */
async function handleUpdateRecheck() {
  await updatesStore.checkForUpdates();
  pendingUnits.value = buildUpdateUnits(
    updatesStore.getContainersWithUpdates(),
    dockerStore.containers,
    composeStore.managementEnabled,
  );
}

function handleUpdateFolder(folder: Folder) {
  const containersWithUpdates: Container[] = [];
  for (const assoc of folder.containers) {
    const container = dockerStore.containers.find((c) => c.name === assoc.container_name);
    if (container && updatesStore.hasUpdate(container.image)) {
      containersWithUpdates.push(container);
    }
  }
  openUpdateConfirm(containersWithUpdates);
}

function confirmBatchPull(units: UpdateUnit[]) {
  showBatchConfirm.value = false;
  batchPullUnits.value = units;
  pendingUnits.value = [];
}

async function handleBatchPullComplete() {
  // Refresh data after batch pull completes
  await dockerStore.fetchContainers(true);
  await updatesStore.fetchCachedUpdates();
  await recheckComposeImages();
}

/**
 * Re-check images updated through the compose CLI.
 *
 * `pull.php` records fresh digests itself, so image units clear their own
 * update flag. `compose-stream.php` doesn't — without this, a stack updated
 * via `docker compose` keeps showing an "Update" badge until the next
 * scheduled check.
 */
async function recheckComposeImages() {
  const images = new Set<string>();
  for (const unit of batchPullUnits.value) {
    if (unit.kind !== 'compose') continue;
    for (const container of unit.containers) images.add(container.image);
  }
  if (images.size === 0) return;
  await updatesStore.checkImagesForUpdates([...images]);
}

function handleBatchPullClose() {
  batchPullUnits.value = [];
  // Clear update flags for successfully pulled images
  dockerStore.fetchContainers(true);
  updatesStore.fetchCachedUpdates();
}

function openCreateFolderModal() {
  editingFolder.value = null;
  isModalOpen.value = true;
}

function openEditFolderModal(folder: Folder) {
  editingFolder.value = folder;
  isModalOpen.value = true;
}

function closeModal() {
  isModalOpen.value = false;
  editingFolder.value = null;
}

async function saveFolder(
  data: FolderCreateData | FolderUpdateData,
  containers: FolderContainerSelection[] | null = null,
) {
  let folderId: number | null = null;

  if (editingFolder.value) {
    await folderStore.updateFolder(editingFolder.value.id, data as FolderUpdateData);
    folderId = editingFolder.value.id;
  } else {
    const folder = await folderStore.createFolder(data as FolderCreateData);
    folderId = folder?.id ?? null;
  }

  // `null` means the modal never showed the picker — leave associations alone.
  if (folderId != null && containers) {
    await folderStore.setFolderContainers(folderId, containers);
  }

  closeModal();
}

const deletingFolderId = ref<number | null>(null);
const deletingFolderName = computed(() => {
  if (!deletingFolderId.value) return '';
  return folderStore.folders.find((f) => f.id === deletingFolderId.value)?.name || 'this folder';
});

function deleteFolder(id: number) {
  deletingFolderId.value = id;
}

async function confirmDeleteFolder() {
  if (deletingFolderId.value) {
    await folderStore.deleteFolder(deletingFolderId.value);
  }
  deletingFolderId.value = null;
}
</script>
