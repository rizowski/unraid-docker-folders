import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import StackRemoveConfirmModal from '../StackRemoveConfirmModal.vue';
import ConfirmModal from '@/components/ConfirmModal.vue';
import { useComposeStore } from '@/stores/compose';
import { useDockerStore } from '@/stores/docker';
import { makeContainer } from '@/test/fixtures';
import type { ComposeStack } from '@/types/compose';

function makeStack(project_name: string, own_files?: boolean): ComposeStack {
  return {
    project_name,
    working_dir: null,
    own_files,
    compose_file: null,
    env_file: null,
    autostart: false,
    autostart_force_recreate: false,
    description: null,
    imported_from: null,
    services_running: 0,
    services_total: 0,
  };
}

let pinia: Pinia;

function mountFull(project = 'immich') {
  return mount(StackRemoveConfirmModal, { props: { project }, global: { plugins: [pinia], stubs: { teleport: true } } });
}

function mountModal(project = 'immich') {
  return mountFull(project).findComponent(ConfirmModal).props();
}

function container(id: string, name: string, image: string, project?: string) {
  return makeContainer({ id, name, image, labels: project ? { 'com.docker.compose.project': project } : {} });
}

function enableManagement(enabled = true) {
  const compose = useComposeStore();
  compose.status = { ...compose.status, compose_available: true, management_enabled: enabled };
  compose.statusChecked = true;
}

function withContainers(ownFiles = false, management = true) {
  useComposeStore().stacks = [makeStack('immich', ownFiles)];
  enableManagement(management);
  useDockerStore().containers = [container('a', 'web', 'nginx:1', 'immich'), container('b', 'db', 'postgres:16', 'immich')];
}

const FORCE_BOX = { id: 'force', label: 'Force', hint: 'Kills containers without waiting. Also works with a broken compose file.' };
const FILES_BOX = { id: 'files', label: 'Delete the compose files too' };

describe('StackRemoveConfirmModal without containers', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('names the stack, and lists what goes and what stays', () => {
    useComposeStore().stacks = [makeStack('immich')];
    const props = mountModal();
    expect(props.title).toBe('Remove immich');
    expect(props.facts).toEqual([
      { label: 'Deletes', lines: ['The folder and its schedules'] },
      { label: 'Keeps', lines: ['Volumes and compose files'] },
    ]);
    expect(props.confirmDisabled).toBe(false);
  });

  it('offers the delete-files box only for a stack in the plugin own folder', () => {
    useComposeStore().stacks = [makeStack('immich', true), makeStack('other', false), makeStack('plain')];
    const props = mountModal();
    expect(props.checkboxes).toEqual([FILES_BOX]);
    // The box decides about the files, so the list does not promise to keep them.
    expect(props.facts?.[1].lines).toEqual(['Volumes']);
    expect(mountModal('other').checkboxes).toEqual([]);
    expect(mountModal('plain').checkboxes).toEqual([]);
  });

  it('confirms without a teardown', () => {
    useComposeStore().stacks = [makeStack('immich', true)];
    const wrapper = mountFull();
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { files: true });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: true, stopContainers: false, force: false }]]);
  });

  it('offers the teardown again after a failed removal, for what it left behind', () => {
    useComposeStore().stacks = [makeStack('immich')];
    enableManagement();
    useComposeStore().stackActionStatus.set('immich', { kind: 'remove', error: 'Docker stopped answering', teardown: true });
    const wrapper = mountFull();
    const modal = wrapper.findComponent(ConfirmModal);
    expect(modal.props().facts?.[0].lines).toEqual(['Images and networks the last try left behind', 'The folder and its schedules']);
    expect(modal.props().checkboxes).toEqual([FORCE_BOX]);
    modal.vm.$emit('confirm', false, false, { force: false });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: false, stopContainers: true, force: false }]]);
  });

  it('offers no teardown after a failed removal that did not try one', () => {
    useComposeStore().stacks = [makeStack('immich')];
    enableManagement();
    useComposeStore().stackActionStatus.set('immich', { kind: 'remove', error: 'Failed' });
    expect(mountModal().checkboxes).toEqual([]);
    expect(mountModal().facts?.[0].lines).toEqual(['The folder and its schedules']);
  });

  it('offers no teardown after a failed removal while Compose management is off', () => {
    useComposeStore().stacks = [makeStack('immich')];
    enableManagement(false);
    useComposeStore().stackActionStatus.set('immich', { kind: 'remove', error: 'Failed', teardown: true });
    expect(mountModal().checkboxes).toEqual([]);
    expect(mountModal().confirmDisabled).toBe(false);
  });

  it('does not start a teardown when containers appear while the dialog is open', async () => {
    useComposeStore().stacks = [makeStack('immich', true)];
    enableManagement();
    const wrapper = mountFull();
    useDockerStore().containers = [container('a', 'web', 'nginx:1', 'immich')];
    await wrapper.vm.$nextTick();
    expect(wrapper.findComponent(ConfirmModal).props().facts?.[0].lines).toEqual(['The folder and its schedules']);
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { files: true });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: true, stopContainers: false, force: false }]]);
  });
});

describe('StackRemoveConfirmModal with containers', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('lists the containers by name and counts the images', () => {
    withContainers();
    expect(mountModal().facts?.[0]).toEqual({ label: 'Deletes', lines: ['2 containers: db, web', '2 images', 'The folder and its schedules'] });
  });

  it('names an image another container uses as kept, and does not count it as deleted', () => {
    withContainers();
    useDockerStore().containers.push(container('c', 'other-db', 'postgres:16'));
    const facts = mountModal().facts!;
    expect(facts[0].lines).toContain('1 image');
    expect(facts[1].lines).toEqual(['Volumes and compose files', 'postgres:16, used by another container']);
  });

  it('offers force, off, and the files box for a stack in the plugin own folder', () => {
    withContainers();
    expect(mountModal().checkboxes).toEqual([FORCE_BOX]);
    withContainers(true);
    expect(mountModal().checkboxes).toEqual([FILES_BOX, FORCE_BOX]);
  });

  it('cannot be confirmed while Compose management is off, and says why', () => {
    withContainers(true, false);
    const props = mountModal();
    expect(props.confirmDisabled).toBe(true);
    expect(props.checkboxes).toEqual([]);
    expect(props.facts).toEqual([]);
    expect(props.message).toBe(
      'This stack still has 2 containers, and Docker Folders cannot delete them now (Compose management is unavailable). Delete the containers first.',
    );
  });

  it('takes the containers down by default, without force or files', () => {
    withContainers(true);
    const wrapper = mountFull();
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { files: false, force: false });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: false, stopContainers: true, force: false }]]);
  });

  it('confirms with force and files', () => {
    withContainers(true);
    const wrapper = mountFull();
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { files: true, force: true });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: true, stopContainers: true, force: true }]]);
  });

  it('keeps its meaning when the containers go away while the dialog is open', async () => {
    withContainers(true);
    const wrapper = mountFull();
    useDockerStore().containers = [];
    await wrapper.vm.$nextTick();
    const modal = wrapper.findComponent(ConfirmModal);
    expect(modal.props().checkboxes).toEqual([FILES_BOX, FORCE_BOX]);
    modal.vm.$emit('confirm', false, false, { files: false, force: false });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: false, stopContainers: true, force: false }]]);
  });
});
