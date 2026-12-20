<template>
  <!-- What the last Remove Stack with "stop and delete containers" did. The
       stack's row and folder are gone after a success, so the result shows
       here, in the same row chrome as OrphanedSchedulesNotice. -->
  <div
    v-if="outcome"
    data-testid="stack-teardown-notice"
    class="flex items-start gap-3 px-3 py-2 mb-4 rounded border border-border bg-bg text-sm"
    :role="outcome.error !== undefined ? 'alert' : 'status'"
  >
    <svg v-if="outcome.error !== undefined" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-error shrink-0 mt-0.5"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg>
    <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-success shrink-0 mt-0.5"><polyline points="20 6 9 17 4 12" /></svg>

    <div class="flex-1 min-w-0 flex flex-col gap-0.5 text-xs text-text-secondary">
      <template v-if="outcome.error !== undefined">
        <span class="text-error" data-testid="stack-teardown-failure">Could not remove stack {{ outcome.project }}: {{ outcome.error }}</span>
        <span>The stack is still in Docker Folders. Remove it again to retry, or tick Force.</span>
      </template>
      <template v-else>
        <span class="text-text">Removed stack {{ outcome.project }}.</span>
        <span v-if="!teardown">It had no containers to stop.</span>
        <template v-else>
          <span data-testid="stack-teardown-containers">{{ listLine('Containers removed', teardown.containers_removed) }}</span>
          <span data-testid="stack-teardown-images">{{ listLine('Images removed', teardown.images_removed) }}</span>
          <span v-if="teardown.images_kept.length" data-testid="stack-teardown-kept">
            Images kept:
            <template v-for="(kept, i) in teardown.images_kept" :key="kept.image">{{ i > 0 ? '; ' : '' }}<span class="text-text">{{ kept.image }}</span> ({{ kept.reason }})</template>
          </span>
          <span>Volumes were kept.</span>
        </template>
      </template>
    </div>

    <button
      type="button"
      class="icon-btn icon-btn-round text-text-secondary hover:text-text shrink-0"
      aria-label="Dismiss"
      title="Dismiss"
      data-testid="stack-teardown-dismiss"
      @click="composeStore.dismissTeardownOutcome()"
    >
      <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useComposeStore } from '@/stores/compose';

const composeStore = useComposeStore();
const outcome = computed(() => composeStore.teardownOutcome);
const teardown = computed(() => outcome.value?.teardown ?? null);

function listLine(what: string, items: string[]): string {
  return items.length ? `${what}: ${items.join(', ')}` : `${what}: none`;
}
</script>
