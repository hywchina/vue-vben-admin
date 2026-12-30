<script setup lang="ts">
import type { CameraView } from '#/modules/platform/camera-views';

import { computed, ref, watch } from 'vue';

import { normalizeCameraAngle } from '#/modules/platform/camera-angles';

const props = defineProps<{ previewUrl?: string }>();
const pose = defineModel<CameraView>({ required: true });
const failed = ref(false);
watch(
  () => props.previewUrl,
  () => {
    failed.value = false;
  },
);
const rad = Math.PI / 180;
const camera = computed(() => {
  const { horizontal, vertical, zoom } = pose.value;
  const h = horizontal * rad;
  const v = vertical * rad;
  // Project a spherical camera orbit onto a plane tilted towards the viewer.
  const x = Math.sin(h);
  const z = Math.cos(h);
  const radius = 1 - zoom * 0.039;
  return {
    ringX: 280 + x * 174,
    ringY: 148 + z * 71,
    arcX: 104 - 59 * Math.cos(v),
    arcY: 148 - 104 * Math.sin(v),
    zoomY: 232 - zoom * 16.8,
    x: 280 + x * 174 * radius * Math.cos(v),
    y: 148 + (z * 71 * Math.cos(v) - 113 * Math.sin(v)) * radius,
  };
});
type Axis = 'horizontal' | 'orbit' | 'vertical' | 'zoom';
const drag = ref<{
  axis: Axis;
  pointer: number;
  start: CameraView;
  x: number;
  y: number;
}>();
const canvas = ref<SVGSVGElement>();
function point(e: PointerEvent) {
  const transform = canvas.value?.getScreenCTM();
  if (transform)
    return new DOMPoint(e.clientX, e.clientY).matrixTransform(
      transform.inverse(),
    );
}
function begin(e: PointerEvent) {
  if (e.button !== 0 || drag.value) return;
  const p = point(e);
  if (!p) return;
  const axis = (e.target as Element).closest<SVGElement>('[data-axis]')?.dataset
    .axis as Axis | undefined;
  canvas.value?.setPointerCapture(e.pointerId);
  drag.value = {
    axis: axis ?? 'orbit',
    pointer: e.pointerId,
    start: { ...pose.value },
    x: p.x,
    y: p.y,
  };
  if (axis) move(e);
}
function clampZoom(n: number) {
  return Number(Math.min(10, Math.max(0, n)).toFixed(1));
}
function move(e: PointerEvent) {
  const d = drag.value;
  if (!d || e.pointerId !== d.pointer) return;
  const p = point(e);
  if (!p) return;
  const next = { ...d.start };
  switch (d.axis) {
    case 'horizontal': {
      next.horizontal = normalizeCameraAngle(
        Math.round(Math.atan2((p.x - 280) / 174, (p.y - 148) / 71) / rad),
      );
      break;
    }
    case 'vertical': {
      next.vertical = Math.round(
        Math.asin(Math.max(-1, Math.min(1, (148 - p.y) / 104))) / rad,
      );
      break;
    }
    case 'zoom': {
      next.zoom = clampZoom((232 - p.y) / 16.8);
      break;
    }
    default: {
      next.horizontal = normalizeCameraAngle(
        Math.round(next.horizontal + (p.x - d.x) * 0.75),
      );
      next.vertical = Math.max(
        -90,
        Math.min(90, Math.round(next.vertical + (d.y - p.y) * 0.72)),
      );
    }
  }
  pose.value = next;
}
function end(e: PointerEvent) {
  if (drag.value?.pointer === e.pointerId) drag.value = undefined;
}
function wheel(e: WheelEvent) {
  if (!drag.value && e.deltaY)
    pose.value = {
      ...pose.value,
      zoom: clampZoom(pose.value.zoom - Math.sign(e.deltaY) * 0.2),
    };
}
</script>
<template>
  <svg
    ref="canvas"
    viewBox="0 0 560 292"
    role="img"
    aria-label="镜头位置示意图，可拖动调整机位"
    class="orbit"
    :class="{ dragging: drag }"
    @pointerdown.prevent="begin"
    @pointermove="move"
    @pointerup="end"
    @pointercancel="end"
    @lostpointercapture="end"
    @wheel.prevent="wheel"
  >
    <rect width="560" height="292" fill="#131624" />
    <g stroke="#272c40" fill="none">
      <path
        v-for="n in 13"
        :key="n"
        :d="`M${280 + (n - 7) * 32} 70 L${280 + (n - 7) * 65} 248`"
      />
      <path v-for="n in 9" :key="`g${n}`" :d="`M30 ${67 + n * n * 2.25}h500`" />
    </g>
    <g text-anchor="middle" font-size="13" fill="#acb5ca">
      <text x="280" y="62">后</text>
      <text x="280" y="242">前</text>
      <text x="132" y="153">左</text>
      <text x="428" y="153">右</text>
      <text x="83" y="31">顶</text>
      <text x="83" y="274">底</text>
      <text x="514" y="48">近</text>
      <text x="514" y="256">远</text>
    </g>
    <g stroke="#67708b" fill="none" stroke-dasharray="3 4">
      <path d="M106 148H454 M280 77V219" />
      <path :d="`M${camera.ringX} ${camera.ringY} L${camera.x} ${camera.y}`" />
    </g>
    <g stroke="#474f68" fill="#23283b">
      <rect x="221" y="99" width="118" height="98" rx="6" />
    </g>
    <image
      v-if="previewUrl && !failed"
      :href="previewUrl"
      x="224"
      y="102"
      width="112"
      height="92"
      preserveAspectRatio="xMidYMid meet"
      @error="failed = true"
    />
    <text
      v-else
      x="280"
      y="153"
      text-anchor="middle"
      font-size="15"
      fill="#ced3e3"
    >
      原图位置
    </text>
    <g pointer-events="none">
      <path
        :d="`M280 148 L${camera.x} ${camera.y}`"
        stroke="#f7c04a"
        stroke-dasharray="4 4"
        stroke-width="2"
      />
      <g
        :transform="`translate(${camera.x} ${camera.y}) rotate(${Math.atan2(148 - camera.y, 280 - camera.x) / rad})`"
      >
        <path d="M5 0 L35 -12 L35 12 Z" fill="#ffd574" opacity=".25" />
        <path
          d="M-10 -7H4V7H-10Z M4 -2L11 -6V6L4 2Z"
          fill="#ffcf65"
          stroke="#272032"
          stroke-width="1.5"
        />
      </g>
    </g>
    <g data-axis="horizontal" color="#fc5287">
      <ellipse cx="280" cy="148" rx="174" ry="71" class="track" />
      <ellipse cx="280" cy="148" rx="174" ry="71" class="hit" />
      <circle
        v-for="n in 8"
        :key="n"
        :cx="280 + 174 * Math.sin((n * Math.PI) / 4)"
        :cy="148 + 71 * Math.cos((n * Math.PI) / 4)"
        r="3.5"
      />
      <circle :cx="camera.ringX" :cy="camera.ringY" r="9" class="knob" />
    </g>
    <g data-axis="vertical" color="#29dcbb">
      <path d="M104 44A59 104 0 0 0 104 252" class="track" />
      <path d="M104 44A59 104 0 0 0 104 252" class="hit" />
      <circle :cx="camera.arcX" :cy="camera.arcY" r="9" class="knob" />
    </g>
    <g data-axis="zoom" color="#ffc453">
      <path d="M514 64V232" class="track" />
      <path d="M514 64V232" class="hit" />
      <circle cx="514" :cy="camera.zoomY" r="9" class="knob" />
    </g>
    <text
      x="280"
      y="275"
      text-anchor="middle"
      fill="#edf0ff"
      font-size="16"
      font-variant-numeric="tabular-nums"
    >
      {{ pose.horizontal }}° / {{ pose.vertical }}° / {{ pose.zoom.toFixed(1) }}
    </text>
  </svg>
</template>
<style scoped>
.orbit {
  display: block;
  width: 100%;
  touch-action: none;
  cursor: grab;
  user-select: none;
  border-radius: 12px;
}

.dragging {
  cursor: grabbing;
}

.track,
.hit {
  fill: none;
  stroke: currentcolor;
  stroke-width: 3;
  stroke-linecap: round;
}

.hit {
  stroke: transparent;
  stroke-width: 34;
}

circle {
  fill: currentcolor;
}

.knob {
  filter: drop-shadow(0 0 5px currentcolor);
  stroke: white;
  stroke-width: 2.5px;
}
</style>
