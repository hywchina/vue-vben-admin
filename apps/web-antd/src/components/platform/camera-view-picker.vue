<script lang="ts" setup>
import type { CameraView } from '#/modules/platform/camera-views';

import { computed, ref } from 'vue';

import { IconifyIcon } from '@vben/icons';

import { Button, Checkbox, message, Popover } from 'ant-design-vue';

import {
  cameraViewDescription,
  cameraViewDetails,
  cameraViewLabel,
  cameraViewValues,
} from '#/modules/platform/camera-views';
import { platformUiIcons } from '#/modules/platform/ui-icons';

import CameraPoseEditor from './camera-pose-editor.vue';

const props = defineProps<{
  count?: unknown;
  defaults?: unknown;
  previewUrl?: string;
  value: unknown;
}>();
const emit = defineEmits<{ change: [value: CameraView[]] }>();
const open = ref(false);
const editing = ref<CameraView>();
const views = computed(() => cameraViewValues(props.value));
const selected = computed(() => views.value.filter(({ enabled }) => enabled));
function edit(view: CameraView) {
  open.value = false;
  editing.value = { ...view };
}
function closeEditor() {
  editing.value = undefined;
  open.value = true;
}
const outputPlan = computed(() => {
  const total =
    typeof props.count === 'number' ? props.count : selected.value.length;
  return selected.value
    .map(
      (view, index) =>
        `${cameraViewLabel(view)} ${Math.floor(total / selected.value.length) + (index < total % selected.value.length ? 1 : 0)} 张`,
    )
    .join(' / ');
});
function update(next: CameraView[]) {
  const signatures = next
    .filter(({ enabled }) => enabled)
    .map(
      ({ horizontal, vertical, zoom }) => `${horizontal}/${vertical}/${zoom}`,
    );
  if (signatures.length > 8) {
    message.warning('最多可选 8 个视角，请先取消一项');
    return false;
  }
  if (new Set(signatures).size !== signatures.length) {
    message.warning('已选视角的方向、俯仰和景别不能完全相同');
    return false;
  }
  emit('change', next);
  return true;
}
function toggle(view: CameraView, enabled: boolean) {
  update(
    views.value.map((item) =>
      item.id === view.id ? { ...item, enabled } : item,
    ),
  );
}
function saveEdit() {
  const next = editing.value;
  if (
    next &&
    update(
      views.value.map((item) => (item.id === next.id ? { ...next } : item)),
    )
  )
    closeEditor();
}
</script>
<template>
  <Popover
    v-model:open="open"
    placement="top"
    trigger="click"
    overlay-class-name="camera-view-popover"
  >
    <template #content>
      <section
        class="camera-view-picker"
        aria-label="视角选择"
        data-testid="camera-view-picker"
      >
        <header>
          <strong>视角选择</strong>
          <small>可多选，每个视角均可单独调整</small>
        </header>
        <div
          v-for="view in views"
          :key="view.id"
          class="view-item"
          :class="{ 'view-item--selected': view.enabled }"
        >
          <div class="view-row">
            <Checkbox
              :checked="view.enabled"
              :aria-label="`选择${cameraViewLabel(view)}`"
              @update:checked="toggle(view, $event)"
            >
              <span>{{ cameraViewLabel(view) }}</span>
              <small>
                {{ cameraViewDetails(view).verticalLabel }} ·
                {{ cameraViewDetails(view).distanceLabel }}
              </small>
            </Checkbox>
            <Button
              type="text"
              size="small"
              :aria-label="`调整${cameraViewLabel(view)}`"
              @click="edit(view)"
            >
              <IconifyIcon :icon="platformUiIcons.slidersHorizontal" />
              调整
            </Button>
          </div>
        </div>
        <p v-if="selected.length" class="view-plan" aria-live="polite">
          本次出图 {{ outputPlan }}
        </p>
        <p v-else class="view-plan" role="status">请至少选择一个视角</p>
        <footer>
          <span>已选 {{ selected.length }} 个视角 · 最多 8 张</span>
          <Button type="primary" size="small" @click="open = false">
            完成
          </Button>
        </footer>
      </section>
    </template>
    <button
      class="camera-view-trigger"
      :class="{ 'camera-view-trigger--open': open }"
      :aria-expanded="open"
      :aria-label="`视角选择，已选 ${selected.length} 个视角`"
      type="button"
      data-param-key="cameraViews"
      :title="selected.map(cameraViewDescription).join('；')"
    >
      <IconifyIcon :icon="platformUiIcons.camera" />
      <span>视角选择</span>
      <strong>
        {{ selected.length }}
      </strong>
      <IconifyIcon :icon="platformUiIcons.chevronDown" />
    </button>
  </Popover>
  <CameraPoseEditor
    v-if="editing"
    v-model="editing"
    :preset="cameraViewValues(defaults).find((v) => v.id === editing?.id)"
    :preview-url="previewUrl"
    @cancel="closeEditor"
    @save="saveEdit"
  />
</template>
<style scoped>
.camera-view-picker {
  width: min(398px, calc(100vw - 64px));
  max-height: min(680px, calc(100dvh - 112px));
  overflow: auto;
  overscroll-behavior: contain;
  color: var(--rail-theme-text, #32323b);
}

.camera-view-picker header,
.view-row,
.camera-view-picker footer,
.camera-view-trigger {
  display: flex;
  gap: 8px;
  align-items: center;
}

.camera-view-picker header {
  margin: 2px 2px 12px;
}

.camera-view-picker strong {
  font-size: 16px;
  font-weight: 600;
}

.camera-view-picker small,
.camera-view-picker footer,
.view-plan {
  font-size: 12px;
  color: var(--rail-theme-secondary, #7a858c);
}

.view-row {
  justify-content: space-between;
  min-height: 41px;
  padding: 0 7px 0 10px;
}

.view-row small {
  margin-left: 8px;
}

.view-row :deep(.ant-checkbox-wrapper) {
  flex: 1;
}

.view-plan {
  margin: 10px 0;
  overflow-wrap: anywhere;
}

.camera-view-picker footer {
  justify-content: space-between;
  padding-top: 10px;
  border-top: 1px solid var(--rail-theme-border, #e5e7eb);
}

.view-item {
  margin: 3px 0;
  border-radius: 8px;
}

.view-item--selected {
  background: color-mix(
    in srgb,
    var(--rail-theme-accent, #e83d66) 8%,
    transparent
  );
}

.view-row button {
  display: inline-flex;
  flex: none;
  gap: 5px;
  align-items: center;
  height: 28px;
  padding: 0 7px;
  font-size: 13px;
  color: var(--rail-theme-secondary, #616875);
  border-radius: 6px;
}

.view-item--selected .view-row :deep(.ant-checkbox-wrapper),
.view-item--selected .view-row button {
  font-weight: 500;
  color: var(--rail-theme-accent, #c91d49);
}

.view-row button:hover,
.view-row button:focus-visible {
  color: var(--rail-theme-accent, #c91d49);
  background: var(--rail-theme-surface, #fff);
  border-color: var(--rail-theme-accent, #e83d66);
}

.camera-view-picker footer button {
  height: 31px;
  padding: 0 17px;
  border-radius: 7px;
}

button.camera-view-trigger[data-param-key] {
  --camera-accent: var(--rail-theme-accent, #e83d66);

  display: inline-flex;
  flex: none;
  gap: 7px;
  justify-content: center;
  height: 36px;
  padding: 0 10px;
  font-weight: 600;
  color: var(--camera-accent);
  white-space: nowrap;
  cursor: pointer;
  background: color-mix(in srgb, var(--camera-accent) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--camera-accent) 70%, transparent);
  border-radius: 9px;
}

.camera-view-trigger strong {
  min-width: 21px;
  padding: 0 5px;
  font-size: 12px;
  font-weight: 600;
  line-height: 20px;
  color: white;
  text-align: center;
  background: var(--camera-accent);
  border-radius: 12px;
}

button.camera-view-trigger[data-param-key]:is(
    :hover,
    :focus-visible,
    .camera-view-trigger--open
  ) {
  color: #fff;
  background: var(--camera-accent);
  border-color: var(--camera-accent);
}

.camera-view-trigger:is(:hover, :focus-visible, .camera-view-trigger--open)
  strong {
  color: var(--camera-accent);
  background: #fff;
}

.camera-view-trigger :deep(svg) {
  width: 14px;
  height: 14px;
}

.camera-view-trigger :deep(svg:first-child) {
  width: 17px;
  height: 17px;
}

.camera-view-trigger--open :deep(svg:last-child) {
  transform: rotate(180deg);
}
</style>
