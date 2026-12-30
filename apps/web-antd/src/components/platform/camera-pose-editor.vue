<script lang="ts" setup>
import type { CameraView } from '#/modules/platform/camera-views';

import { computed, ref } from 'vue';

import { Button, InputNumber, Modal, Select } from 'ant-design-vue';

import {
  distanceCameraPresets,
  horizontalCameraPresets,
  verticalCameraPresets,
} from '#/modules/platform/camera-angles';
import { cameraViewLabel } from '#/modules/platform/camera-views';

import CameraOrbit from './camera-orbit.vue';

const props = defineProps<{ preset?: CameraView; previewUrl?: string }>();
const emit = defineEmits<{ cancel: []; save: [] }>();
const pose = defineModel<CameraView>({ required: true });
const initial = ref({ ...pose.value });
const axes = [
  {
    key: 'horizontal',
    name: '水平',
    color: '#ed4678',
    min: 0,
    max: 359,
    options: horizontalCameraPresets,
  },
  {
    key: 'vertical',
    name: '俯仰',
    color: '#00ae91',
    min: -90,
    max: 90,
    options: [
      { label: '底视图', value: -90 },
      ...verticalCameraPresets,
      { label: '顶视图', value: 90 },
    ],
  },
  {
    key: 'zoom',
    name: '景别',
    color: '#efab29',
    min: 0,
    max: 10,
    options: distanceCameraPresets.map(({ label, value }) => ({
      label,
      value: value === 4 ? 5 : value,
    })),
  },
] as const;
type Axis = (typeof axes)[number];
const title = computed(() => `调整视角 · ${cameraViewLabel(pose.value)}`);
function change(axis: Axis, value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  const next = Math.min(axis.max, Math.max(axis.min, value));
  pose.value = {
    ...pose.value,
    [axis.key]:
      axis.key === 'zoom' ? Number(next.toFixed(1)) : Math.round(next),
  };
}
function reset() {
  const { horizontal, vertical, zoom } = props.preset ?? initial.value;
  pose.value = { ...pose.value, horizontal, vertical, zoom };
}
function options(axis: Axis) {
  const choices = axis.options.map(({ label, value }) => ({ label, value }));
  const current = pose.value[axis.key];
  if (!choices.some((o) => o.value === current))
    choices.push({ label: '自定义', value: current });
  return choices;
}
</script>
<template>
  <Modal
    :open="true"
    :width="620"
    :title="title"
    :footer="null"
    centered
    :mask-closable="false"
    @cancel="emit('cancel')"
  >
    <div class="pose-panel" data-testid="camera-pose">
      <CameraOrbit v-model="pose" :preview-url="previewUrl" />
      <p class="note">
        拖动画面改变方向和俯仰，滚轮调整远近。示意图仅表示机位，出图角度可能有偏差。
      </p>
      <div class="axes">
        <div v-for="axis in axes" :key="axis.key" class="axis">
          <span class="axis-name">
            <i :style="{ background: axis.color }"></i>
            {{ axis.name }}
          </span>
          <Select
            :value="pose[axis.key]"
            :aria-label="`${axis.name}预设`"
            :options="options(axis)"
            @change="change(axis, $event)"
          />
          <InputNumber
            :value="pose[axis.key]"
            :aria-label="`${axis.name}数值`"
            :min="axis.min"
            :max="axis.max"
            :step="axis.key === 'zoom' ? 0.1 : 1"
            :precision="axis.key === 'zoom' ? 1 : 0"
            :addon-after="axis.key === 'zoom' ? '/ 10' : '°'"
            @change="change(axis, $event)"
          />
        </div>
      </div>
      <div class="actions">
        <Button type="link" @click="reset">恢复预设</Button>
        <Button @click="emit('cancel')">取消</Button>
        <Button type="primary" @click="emit('save')">保存调整</Button>
      </div>
    </div>
  </Modal>
</template>
<style scoped>
.pose-panel {
  max-height: calc(100dvh - 124px);
  padding: 4px;
  overflow: auto;
  overscroll-behavior: contain;
}

.note {
  margin: 10px 0 14px;
  font-size: 12px;
  color: var(--rail-theme-secondary, #747c86);
}

.axes {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.axis {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 7px;
}

.axis-name,
.actions {
  display: flex;
  gap: 8px;
  align-items: center;
}

.axis-name i {
  width: 9px;
  height: 9px;
  border-radius: 50%;
}

.axis :deep(.ant-input-number),
.axis :deep(.ant-input-number-group-wrapper) {
  width: 100%;
  min-width: 0;
}

.actions {
  padding-top: 14px;
  margin-top: 18px;
  border-top: 1px solid var(--rail-theme-border, #e9e9ed);
}

.actions button:first-child {
  padding: 0;
  margin-right: auto;
}

@media (max-width: 560px) {
  .axes {
    grid-template-columns: 1fr;
    gap: 10px;
  }

  .axis {
    grid-template-columns: 46px minmax(0, 1fr) minmax(0, 1fr);
  }

  .axis-name {
    gap: 4px;
  }

  .actions button {
    padding-inline: 9px;
  }
}
</style>
