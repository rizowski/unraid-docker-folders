<template>
  <template v-for="item in items" :key="item.id">
    <a
      v-if="item.href"
      :href="item.href"
      :class="[buttonClass ?? CARD_BUTTON_CLASS, hideOnPhone ? 'hidden sm:flex' : 'flex']"
      :title="item.label"
      :aria-label="`${item.label} ${containerName}`"
      data-quick-action
      @click.stop="emit('run', item.id)"
    >
      <svg xmlns="http://www.w3.org/2000/svg" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path v-for="(d, i) in item.icon.split('|')" :key="i" :d="d" />
      </svg>
    </a>
    <button
      v-else
      type="button"
      :class="[buttonClass ?? CARD_BUTTON_CLASS, hideOnPhone ? 'hidden sm:flex' : 'flex']"
      :title="item.label"
      :aria-label="`${item.label} ${containerName}`"
      data-quick-action
      @click.stop="emit('run', item.id)"
    >
      <svg xmlns="http://www.w3.org/2000/svg" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path v-for="(d, i) in item.icon.split('|')" :key="i" :d="d" />
      </svg>
    </button>
  </template>
</template>

<script setup lang="ts">
import type { QuickActionId } from '@/utils/quickActions';

export interface QuickActionButton {
  id: QuickActionId;
  label: string;
  icon: string;
  /** Set for a plain link, such as Edit on an Unraid template. */
  href?: string;
}

withDefaults(defineProps<{
  items: QuickActionButton[];
  containerName: string;
  size?: number;
  /** List rows hide these below the sm breakpoint. */
  hideOnPhone?: boolean;
  /** Replaces the default card button look. */
  buttonClass?: string;
}>(), { size: 20, hideOnPhone: false });

const emit = defineEmits<{ run: [id: QuickActionId] }>();

const CARD_BUTTON_CLASS = 'items-center justify-center w-8 h-8 border-none rounded cursor-pointer transition text-text-secondary hover:text-text no-underline';
</script>
