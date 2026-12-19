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
            <span class="text-xs text-text-secondary shrink-0">{{ g.items.length }} {{ g.items.length === 1 ? 'schedule' : 'schedules' }}</span>
            <span class="ml-auto flex gap-1 shrink-0">
              <button
                v-if="g.items.some(canDisable)"
                class="nav-btn"
                :disabled="busy"
                data-testid="orphaned-group-disable"
                @click="disable(g.items.filter(canDisable).map((o) => o.id))"
              >{{ g.items.some((o) => o.enabled) ? 'Disable all' : 'Keep all off' }}</button>
              <button
                class="nav-btn warning"
                :disabled="busy"
                data-testid="orphaned-group-delete"
                @click="askDelete(g.items.map((o) => o.id), `all ${g.items.length} ${g.items.length === 1 ? 'schedule' : 'schedules'} of ${g.target}`)"
              >Delete all</button>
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
                  class="nav-btn"
                  :disabled="busy"
                  data-testid="orphaned-row-disable"
                  @click="disable([o.id])"
                >{{ o.enabled ? 'Disable' : 'Keep off' }}</button>
                <button
                  class="nav-btn warning"
                  :disabled="busy"
                  data-testid="orphaned-row-delete"
                  @click="askDelete([o.id], `the schedule \u201c${o.name}\u201d`)"
                >Delete</button>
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
        data-testid="orphaned-schedules-confirm"
        @click="askDelete(scheduleStore.orphans.map((o) => o.id), `all ${count} orphaned ${count === 1 ? 'schedule' : 'schedules'}`)"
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
import { useScheduleStore } from '@/stores/schedules';
import { useSettingsStore } from '@/stores/settings';
import { SCHEDULE_ACTION_LABELS } from '@/types/schedule';
import type { OrphanedSchedule } from '@/types/schedule';

const scheduleStore = useScheduleStore();
const settingsStore = useSettingsStore();
const open = ref(false);
const busy = ref(false);
const failure = ref<string | null>(null);
const pendingDelete = ref<{ ids: number[]; what: string } | null>(null);
const count = computed(() => scheduleStore.orphans.length);

/** Orphans grouped by the missing container, in first-seen order. */
const groups = computed(() => {
  const byTarget = new Map<string, OrphanedSchedule[]>();
  for (const o of scheduleStore.orphans) {
    const list = byTarget.get(o.target_id);
    if (list) list.push(o);
    else byTarget.set(o.target_id, [o]);
  }
  return [...byTarget].map(([target, items]) => ({ target, items }));
});

function stateLabel(o: OrphanedSchedule): string {
  if (o.enabled) return 'On';
  if (o.disabled_reason === 'container_missing') return 'Off: container missing';
  if (o.disabled_reason === 'repeated_failures') return 'Off: failed 3 times';
  return 'Off';
}

/**
 * On, or off only until its container returns (the re-enable setting is on
 * and the plugin switched it off). Disabling the second kind pins it off.
 */
function canDisable(o: OrphanedSchedule): boolean {
  return o.enabled || (settingsStore.schedulesReenableOnReturn && o.disabled_reason === 'container_missing');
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
  const result = await action();
  if (result.success) await scheduleStore.fetchOrphans();
  else failure.value = result.error ?? fallback;
  busy.value = false;
}

function disable(ids: number[]) {
  // `pin` clears the plugin's own mark, so the schedule stays off when its
  // container returns.
  return run(
    () => scheduleStore.bulkSetEnabled(ids.map((id) => ({ id, enabled: false, pin: true }))),
    'Could not disable the schedules',
  );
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
