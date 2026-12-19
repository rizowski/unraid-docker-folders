<template>
  <BaseModal v-if="!inIframe" :is-open="isOpen" max-width="672px" @close="handleClose">
          <div class="flex items-center justify-between px-6 py-4 border-b border-border">
            <div class="min-w-0">
              <h2 class="text-base font-semibold text-text truncate">{{ heading }}</h2>
              <p class="text-xs text-text-secondary font-mono truncate mt-0.5">{{ projectName }}</p>
            </div>
            <button
              v-if="isDone"
              @click="handleClose"
              class="icon-btn cursor-pointer text-text-secondary hover:text-text shrink-0"
              aria-label="Close"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="flex-1 overflow-hidden px-6 py-4 flex flex-col gap-3 min-h-0">
            <div class="flex items-center gap-2 text-sm">
              <svg v-if="!isDone" class="animate-spin h-4 w-4 text-primary shrink-0" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
              </svg>
              <svg v-else-if="isComplete" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-success shrink-0">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-error shrink-0">
                <circle cx="12" cy="12" r="10" /><line x1="15" y1="9" x2="9" y2="15" /><line x1="9" y1="9" x2="15" y2="15" />
              </svg>
              <span class="text-text">{{ statusMessage }}</span>
            </div>

            <pre
              ref="logEl"
              class="flex-1 min-h-[200px] overflow-auto m-0 p-3 rounded text-xs font-mono whitespace-pre-wrap break-all bg-bg-card border border-border text-text-secondary"
            >{{ logText }}</pre>

            <div
              v-if="explanation"
              data-testid="compose-explanation"
              class="flex flex-col gap-1 p-3 rounded border border-border bg-bg-card text-sm text-text"
            >
              <p class="m-0 font-medium">{{ explanation.summary }}</p>
              <p v-if="explanation.subject || explanation.service" class="m-0 text-xs text-text-secondary">
                <template v-if="explanation.service">Service <span class="font-mono text-text">{{ explanation.service }}</span></template>
                <template v-if="explanation.service && explanation.subject"> · </template>
                <template v-if="explanation.subject">Value <span class="font-mono text-text break-all">{{ explanation.subject }}</span></template>
              </p>
              <p class="m-0 text-xs text-text-secondary">{{ explanation.hint }}</p>
              <p v-if="explanation.env_vars.length" class="m-0 text-xs text-text-secondary">
                Variables this file uses that are already set in the environment compose runs in:
                <span class="font-mono text-text">{{ explanation.env_vars.join(', ') }}</span>
              </p>
              <p class="m-0 text-xs text-text-secondary">The original message is in the log above.</p>
            </div>

            <div v-if="errorMessage" class="text-sm text-error bg-error/10 px-3 py-2 rounded">
              {{ errorMessage }}
            </div>
          </div>

          <div v-if="isDone" class="px-6 py-3 border-t border-border flex justify-end">
            <button
              @click="handleClose"
              class="px-4 py-1.5 bg-bg border border-border rounded cursor-pointer text-sm text-text hover:brightness-110 transition"
            >Close</button>
          </div>
  </BaseModal>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue';
import { useBackend } from '@/backends';
import { useParentModal } from '@/composables/useParentModal';
import BaseModal from '@/components/BaseModal.vue';
import type { ComposeErrorExplanation } from '@/types/compose';
import { explanationLines } from '@/utils/composeExplanation';

type ComposeProgressMode = 'up' | 'pull';

interface Props {
  isOpen: boolean;
  projectName: string;
  /** 'up' pulls then starts the stack; 'pull' only pulls images. */
  mode?: ComposeProgressMode;
  forceRecreate?: boolean;
}

const props = withDefaults(defineProps<Props>(), { mode: 'up', forceRecreate: false });

const isPull = computed(() => props.mode === 'pull');
const heading = computed(() => (isPull.value ? 'Pull Images' : 'Start Stack'));

const emit = defineEmits<{
  close: [];
  complete: [project: string];
}>();

const statusMessage = ref('Preparing...');
const errorMessage = ref('');
const explanation = ref<ComposeErrorExplanation | null>(null);
const isComplete = ref(false);
const isDone = ref(false);
const logLines = ref<string[]>([]);
const logText = computed(() => logLines.value.join('\n'));
const logEl = ref<HTMLPreElement | null>(null);
let abortController: AbortController | null = null;

const parentModal = useParentModal({
  onAction({ actionId }) {
    if (actionId === 'close' || actionId === 'cancel') {
      if (isDone.value) emit('close');
    }
  },
});

const { inIframe } = parentModal;

function openParent() {
  parentModal.open({
    kind: 'compose-progress',
    title: `${heading.value} — ${props.projectName}`,
    size: 'lg',
    fillHeight: true,
    dismissable: false,
    fields: [
      { type: 'status', id: 'status', message: statusMessage.value, spinner: true },
      { type: 'log', id: 'log', content: '', fillHeight: true },
    ],
    actions: [
      { id: 'close', label: 'Close', variant: 'default', hidden: true },
    ],
  });
}

function patchStatus() {
  if (!inIframe) return;
  parentModal.update({
    fields: [
      {
        id: 'status',
        message: statusMessage.value,
        spinner: !isDone.value,
        variant: !isDone.value ? 'info' : (isComplete.value ? 'success' : 'error'),
      },
    ],
  });
}

function patchLog() {
  if (!inIframe) return;
  parentModal.update({
    fields: [{ id: 'log', content: logText.value }],
  });
}

function showCloseButton() {
  if (!inIframe) return;
  parentModal.update({
    dismissable: true,
    actions: [{ id: 'close', label: 'Close', variant: 'default' }],
  });
}

function appendLine(line: string) {
  logLines.value.push(line);
  // Cap to last 2000 lines to avoid runaway memory
  if (logLines.value.length > 2000) {
    logLines.value.splice(0, logLines.value.length - 2000);
  }
  patchLog();
  nextTick(() => {
    if (logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight;
  });
}

function reset() {
  statusMessage.value = 'Preparing...';
  errorMessage.value = '';
  explanation.value = null;
  isComplete.value = false;
  isDone.value = false;
  logLines.value = [];
}

function handleClose() {
  if (!isDone.value) return;
  emit('close');
}

async function startStream() {
  reset();
  if (inIframe) openParent();

  abortController = new AbortController();

  try {
    await useBackend().streams.compose(
      props.projectName,
      props.mode,
      { forceRecreate: props.forceRecreate },
      handleSSEEvent,
      abortController.signal,
    );
  } catch (e: any) {
    if (e.name !== 'AbortError') {
      errorMessage.value = e.message || (isPull.value ? 'Image pull failed' : 'Stack start failed');
      statusMessage.value = 'Error';
    }
  }

  isDone.value = true;
  patchStatus();
  showCloseButton();
}

function handleSSEEvent(event: string, data: any) {
  switch (event) {
    case 'status':
      statusMessage.value = data.message || statusMessage.value;
      patchStatus();
      break;
    case 'phase':
      statusMessage.value = data.message || data.phase || statusMessage.value;
      patchStatus();
      // Also write a divider line into the log so users see phase boundaries
      appendLine(`▶ ${statusMessage.value}`);
      break;
    case 'log':
      if (typeof data.line === 'string') appendLine(data.line);
      break;
    case 'complete':
      statusMessage.value = data.message || (isPull.value ? 'Images pulled' : 'Stack started');
      isComplete.value = true;
      patchStatus();
      emit('complete', props.projectName);
      break;
    case 'error':
      errorMessage.value = data.message || 'Failed';
      if (data.explanation && typeof data.explanation.summary === 'string') {
        explanation.value = {
          ...data.explanation,
          env_vars: Array.isArray(data.explanation.env_vars) ? data.explanation.env_vars : [],
        };
        // The Unraid-side modal shows only a status and a log, so the
        // explanation goes into the log there.
        if (inIframe) for (const line of explanationLines(explanation.value!)) appendLine(line);
      }
      statusMessage.value = 'Error';
      patchStatus();
      break;
    case 'done':
      isDone.value = true;
      patchStatus();
      showCloseButton();
      break;
  }
}

watch(
  () => props.isOpen,
  (open) => {
    if (open) {
      startStream();
    } else {
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
      if (inIframe) parentModal.close();
    }
  },
);
</script>
