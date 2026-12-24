import { computed, type ComputedRef } from 'vue';
import { useDockerStore, type Container } from '@/stores/docker';
import { useSettingsStore } from '@/stores/settings';
import { networkOwnerOf, type WebuiUrlOptions } from '@/utils/containerDisplay';

/**
 * Everything a container's WebUI link depends on besides the container: the
 * user's settings, and the container whose network it joins. Any view that
 * shows a WebUI link takes its options from here.
 */
export function useWebuiOptions(container: () => Container): ComputedRef<WebuiUrlOptions> {
  const dockerStore = useDockerStore();
  const settingsStore = useSettingsStore();
  return computed(() => ({
    ...settingsStore.webuiUrlOptions,
    networkOwner: networkOwnerOf(container(), dockerStore.containers),
  }));
}
