<template>
  <!-- Container schedules whose container is gone (#62). Shown only when
       Docker answered and listed no such container; a stopped container is
       still listed, so it never lands here. -->
  <div
    v-if="scheduleStore.orphans.length"
    data-testid="orphaned-schedules-notice"
    class="flex items-center gap-3 px-3 py-2 mb-4 rounded border border-border bg-bg text-sm"
  >
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-warning shrink-0"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg>
    <span class="flex-1 min-w-0 text-xs text-text-secondary">
      <span class="text-warning">{{ count }} orphaned {{ count === 1 ? 'schedule' : 'schedules' }}:</span>
      the {{ count === 1 ? 'container' : 'containers' }} no longer {{ count === 1 ? 'exists' : 'exist' }}. A schedule
      turns itself off after a while{{
        settingsStore.schedulesReenableOnReturn
          ? ' and back on if its container returns.'
          : ' and stays off until you turn it back on.'
      }}
    </span>
    <button class="nav-btn shrink-0" data-testid="orphaned-schedules-details" @click="openDetails">Details</button>
  </div>

  <BaseModal :is-open="open" max-width="560px" @close="close">
    <div class="flex justify-between items-center p-4 sm:p-6 border-b border-border">
      <h2 class="text-xl font-semibold text-text m-0">Orphaned schedules</h2>
      <button class="icon-btn icon-btn-round text-text-secondary hover:text-text" aria-label="Close" @click="close">
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
      </button>
    </div>

    <div class="p-4 sm:p-6 flex flex-col gap-3">
      <p class="text-sm text-text-secondary m-0">
        These schedules target containers that Docker no longer lists. Deleting a schedule also deletes its run
        history. Backup archives on disk are kept. A schedule you disable yourself stays off, even if its container
        comes back.
      </p>
      <div class="flex flex-col gap-2 max-h-[360px] overflow-auto" data-testid="orphaned-schedules-list">
        <section
          v-for="g in groups"
          :key="g.target"
          class="rounded border border-border"
          data-testid="orphaned-group"
        >
          <header class="flex items-center gap-2 p-2 border-b border-border bg-bg">
            <span class="text-sm font-semibold text-warning truncate" data-testid="orphaned-group-name">{{ g.target }}</span>
            <span class="text-xs text-text-secondary shrink-0">{{ plural(g.items.length) }}</span>
            <span class="ml-auto flex gap-1 shrink-0">
              <button
                v-if="g.disableIds.length"
                class="icon-btn text-text-secondary hover:text-text"
                :disabled="busy"
                :class="{ 'opacity-50 cursor-not-allowed': busy }"
                :aria-label="g.anyOn ? `Disable all schedules for ${g.target}` : `Keep all schedules for ${g.target} off`"
                :title="g.anyOn ? 'Disable all' : 'Keep all off'"
                data-testid="orphaned-group-disable"
                @click="disable(g.disableIds)"
              >
                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16" /><rect x="14" y="4" width="4" height="16" /></svg>
              </button>
              <button
                class="icon-btn text-text-secondary hover:text-error"
                :disabled="busy"
                :class="{ 'opacity-50 cursor-not-allowed': busy }"
                :aria-label="`Delete all schedules for ${g.target}`"
                title="Delete all"
                data-testid="orphaned-group-delete"
                @click="askDelete(g.allIds, `all ${plural(g.items.length)} of ${g.target}`)"
              >
                <IconTrash :size="14" />
              </button>
            </span>
          </header>
          <ul class="m-0 p-0 list-none">
            <li
              v-for="o in g.items"
              :key="o.id"
              class="flex items-center gap-2 p-2 text-xs border-b border-border last:border-b-0"
              data-testid="orphaned-row"
            >
              <span class="text-text truncate">{{ o.name }}</span>
              <span class="text-text-secondary shrink-0">{{ SCHEDULE_ACTION_LABELS[o.action] }}</span>
              <span class="shrink-0" :class="o.enabled ? 'text-success' : 'text-text-secondary'" data-testid="orphaned-row-state">{{ stateLabel(o) }}</span>
              <span class="ml-auto flex gap-1 shrink-0">
                <button
                  v-if="canDisable(o)"
                  class="icon-btn text-text-secondary hover:text-text"
                  :disabled="busy"
                  :class="{ 'opacity-50 cursor-not-allowed': busy }"
                  :aria-label="o.enabled ? 'Disable' : 'Keep off'"
                  :title="o.enabled ? 'Disable' : 'Keep off'"
                  data-testid="orphaned-row-disable"
                  @click="disable([o.id])"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16" /><rect x="14" y="4" width="4" height="16" /></svg>
                </button>
                <button
                  class="icon-btn text-text-secondary hover:text-error"
                  :disabled="busy"
                  :class="{ 'opacity-50 cursor-not-allowed': busy }"
                  aria-label="Delete"
                  title="Delete"
                  data-testid="orphaned-row-delete"
                  @click="askDelete([o.id], `the schedule \u201c${o.name}\u201d`)"
                >
                  <IconTrash :size="14" />
                </button>
              </span>
            </li>
          </ul>
        </section>
      </div>
      <p v-if="failure" class="text-xs text-error m-0" data-testid="orphaned-failure">{{ failure }}</p>
    </div>

    <div class="flex justify-end gap-2 p-4 sm:p-6 pt-4 border-t border-border">
      <button class="nav-btn" @click="close">Close</button>
      <button
        class="nav-btn warning"
        :disabled="busy"
        :class="{ 'opacity-50 cursor-not-allowed': busy }"
        data-testid="orphaned-schedules-confirm"
        @click="askDelete(scheduleStore.orphans.map((o) => o.id), `all ${plural(count, 'orphaned schedule')}`)"
      >
        Delete all {{ count }}
      </button>
    </div>
  </BaseModal>

  <ConfirmModal
    :is-open="pendingDelete !== null"
    title="Delete orphaned schedules"
    :message="`Delete ${pendingDelete?.what ?? ''}? This also deletes the run history. Backup archives on disk are kept.`"
    confirm-label="Delete"
    variant="danger"
    @confirm="doDelete"
    @cancel="pendingDelete = null"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import BaseModal from '@/components/BaseModal.vue';
import ConfirmModal from '@/components/ConfirmModal.vue';
import IconTrash from '@/components/icons/IconTrash.vue';
import { useScheduleStore } from '@/stores/schedules';
import { useSettingsStore } from '@/stores/settings';
import { DISABLED_REASON_TEXT, SCHEDULE_ACTION_LABELS } from '@/types/schedule';
import type { OrphanedSchedule } from '@/types/schedule';

const scheduleStore = useScheduleStore();
const settingsStore = useSettingsStore();
const open = ref(false);
const busy = ref(false);
const failure = ref<string | null>(null);
const pendingDelete = ref<{ ids: number[]; what: string } | null>(null);
const count = computed(() => scheduleStore.orphans.length);

const plural = (n: number, word = 'schedule') => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * On, or off only until its container returns. Disabling the second kind
 * pins it off, so it stays off even if the re-enable setting is turned on.
 */
const canDisable = (o: OrphanedSchedule) => o.enabled || o.disabled_reason === 'container_missing';

/** Orphans grouped by the missing container, in first-seen order. */
const groups = computed(() => {
  const byTarget = new Map<string, OrphanedSchedule[]>();
  for (const o of scheduleStore.orphans) {
    const list = byTarget.get(o.target_id);
    if (list) list.push(o);
    else byTarget.set(o.target_id, [o]);
  }
  return [...byTarget].map(([target, items]) => ({
    target,
    items,
    allIds: items.map((o) => o.id),
    disableIds: items.filter(canDisable).map((o) => o.id),
    anyOn: items.some((o) => o.enabled),
  }));
});

function stateLabel(o: OrphanedSchedule): string {
  if (o.enabled) return 'On';
  const text = o.disabled_reason ? DISABLED_REASON_TEXT[o.disabled_reason] : undefined;
  return text ? `Off: ${text}` : 'Off';
}

function openDetails() {
  failure.value = null;
  open.value = true;
}

function close() {
  open.value = false;
  failure.value = null;
  pendingDelete.value = null;
}

async function run(action: () => Promise<{ success: boolean; error?: string }>, fallback: string) {
  busy.value = true;
  failure.value = null;
  // On success the store's action has refetched what changed.
  const result = await action();
  if (!result.success) failure.value = result.error ?? fallback;
  busy.value = false;
}

function disable(ids: number[]) {
  // Refetch the orphans here too: the schedules watcher fires only when the
  // store's own refetch succeeds, and a row left "On" would offer Disable again.
  return run(async () => {
    const result = await scheduleStore.bulkSetEnabled(ids.map((id) => ({ id, enabled: false, pin: true })));
    if (result.success) await scheduleStore.fetchOrphans();
    return result;
  }, 'Could not disable the schedules');
}

function askDelete(ids: number[], what: string) {
  pendingDelete.value = { ids, what };
}

async function doDelete() {
  const pending = pendingDelete.value;
  pendingDelete.value = null;
  if (pending) await run(() => scheduleStore.removeOrphans(pending.ids), 'Could not delete the schedules');
}

// Nothing left to show: close the popup.
watch(count, (n) => {
  if (n === 0 && open.value) close();
});

// A schedule list refetch (live update, create, delete) is the cue that the
// answer may have changed.
watch(() => scheduleStore.schedules, () => void scheduleStore.fetchOrphans(), { immediate: true });
</script>
