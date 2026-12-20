import { ref } from 'vue';
import { useComposeStore } from '@/stores/compose';

/** What the Remove Stack dialog asked for. */
export interface StackRemoveChoice {
  deleteFiles: boolean;
  /** Stop and delete the stack's containers and images first. Volumes are kept. */
  stopContainers: boolean;
  /** With stopContainers: kill what does not stop and force-delete the images. */
  force: boolean;
}

/**
 * Removing a stack from the plugin always asks first: it deletes the stack's
 * record, its schedules and its folder. File deletion is a checkbox in the
 * dialog and starts off, so a plain confirm touches no file. For a stack with
 * containers the dialog also offers to stop and delete them and their images,
 * on by default, and a force option, off by default.
 *
 * Bind `pending`, `confirm` and `cancel` to StackRemoveConfirmModal, mounted
 * with `v-if="pending"`, and call `request` from the stack's menu.
 */
export function useStackRemoveConfirm() {
  const composeStore = useComposeStore();
  const pending = ref<{ project: string } | null>(null);

  function request(project: string) {
    pending.value = { project };
  }

  function confirm(choice: StackRemoveChoice | boolean) {
    const project = pending.value?.project;
    pending.value = null;
    if (project === undefined) return;
    // A bare boolean is the delete-files choice alone.
    if (typeof choice === 'boolean') void composeStore.removeStack(project, choice);
    else if (choice.stopContainers) void composeStore.removeStack(project, choice.deleteFiles, { stopContainers: true, force: choice.force });
    else void composeStore.removeStack(project, choice.deleteFiles);
  }

  function cancel() {
    pending.value = null;
  }

  return { pending, request, confirm, cancel };
}
