import { onMounted, onUnmounted, ref } from 'vue';

/** Below this width the widget tile shows one quick button, not two. */
export const NARROW_FRAME_PX = 360;

/** True while the widget frame is narrower than NARROW_FRAME_PX. */
export function useNarrowFrame() {
  const narrow = ref(false);
  if (typeof window === 'undefined' || !window.matchMedia) return narrow;
  const query = window.matchMedia(`(max-width: ${NARROW_FRAME_PX - 1}px)`);
  const update = () => (narrow.value = query.matches);
  update();
  onMounted(() => query.addEventListener('change', update));
  onUnmounted(() => query.removeEventListener('change', update));
  return narrow;
}
