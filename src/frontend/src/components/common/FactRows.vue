<template>
  <!-- A label column and its lines, such as "Deletes | 4 containers: ...".
       Folders.page draws the same rows for a parent-page dialog (`facts`). -->
  <dl class="text-xs">
    <div v-for="row in rows" :key="row.label" class="flex gap-3 py-2 border-t border-border/50 first:border-t-0 first:pt-0 last:pb-0">
      <dt class="w-14 shrink-0 text-text-secondary">{{ row.label }}</dt>
      <dd class="flex-1 min-w-0 flex flex-col gap-1 text-text wrap-anywhere">
        <span v-for="line in row.lines" :key="line">{{ line }}</span>
      </dd>
    </div>
  </dl>
</template>

<script setup lang="ts">
import type { FactRow } from '@/composables/useParentModal';

defineProps<{ rows: FactRow[] }>();
</script>
