<template>
  <template v-for="item in items" :key="item.id">
    <!-- An action that does not fit this container keeps its slot, greyed out
         like the disabled WebUI and Autostart icons, so every row shows the
         same action in the same column. A span: it has nothing to run. -->
    <span
      v-if="item.unavailable"
      :class="[unavailableClass ?? CARD_BOX_CLASS, extraClass, hideOnPhone ? 'hidden sm:flex' : 'flex', 'text-text-secondary opacity-30 cursor-not-allowed']"
      :title="`${item.label}: ${item.unavailable}`"
      role="img"
      :aria-label="`${item.label} ${containerName} (unavailable)`"
      data-quick-action
      data-unavailable
    >
      <svg xmlns="http://www.w3.org/2000/svg" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path v-for="(d, i) in item.icon.split('|')" :key="i" :d="d" />
      </svg>
    </span>
    <component
      :is="item.href ? 'a' : 'button'"
      v-else
      v-bind="item.href && !disabled ? { href: item.href } : item.href ? { 'aria-disabled': 'true' } : { type: 'button', disabled }"
      :class="[buttonClass ?? CARD_BUTTON_CLASS, tone(item), extraClass, hideOnPhone ? 'hidden sm:flex' : 'flex', disabled ? 'opacity-50 cursor-not-allowed pointer-events-none' : '']"
      :title="item.label"
      :aria-label="`${item.label} ${containerName}`"
      data-quick-action
      @click.stop="emit('run', item.id)"
    >
      <svg xmlns="http://www.w3.org/2000/svg" :width="size" :height="size" viewBox="0 0 24 24" :fill="item.solid ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path v-for="(d, i) in item.icon.split('|')" :key="i" :d="d" />
      </svg>
    </component>
  </template>
</template>

<script setup lang="ts">
import type { QuickActionButton, QuickActionId, QuickActionTone } from '@/utils/quickActions';

const props = withDefaults(defineProps<{
  items: QuickActionButton[];
  containerName: string;
  size?: number;
  /** List rows hide these below the sm breakpoint. */
  hideOnPhone?: boolean;
  /** Replaces the default card button box. Colour still comes from the component. */
  buttonClass?: string;
  /**
   * Box of a greyed-out slot. Needed with a buttonClass such as `.icon-btn`,
   * which styles only a and button, so a span must repeat its box.
   */
  unavailableClass?: string;
  /** Added to the button, such as the list row's `action-btn` tint. */
  extraClass?: string;
  /** While the container runs an action, like the other card buttons. */
  disabled?: boolean;
}>(), { size: 20, hideOnPhone: false, disabled: false });

const emit = defineEmits<{ run: [id: QuickActionId] }>();

const CARD_BOX_CLASS = 'items-center justify-center w-8 h-8 rounded';
const CARD_BUTTON_CLASS = `${CARD_BOX_CLASS} border-none cursor-pointer transition no-underline`;

// Start, Stop, Resume and Restart keep the colour of the buttons they replace.
// A card fills the button on hover; a row (custom buttonClass) only colours the icon.
const TONE_TEXT: Record<QuickActionTone, string> = { success: 'text-success', error: 'text-error', primary: 'text-primary' };
const TONE_CARD: Record<QuickActionTone, string> = {
  success: 'text-success hover:bg-success hover:text-white',
  error: 'text-error hover:bg-error hover:text-white',
  primary: 'text-primary hover:bg-primary hover:text-primary-text',
};
const tone = (item: QuickActionButton) =>
  item.tone ? (props.buttonClass ? TONE_TEXT : TONE_CARD)[item.tone] : 'text-text-secondary hover:text-text';
</script>
