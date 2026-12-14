import { onMounted, onUnmounted, ref } from 'vue';

/** Below this width the widget tile shows fewer quick buttons. */
export const NARROW_FRAME_PX = 360;

// One media query listener serves every row. It is added when the first row
// mounts and removed when the last one unmounts. The ref is read from the
// query at once, so a row's first render already has the right value.
const narrow = ref(false);
let query: MediaQueryList | null = null;
let users = 0;

const update = () => {
  if (query) narrow.value = query.matches;
};

/** True while the widget frame is narrower than NARROW_FRAME_PX. */
export function useNarrowFrame() {
  if (typeof window === 'undefined' || !window.matchMedia) return narrow;
  if (!query) {
    query = window.matchMedia(`(max-width: ${NARROW_FRAME_PX - 1}px)`);
    update();
  }
  onMounted(() => {
    if (users++ === 0 && query) {
      query.addEventListener('change', update);
      update();
    }
  });
  onUnmounted(() => {
    if (--users === 0 && query) {
      query.removeEventListener('change', update);
      query = null;
    }
  });
  return narrow;
}
