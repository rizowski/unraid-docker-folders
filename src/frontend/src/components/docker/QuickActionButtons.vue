<template>
  <component
    :is="item.href ? 'a' : 'button'"
    v-for="item in items"
    :key="item.id"
    v-bind="item.href ? { href: item.href } : { type: 'button' }"
    :class="[buttonClass ?? CARD_BUTTON_CLASS, hideOnPhone ? 'hidden sm:flex' : 'flex']"
    :title="item.label"
    :aria-label="`${item.label} ${containerName}`"
    data-quick-action
    @click.stop="emit('run', item.id)"
  >
    <svg xmlns="http://www.w3.org/2000/svg" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path v-for="(d, i) in item.icon.split('|')" :key="i" :d="d" />
    </svg>
  </component>
</template>

<script setup lang="ts">
import type { QuickActionButton, QuickActionId } from '@/utils/quickActions';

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
