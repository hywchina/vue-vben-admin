<script setup lang="ts">
import type {
  LocalEditDraft,
  LocalEditMode,
} from '#/modules/platform/local-image-edit';
import type { CapabilityField } from '#/modules/platform/types';

import { reactive, ref } from 'vue';

import { IconifyIcon } from '@vben/icons';

import { Modal } from 'ant-design-vue';

import ComfyMaskEditor from '#/components/platform/comfy-mask-editor.vue';
import { localEditTools } from '#/modules/platform/local-image-edit';
import { platformSemanticIcons } from '#/modules/platform/semantic-icons';
import { platformUiIcons } from '#/modules/platform/ui-icons';

import CapabilityMediaField from '../workspace/capability-media-field.vue';

const props = defineProps<{
  assetId: string;
  assetName?: string;
  baseUrl: string;
  draft: LocalEditDraft;
  enabledTools: LocalEditMode[];
  maskUrl?: string;
  mode: LocalEditMode;
  saveMask: (file: File) => Promise<unknown>;
}>();

const emit = defineEmits<{
  close: [];
  saveRegion: [mode: 'color' | 'number', value: string];
}>();

const toolIcons = {
  color: platformUiIcons.scanLine,
  mask: platformSemanticIcons.mask,
  number: platformUiIcons.tags,
};
const active = ref(props.mode);
const visited = reactive(new Set([props.mode]));
const savingMask = ref(false);
const expanded = ref(false);
const regionValues = reactive({
  color: props.draft.color,
  number: props.draft.number,
});
const regionField: CapabilityField = {
  acceptedKinds: ['image'],
  advanced: false,
  assetIndex: 0,
  integer: false,
  key: 'regionMarks',
  label: '区域标记',
  options: [],
  required: true,
  type: 'region',
  uiControl: 'default',
};

function switchTool(mode: LocalEditMode) {
  visited.add(mode);
  active.value = mode;
}

async function applyMask(file: File) {
  savingMask.value = true;
  try {
    await props.saveMask(file);
  } finally {
    savingMask.value = false;
  }
}

function close() {
  if (!savingMask.value) emit('close');
}
</script>

<template>
  <Modal
    :closable="!savingMask"
    :footer="null"
    :keyboard="!savingMask"
    :mask-closable="false"
    :open="true"
    :style="{
      top: expanded ? '0' : '3vh',
      paddingBottom: 0,
      maxWidth: '100vw',
      margin: '0 auto',
    }"
    :width="expanded ? '100vw' : '94vw'"
    :wrap-class-name="
      expanded ? 'rail-edit-modal rail-edit-expanded' : 'rail-edit-modal'
    "
    @cancel="close"
  >
    <template #title>
      <div class="local-editor-header">
        局部编辑
        <button
          type="button"
          :aria-pressed="expanded"
          @click="expanded = !expanded"
        >
          <IconifyIcon
            :icon="
              expanded ? platformUiIcons.minimize2 : platformUiIcons.maximize2
            "
          />
          {{ expanded ? '退出全屏' : '全屏' }}
        </button>
      </div>
    </template>
    <div class="local-image-editor">
      <nav aria-label="局部编辑工具" class="local-image-editor__tools">
        <button
          v-for="tool in localEditTools"
          :key="tool.mode"
          :aria-pressed="active === tool.mode"
          :disabled="savingMask || !enabledTools.includes(tool.mode)"
          type="button"
          @click="switchTool(tool.mode)"
        >
          <IconifyIcon :icon="toolIcons[tool.mode]" />
          {{ tool.label }}
        </button>
      </nav>
      <div class="local-image-editor__workarea">
        <ComfyMaskEditor
          v-if="visited.has('mask')"
          v-show="active === 'mask'"
          :active="active === 'mask'"
          :mask-src="maskUrl"
          :on-save="applyMask"
          :open="true"
          :src="baseUrl"
          :title="assetName"
          embedded
          @update:open="close"
        />
        <template v-for="tool in localEditTools" :key="tool.mode">
          <CapabilityMediaField
            v-if="tool.mode !== 'mask' && visited.has(tool.mode)"
            v-show="active === tool.mode"
            :assets="[]"
            :editor-preview-url="baseUrl"
            :embedded-region="tool.mode"
            :field="regionField"
            :selected-asset-id="assetId"
            :value="regionValues[tool.mode]"
            accent="#c51f3a"
            @region-applied="emit('saveRegion', tool.mode, $event)"
            @update:value="regionValues[tool.mode] = $event"
          />
        </template>
      </div>
    </div>
  </Modal>
</template>

<style scoped>
.local-image-editor {
  display: grid;
  grid-template-columns: minmax(90px, 118px) minmax(0, 1fr);
  gap: 12px;
  height: 100%;
  min-height: 0;
}

.local-image-editor__tools {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.local-image-editor__tools button {
  display: flex;
  gap: 6px;
  align-items: center;
  min-height: 38px;
  padding: 6px 10px;
  text-align: start;
  border: 1px solid var(--rail-theme-border, #dadde2);
  border-radius: 7px;
}

.local-image-editor__tools button[aria-pressed='true'] {
  color: var(--rail-theme-accent, #b62547);
  background: color-mix(in srgb, #c51f3a 10%, transparent);
  border-color: currentcolor;
}

.local-image-editor__tools button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.local-image-editor__workarea {
  min-width: 0;
  min-height: 0;
  overflow: auto;
}

.local-image-editor__workarea :deep(.media-field) {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.local-image-editor__workarea :deep(.media-field > section) {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.local-image-editor__workarea :deep(.editor-viewport) {
  flex: 1;
  height: auto;
  min-height: 180px;
  background: var(--rail-theme-surface, #f3f5f7);
}

.local-image-editor__workarea :deep(.editor-canvas-stack img),
.local-image-editor__workarea :deep(.editor-canvas-stack canvas) {
  max-height: 100%;
}

.local-editor-header,
.local-editor-header button {
  display: flex;
  gap: 6px;
  align-items: center;
}

.local-editor-header {
  justify-content: space-between;
  padding-right: 38px;
}

.local-editor-header button {
  padding: 4px 10px;
  font-size: 14px;
  color: var(--rail-theme-text, #263345);
  cursor: pointer;
  border-radius: 6px;
}

.local-editor-header button:hover {
  background: var(--rail-theme-border, #edf0f3);
}

.local-image-editor__workarea :deep(.embedded-mask-editor) {
  height: 100%;
  overflow: hidden;
  border-radius: 8px;
}

@media (width <= 660px) {
  .local-image-editor {
    grid-template-rows: auto minmax(0, 1fr);
    grid-template-columns: minmax(0, 1fr);
  }

  .local-image-editor__tools {
    flex-flow: row wrap;
  }
}
</style>

<style>
.rail-edit-modal .ant-modal-content {
  display: flex;
  flex-direction: column;
  height: 94dvh;
  min-height: 410px;
}

.rail-edit-modal .ant-modal-body {
  flex: 1;
  min-height: 0;
}

.rail-edit-expanded .ant-modal-content {
  height: 100dvh;
  border-radius: 0;
}
</style>
