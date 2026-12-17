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
      the {{ count === 1 ? 'container' : 'containers' }} no longer {{ count === 1 ? 'exists' : 'exist' }}, so
      {{ count === 1 ? 'it fails' : 'they fail' }} on every run.
    </span>
    <button class="nav-btn shrink-0" @click="open = true">Remove orphaned</button>
  </div>

  <BaseModal :is-open="open" max-width="520px" @close="close">
    <div class="flex justify-between items-center p-4 sm:p-6 border-b border-border">
      <h2 class="text-xl font-semibold text-text m-0">Remove orphaned schedules</h2>
      <button class="icon-btn icon-btn-round text-text-secondary hover:text-text" aria-label="Close" @click="close">
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
      </button>
    </div>

    <div class="p-4 sm:p-6 flex flex-col gap-3">
      <p class="text-sm text-text-secondary m-0">
        These schedules target containers that Docker no longer lists. Removing them also removes their run
        history. Backup archives on disk are kept. A schedule is also removed on its own once its container has been gone for 24 hours.
      </p>
      <ul class="m-0 p-0 list-none flex flex-col gap-1 max-h-[300px] overflow-auto" data-testid="orphaned-schedules-list">
        <li
          v-for="o in scheduleStore.orphans"
          :key="o.id"
          class="flex items-center gap-2 p-2 rounded border border-border text-xs"
        >
          <span class="text-text truncate">{{ o.name }}</span>
          <span class="text-text-secondary shrink-0">{{ SCHEDULE_ACTION_LABELS[o.action] }}</span>
          <span v-if="o.remove_at" class="text-text-secondary shrink-0 ml-auto" :title="'Removed automatically after ' + removeTime(o.remove_at)">
            removed {{ removeTime(o.remove_at) }}
          </span>
          <span class="text-warning shrink-0" :class="{ 'ml-auto': !o.remove_at }">{{ o.target_id }}</span>
        </li>
      </ul>
      <p v-if="failure" class="text-xs text-error m-0">{{ failure }}</p>
    </div>

    <div class="flex justify-end gap-2 p-4 sm:p-6 pt-4 border-t border-border">
      <button class="nav-btn" @click="close">Cancel</button>
      <button class="nav-btn warning" :disabled="busy" data-testid="orphaned-schedules-confirm" @click="confirm">
        Remove {{ count }}
      </button>
    </div>
  </BaseModal>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import BaseModal from '@/components/BaseModal.vue';
import { useScheduleStore } from '@/stores/schedules';
import { SCHEDULE_ACTION_LABELS } from '@/types/schedule';

const scheduleStore = useScheduleStore();
const open = ref(false);
const busy = ref(false);
const failure = ref<string | null>(null);
const count = computed(() => scheduleStore.orphans.length);

function removeTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString();
}

function close() {
  open.value = false;
  failure.value = null;
}

async function confirm() {
  busy.value = true;
  failure.value = null;
  const result = await scheduleStore.removeOrphans(scheduleStore.orphans.map((o) => o.id));
  busy.value = false;
  if (result.success) close();
  else failure.value = result.error ?? 'Could not remove the schedules';
}

// A schedule list refetch (live update, create, delete) is the cue that the
// answer may have changed.
watch(() => scheduleStore.schedules, () => void scheduleStore.fetchOrphans());
onMounted(() => void scheduleStore.fetchOrphans());
</script>
