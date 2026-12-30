<script lang="ts" setup>
import type { CaptureSession } from '../workspace/capture-session';

import type { DesignGenerationCategory } from '#/modules/platform/design-generation';
import type { DesignModeKey } from '#/modules/platform/design-modes';
import type { TemplateSize } from '#/modules/platform/image-dimensions';
import type {
  LocalEditDraft,
  LocalEditMode,
} from '#/modules/platform/local-image-edit';
import type {
  CapabilityField,
  DesignConversation,
  DesignPromptTemplateMode,
  PlatformAsset,
  PlatformCapability,
  PlatformJob,
  PlatformJobInput,
  PlatformJobOutput,
} from '#/modules/platform/types';

import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';

import { IconifyIcon } from '@vben/icons';

import { useMediaQuery } from '@vueuse/core';
import {
  Button,
  Drawer,
  Input,
  InputNumber,
  message,
  Modal,
  Popover,
  Select,
  Spin,
  Switch,
  Textarea,
} from 'ant-design-vue';

import {
  archiveDesignConversationApi,
  archiveDesignRoundApi,
  createDesignConversationApi,
  getAssetApi,
  getAssetDownloadApi,
  getAssetPreviewApi,
  getCapabilityApi,
  getDesignConversationApi,
  getDesignConversationDraftApi,
  getDesignConversationInputAssetApi,
  getDesignConversationsApi,
  getJobsApi,
  referenceDesignConversationInputApi,
  renameDesignConversationApi,
  saveDesignConversationDraftApi,
  saveDesignConversationDraftOnUnloadApi,
} from '#/api';
import {
  assetImageDragType,
  readDraggedAssetId,
} from '#/components/assistant/asset-image-drag';
import AssetSaveModal from '#/components/platform/asset-save-modal.vue';
import CameraViewPicker from '#/components/platform/camera-view-picker.vue';
import ComfyMaskEditor from '#/components/platform/comfy-mask-editor.vue';
import WorkflowLoraPicker from '#/components/platform/workflow-lora-picker.vue';
import WorkflowRunCard from '#/components/platform/workflow-run-card.vue';
import {
  assetImageAction,
  assetImageActionMode,
  assetImageActionUnavailable,
  assetImageOutput,
} from '#/modules/platform/asset-image-actions';
import { assetTypeIcons } from '#/modules/platform/asset-types';
import {
  cameraCountField,
  cameraFormFields,
  cameraSelectionSummary,
  cameraViewsKey,
  cameraViewValues,
  restoreCameraViews,
  setCameraViewParameters,
} from '#/modules/platform/camera-views';
import { DesignDraftSaver } from '#/modules/platform/design-draft-save';
import {
  baseEditReplacements,
  defaultGenerationApplicationKey,
  designGenerationCategories,
  designGenerationCategory,
  generationApplications,
  isDesignGenerationApplication,
  isReferenceImageWorkflow,
  referenceImageEditKey,
  referenceImageWorkflows,
  retiredBaseEditKey,
  retiredLoraTextKey,
} from '#/modules/platform/design-generation';
import {
  applicationsForDesignMode,
  designModeForApplication,
  designModes,
  getDesignMode,
  resolveDesignPrompt,
} from '#/modules/platform/design-modes';
import {
  imageDimensionFields,
  resolveTemplateSize,
  syncPromptRatio,
  validDimension,
} from '#/modules/platform/image-dimensions';
import {
  imageGenerationCountKey,
  imageGenerationCountOptions,
  savedImageGenerationCount,
} from '#/modules/platform/image-generation-count';
import {
  isLocalEditWorkflow,
  localEditDraft,
  localEditImageFields,
  localEditTools,
  localEditWorkflow,
  localImageEditKey,
} from '#/modules/platform/local-image-edit';
import { captureRefreshRateValue } from '#/modules/platform/parameter-presentation';
import { platformSemanticIcons } from '#/modules/platform/semantic-icons';
import { platformUiIcons } from '#/modules/platform/ui-icons';
import { usePlatformStore } from '#/store';
import { selectDesignConversationJobs } from '#/store/platform/helpers';

import AssetPickerModal from '../workspace/asset-picker-modal.vue';
import CameraAngleControl from '../workspace/camera-angle-control.vue';
import CapabilityMediaField from '../workspace/capability-media-field.vue';
import { applyCaptureMask } from '../workspace/capture-frame';
import { submitCaptureFrame } from '../workspace/capture-session';
import { createRegionInputAnnotations } from '../workspace/region-annotation';
import RegionPromptFields from '../workspace/region-prompt-fields.vue';
import { acceptComposerImageDrop } from './design-composer-drop';
import {
  assignMediaAssetIds,
  compactImageSelection,
  mediaInputProgress,
  moveMediaAsset,
  orderedImageMediaFields,
  referenceImagePlaceholders,
  referenceImageSlots,
} from './design-composer-media';
import DesignImageSize from './design-image-size.vue';
import { appendTextInput, markdownTextContent } from './design-input-utils';
import DesignPromptTemplatePopover from './design-prompt-template-popover.vue';
import DesignQuickField from './design-quick-field.vue';
import LocalImageEditor from './local-image-editor.vue';

const DEFAULT_APP_KEY = 'text-to-image';
const mediaTypes = new Set(['asset', 'capture', 'mask', 'region']);
type BusinessResultAction =
  | 'image-edit'
  | 'mark'
  | 'multi-angle'
  | 'multi-image'
  | 'three-d'
  | 'understand'
  | 'upscale';
const route = useRoute();
const router = useRouter();
const platformStore = usePlatformStore();

const loading = ref(false);
const sidebarCollapsed = ref(false);
const narrowScreen = useMediaQuery('(max-width: 640px)');
watch(
  narrowScreen,
  (narrow) => {
    sidebarCollapsed.value = narrow;
  },
  { immediate: true },
);
const conversations = ref<DesignConversation[]>([]);
const conversationSearch = ref('');
const activeConversationId = ref('');
const selectedAppKey = ref(DEFAULT_APP_KEY);
const functionMenuOpen = ref(false);
const generationMenuOpen = ref(false);
const selectedModeKey = ref<DesignModeKey>('cabin');
const selectedBusinessToolKey = ref('');
const threadScrollRef = ref<HTMLElement>();
const capability = ref<null | PlatformCapability>(null);
const capabilityLoading = ref(false);
const capabilityCache = reactive<Record<string, PlatformCapability>>({});
const selectedAssets = reactive<Record<number, string>>({});
const parameterValues = reactive<Record<string, unknown>>({});
// Only untouched defaults may follow automatic workflow selection.
let automaticPromptValue: string | undefined;
const parameterDrawerOpen = ref(false);
const mediaPickerOpen = ref(false);
const markdownPickerOpen = ref(false);
const composerAssetPickerOpen = ref(false);
const composerSourcePickerOpen = ref(false);
const composerFileInputRef = ref<HTMLInputElement>();
const composerUploading = ref(false);
const composerImportingImage = ref(false);
const composerImageDragDepth = ref(0);
let composerDisposed = false;
let composerContextRevision = 0;
let capabilitySubmissionRequest = 0;
const composerPreviewUrls = reactive<Record<string, string>>({});
const submitting = ref(false);
const renameOpen = ref(false);
const renameTitle = ref('');
const appSearch = ref('');
const outputMaskEditorOpen = ref(false);
const outputMaskSource = ref('');
const outputMaskTitle = ref('');
const maskEditDerivedFromAssetId = ref('');
const maskEditSourceAssetId = ref('');
const actionOutput = ref<PlatformJobOutput>();
const actionDesignMode = ref<Exclude<DesignModeKey, 'report'>>('cabin');
const continueOpen = ref(false);
const continueAppKey = ref('');
const continueAssetIndex = ref<number>();
const continueSubmitting = ref(false);
const baseEditHistory = ref<{
  baseAssetId?: string;
  conversationId: string;
  job: PlatformJob;
  prompt: unknown;
}>();
const baseEditContinuing = ref<string>();
const saveOutputTarget = ref<PlatformJobOutput>();
const saveOutputJob = ref<PlatformJob>();
const cmfMultiImageOpen = ref(false);
const cmfMultiImageMode = ref<'choose' | 'dialog'>('choose');
const cmfMultiImageOutput = ref<PlatformJobOutput>();
const cmfMultiImageDesignMode = ref<Exclude<DesignModeKey, 'report'>>('cmf');
const cmfMultiImagePrompt = ref('');
const cmfMultiImageCount = ref(1);
const cmfMultiImageFiles = ref<File[]>([]);
const cmfMultiImageSubmitting = ref(false);
const cmfUpscaleOpen = ref(false);
const cmfUpscaleOutput = ref<PlatformJobOutput>();
const cmfUpscaleDesignMode = ref<Exclude<DesignModeKey, 'report'>>('cmf');
const cmfUpscaleFactor = ref(4);
const cmfUpscaleCount = ref(1);
const cmfUpscaleSubmitting = ref(false);
const multiAngleOpen = ref(false);
const multiAngleLoading = ref(false);
let multiAngleRequest = 0;
const multiAngleMode = ref<'choose' | 'dialog'>('choose');
const multiAngleOutput = ref<PlatformJobOutput>();
const multiAngleDesignMode = ref<'cabin' | 'component'>('component');
const multiAngleFile = ref<File>();
const multiAngleSubmitting = ref(false);
const multiAngleCount = ref(5);
const multiAngleViews = ref<unknown>([]);
const multiAngleDefaults = ref<unknown>([]);
const multiAnglePreview = ref('');
watch(
  [multiAngleOpen, multiAngleMode, multiAngleFile, multiAngleOutput],
  ([open, mode, file, output], _, cleanup) => {
    multiAnglePreview.value = '';
    if (!open || mode !== 'dialog' || !output) return;
    if (file) {
      const url = URL.createObjectURL(file);
      multiAnglePreview.value = url;
      cleanup(() => URL.revokeObjectURL(url));
      return;
    }
    let current = true;
    cleanup(() => {
      current = false;
    });
    void getAssetPreviewApi(output.assetId)
      .then((p) => {
        if (current && p.mode === 'url') multiAnglePreview.value = p.url;
      })
      .catch(() => {
        /* The controls still work without the optional image. */
      });
  },
);
const threeDOpen = ref(false);
const threeDMode = ref<'choose' | 'dialog'>('choose');
const threeDOutput = ref<PlatformJobOutput>();
const threeDFiles = ref<File[]>([]);
const threeDSubmitting = ref(false);
const mediaEditorRequest = ref(0);
const mediaEditorFieldKey = ref('');
const directMediaEditor = ref(false);
const activeAutoEditorKey = ref('');
const pendingInputEditors: string[] = [];
const inputSourceFieldKey = ref('');
const liveInputFieldKey = ref('');
const liveRefreshRate = ref(500);
const draftReadyKey = ref('');
let draftTimer: ReturnType<typeof setTimeout> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let loadGeneration = 0;
let applicationSelectionRequest = 0;
let resultFlowRequest = 0;
// Context-local display cache, never merged into the saved asset-center list.
const conversationInputAssets = reactive<Record<string, PlatformAsset>>({});
const availableInputAssets = computed(() => {
  const prefix = `${platformStore.currentProjectId}:${activeConversationId.value}:`;
  const assets = new Map(
    platformStore.currentAssets.map((asset) => [asset.id, asset]),
  );
  for (const [key, asset] of Object.entries(conversationInputAssets)) {
    if (key.startsWith(prefix) && !assets.has(asset.id))
      assets.set(asset.id, asset);
  }
  return [...assets.values()];
});
function inputCacheKey(
  projectId: string,
  conversationId: string,
  assetId: string,
) {
  return `${projectId}:${conversationId}:${assetId}`;
}
async function resolveConversationInput(assetId: string) {
  const projectId = platformStore.currentProjectId;
  const conversationId = activeConversationId.value;
  if (!projectId || !conversationId) throw new Error('请先选择设计会话');
  const asset = await getDesignConversationInputAssetApi(
    conversationId,
    projectId,
    assetId,
  );
  if (
    composerDisposed ||
    projectId !== platformStore.currentProjectId ||
    conversationId !== activeConversationId.value
  )
    throw new Error('会话已切换，请重新选择图片');
  conversationInputAssets[inputCacheKey(projectId, conversationId, assetId)] =
    asset;
  return asset;
}
let hydratingDraft = false;
const draftSaveRevision = ref(0);
const draftSaver = new DesignDraftSaver(saveDesignConversationDraftApi, () => {
  draftSaveRevision.value++;
});
const draftSaveStatus = computed(() => {
  void draftSaveRevision.value;
  return draftSaver.status;
});
let pageReady = false;

const activeConversation = computed(() =>
  conversations.value.find((item) => item.id === activeConversationId.value),
);
const regularConversations = computed(() =>
  conversations.value.filter((item) => !item.legacy),
);
const visibleConversations = computed(() => {
  const query = conversationSearch.value.trim().toLowerCase();
  return regularConversations.value.filter(
    (item) =>
      !query ||
      `${item.title} ${item.publicId ?? ''}`.toLowerCase().includes(query),
  );
});
const projectOptions = computed(() =>
  platformStore.projects.map((project) => ({
    label: project.name,
    value: project.id,
  })),
);
const activeDesignMode = computed(() => getDesignMode(selectedModeKey.value));
const promptTemplateMode = computed<DesignPromptTemplateMode>(() =>
  selectedModeKey.value === 'report' ? 'cabin' : selectedModeKey.value,
);
const modeAvailability = computed(
  () =>
    Object.fromEntries(
      designModes.map((mode) => [
        mode.key,
        Boolean(
          mode.standalonePath ||
          applicationsForDesignMode(platformStore.applications, mode).some(
            (item) => isDesignGenerationApplication(item.key),
          ),
        ),
      ]),
    ) as Record<DesignModeKey, boolean>,
);
const designApplications = computed(() =>
  applicationsForDesignMode(
    platformStore.applications,
    activeDesignMode.value,
  ).filter((item) => isDesignGenerationApplication(item.key)),
);
const categoryApplications = computed(() =>
  generationApplications(designApplications.value, generationCategory.value),
);
const availableApplications = computed(() => {
  const query = appSearch.value.trim().toLowerCase();
  return categoryApplications.value.filter(
    (item) =>
      !query ||
      `${item.name}${item.shortName}${item.description}`
        .toLowerCase()
        .includes(query),
  );
});
const defaultApplicationKey = computed(
  () =>
    designApplications.value.find(
      (item) => item.key === activeDesignMode.value.defaultApplicationKey,
    )?.key ?? designApplications.value[0]?.key,
);
const effectiveApplicationKey = computed(
  () => selectedAppKey.value || defaultApplicationKey.value || DEFAULT_APP_KEY,
);
const referenceEdit = computed(
  () => effectiveApplicationKey.value === referenceImageEditKey,
);
const localEdit = computed(
  () => effectiveApplicationKey.value === localImageEditKey,
);
const localDraft = ref<LocalEditDraft>({ mode: 'mask' });
const localMaskAssetId = ref<string>();
const localEditor = ref<{
  assetId: string;
  assetName?: string;
  baseUrl: string;
  context: string;
  maskUrl?: string;
  mode: LocalEditMode;
}>();
let localEditorRequest = 0;
let localCapabilities: Record<string, PlatformCapability> = {};
const localCapabilityKeys = ref<string[]>([]);
const localWorkflowKey = computed(() =>
  localEditWorkflow(localDraft.value.mode, Boolean(selectedAssets[1])),
);
const localEnabledTools = computed(() =>
  localEditTools
    .filter(({ mode }) =>
      mode === 'mask'
        ? localCapabilityKeys.value.includes('inpaint-single') ||
          localCapabilityKeys.value.includes('inpaint-reference')
        : localCapabilityKeys.value.includes(localEditWorkflow(mode, false)),
    )
    .map(({ mode }) => mode),
);
const localReferenceAvailable = computed(() =>
  localDraft.value.mode === 'mask'
    ? localCapabilityKeys.value.includes('inpaint-reference')
    : Boolean(
        localCapabilities['region-marker-edit']?.fields.some(
          (field) => field.assetIndex === 1,
        ),
      ),
);
const localMarked = computed(() =>
  localDraft.value.mode === 'mask'
    ? Boolean(localMaskAssetId.value)
    : Boolean(localDraft.value[localDraft.value.mode]),
);
const referenceImageCount = computed(
  () => Object.values(selectedAssets).filter(Boolean).length,
);
const referenceWorkflowKey = computed(
  () => referenceImageWorkflows[Math.max(0, referenceImageCount.value - 1)],
);
let referenceCapabilities: Record<string, PlatformCapability> = {};
let referenceParameterWorkflowKey: string | undefined;
const referencePromptField: CapabilityField = {
  acceptedKinds: [],
  advanced: false,
  integer: false,
  key: 'prompt',
  label: '编辑指令',
  maxLength: 6000,
  options: [],
  required: true,
  type: 'textarea',
  uiControl: 'default',
};
const generationCategory = computed(() =>
  designGenerationCategory(effectiveApplicationKey.value),
);
const activeGenerationCategory = computed(
  () =>
    designGenerationCategories.find(
      (item) => item.key === generationCategory.value,
    ) ?? designGenerationCategories[0],
);
const application = computed(() =>
  platformStore.applications.find(
    (item) => item.key === effectiveApplicationKey.value,
  ),
);
function availableApplicationKeysForMode(mode: DesignModeKey) {
  const keys = applicationsForDesignMode(
    platformStore.applications,
    getDesignMode(mode),
  )
    .filter((app) => isDesignGenerationApplication(app.key))
    .map((app) => app.key);
  if (
    keys.includes(referenceImageEditKey) ||
    keys.includes(localImageEditKey)
  ) {
    // Existing result actions and exact replay keep their real workflow keys.
    for (const app of platformStore.applications)
      if (
        app.visible &&
        app.capabilityCode &&
        ((keys.includes(referenceImageEditKey) &&
          isReferenceImageWorkflow(app.key)) ||
          (keys.includes(localImageEditKey) && isLocalEditWorkflow(app.key))) &&
        !keys.includes(app.key)
      )
        keys.push(app.key);
  }
  return keys;
}
const baseEditOptions = computed(() => {
  const preferredMode =
    baseEditHistory.value?.job.designMode ?? selectedModeKey.value;
  return baseEditReplacements.map((option) => ({
    ...option,
    mode: designModes
      .filter((mode) => mode.key !== 'report')
      .filter((mode) =>
        availableApplicationKeysForMode(mode.key).includes(option.key),
      )
      .toSorted(
        (a, b) =>
          Number(b.key === preferredMode) - Number(a.key === preferredMode),
      )[0],
  }));
});
const activeModePrimaryTools = computed(
  () => activeDesignMode.value.primaryTools ?? [],
);
const selectedBusinessTool = computed(() =>
  activeModePrimaryTools.value.find(
    (tool) => tool.key === selectedBusinessToolKey.value,
  ),
);
const composerPlaceholder = computed(() => {
  if (referenceEdit.value)
    return referenceImagePlaceholders[
      Math.max(0, referenceImageCount.value - 1)
    ];
  if (localEdit.value) return '描述怎样修改已标记区域，以及需要保留的内容…';
  return (
    selectedBusinessTool.value?.placeholder ??
    activeDesignMode.value.placeholder
  );
});
const archivedRoundIds = reactive(new Set<string>());
const conversationJobs = computed(() =>
  selectDesignConversationJobs(
    platformStore.currentJobs,
    activeConversationId.value,
    platformStore.currentProjectId,
  ).filter(({ id }) => !archivedRoundIds.has(id)),
);
const activeJob = computed(() =>
  conversationJobs.value.find((job) =>
    ['cancelling', 'queued', 'running'].includes(job.status),
  ),
);
const mediaFields = computed(() => {
  if (referenceEdit.value) return referenceImageSlots;
  if (localEdit.value)
    return localEditImageFields.filter(
      (field) => field.assetIndex === 0 || localReferenceAvailable.value,
    );
  return (
    capability.value?.fields
      .filter((field) => mediaTypes.has(field.type))
      .toSorted((a, b) => (a.assetIndex ?? 0) - (b.assetIndex ?? 0)) ?? []
  );
});
const composerImageFields = computed(() =>
  orderedImageMediaFields(additionalMediaFields.value),
);
const composerSlots = computed(() =>
  composerImageFields.value
    .filter(
      (field) =>
        field.key !== liveInputFieldKey.value &&
        (!referenceEdit.value ||
          (field.assetIndex ?? 0) <= referenceImageCount.value),
    )
    .map((field) => ({
      field,
      asset: composerInputs.value.find((item) => item.field.key === field.key)
        ?.asset,
    })),
);
const composerCaptureFields = computed(() =>
  mediaFields.value.filter(
    (field) =>
      field.type === 'capture' || field.key === liveInputFieldKey.value,
  ),
);
const additionalMediaFields = computed(() =>
  mediaFields.value.filter((field) => field.type !== 'capture'),
);
const captureContextKey = computed(
  () =>
    `${platformStore.currentProjectId}:${activeConversationId.value}:${effectiveApplicationKey.value}:${selectedModeKey.value}`,
);
const liveCaptureJobs = new Map<CaptureSession, string>();
const multiCamera = computed(
  () => effectiveApplicationKey.value === 'camera-control-multi',
);
const formFields = computed(() =>
  cameraFormFields(
    effectiveApplicationKey.value,
    capability.value?.fields ?? [],
  ),
);
const scalarFields = computed(() =>
  formFields.value.filter(
    (field) =>
      !mediaTypes.has(field.type) &&
      field.uiControl === 'default' &&
      !(localEdit.value && field.key === 'regionPrompts'),
  ),
);
const cameraFields = computed(
  () =>
    capability.value?.fields.filter(
      (field) =>
        effectiveApplicationKey.value !== 'camera-control-multi' &&
        field.uiControl.startsWith('camera-'),
    ) ?? [],
);
const promptField = computed(() => {
  // A fallback textarea here would promote the negative prompt to the composer.
  if (multiCamera.value) return undefined;
  return (
    scalarFields.value.find(
      (field) =>
        field.key === 'prompt' && ['text', 'textarea'].includes(field.type),
    ) ??
    scalarFields.value.find((field) => field.type === 'textarea') ??
    scalarFields.value.find(
      (field) => field.type === 'text' && field.required,
    ) ??
    (referenceEdit.value || localEdit.value ? referencePromptField : undefined)
  );
});
const compactFields = computed(() => {
  const fields = formFields.value;
  const keys = capability.value?.presentation?.quickFieldKeys;
  const quick = keys
    ? [
        ...fields.filter((field) => field.loraCapabilityCode),
        ...keys.flatMap(
          (key) => fields.find((field) => field.key === key) ?? [],
        ),
      ]
    : scalarFields.value.filter(
        (field) =>
          field.key !== promptField.value?.key &&
          !field.advanced &&
          ['boolean', 'number', 'select', 'text'].includes(field.type),
      );
  if (!multiCamera.value) return quick;
  return [
    ...fields.filter((field) => field.key === cameraViewsKey),
    ...quick.filter(
      (field) => field.key !== cameraViewsKey && field.type !== 'textarea',
    ),
  ];
});
const draftMode = computed(() =>
  selectedModeKey.value === 'report' ? 'cabin' : selectedModeKey.value,
);
const markdownAssets = computed(() =>
  platformStore.currentAssets.filter(
    (asset) =>
      asset.type === 'text' &&
      (asset.mimeType?.toLowerCase() === 'text/markdown' ||
        /(?:^|[./])md$/i.test(asset.format) ||
        /\.md$/i.test(asset.name)),
  ),
);
const selectedAssetIds = computed(() =>
  mediaFields.value.flatMap((field) => {
    if (field.assetIndex === undefined) return [];
    const id = selectedAssets[field.assetIndex];
    return id ? [id] : [];
  }),
);
const composerInputs = computed(() =>
  composerImageFields.value.flatMap((field) => {
    if (field.assetIndex === undefined) return [];
    const assetId = selectedAssets[field.assetIndex];
    const asset = availableInputAssets.value.find(
      (item) => item.id === assetId,
    );
    return asset ? [{ asset, field }] : [];
  }),
);
const composerMediaProgress = computed(() =>
  mediaInputProgress(mediaFields.value, selectedAssets),
);
const composerCanAddMedia = computed(() => {
  const progress = mediaInputProgress(
    composerImageFields.value,
    selectedAssets,
  );
  return progress.filled < progress.capacity;
});
const cameraPreviewUrl = computed(() => {
  const source = composerInputs.value.find(
    ({ asset }) => asset.type === 'image',
  );
  return source ? (composerPreviewUrls[source.asset.id] ?? '') : '';
});
const continueDestinations = computed(() => {
  const kind = actionOutput.value?.kind;
  if (!kind) return [];
  return designApplications.value
    .filter(
      (item) =>
        item.visible &&
        item.capabilityCode &&
        item.acceptedAssetTypes.includes(kind),
    )
    .map((item) => ({ label: item.name, value: item.key }));
});
const continueInputOptions = computed(() => {
  if ([localImageEditKey, referenceImageEditKey].includes(continueAppKey.value))
    return [{ label: '图片1（底图）', value: 0 }];
  const target = capabilityCache[continueAppKey.value];
  const kind = actionOutput.value?.kind;
  if (!target || !kind) return [];
  return target.fields.flatMap((field) =>
    field.assetIndex !== undefined &&
    mediaTypes.has(field.type) &&
    field.acceptedKinds.includes(kind)
      ? [
          {
            label: `${field.label}${field.required ? '（必填）' : ''}`,
            value: field.assetIndex,
          },
        ]
      : [],
  );
});
function formatConversationTime(value: string) {
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

function fieldTextValue(field: CapabilityField) {
  const value = parameterValues[field.key];
  return typeof value === 'string' || typeof value === 'number'
    ? value
    : undefined;
}

function fieldNumberValue(field: CapabilityField) {
  const value = parameterValues[field.key];
  return typeof value === 'number' ? value : undefined;
}

function fieldBooleanValue(field: CapabilityField) {
  return parameterValues[field.key] === true;
}

function fieldJsonValue(field: CapabilityField) {
  const value = parameterValues[field.key];
  if (typeof value === 'string') return value;
  return value === undefined ? '' : JSON.stringify(value, null, 2);
}

function setFieldValue(field: CapabilityField, value: unknown) {
  if (field.key === promptField.value?.key) automaticPromptValue = undefined;
  if (field.key === cameraViewsKey)
    setCameraViewParameters(parameterValues, value);
  else parameterValues[field.key] = value;
  scheduleDraftSave();
}

function setFieldNumberValue(
  field: CapabilityField,
  value: null | number | string,
) {
  const normalized = typeof value === 'string' ? Number(value) : value;
  parameterValues[field.key] = normalized ?? field.defaultValue;
  scheduleDraftSave();
}

function setQuickFieldValue(field: CapabilityField, value: unknown) {
  if (field.type === 'number') {
    setFieldNumberValue(field, value as null | number | string);
    return;
  }
  setFieldValue(field, value);
}

async function loadComposerPreview(assetId: string) {
  if (composerPreviewUrls[assetId]) return;
  const asset = availableInputAssets.value.find((item) => item.id === assetId);
  if (asset?.type !== 'image') return;
  try {
    const preview = await getAssetPreviewApi(assetId);
    if (preview.mode === 'url') composerPreviewUrls[assetId] = preview.url;
  } catch {
    // 预览失败不影响素材提交，仍显示资产名称和类型图标。
  }
}

function openMediaPicker() {
  directMediaEditor.value = false;
  if (mediaFields.value.length === 0 && !promptField.value) {
    message.info('当前应用不需要输入素材');
    return;
  }
  mediaPickerOpen.value = true;
}

function replaceSelectedAssets(nextSelections: Record<number, string>) {
  if (localEdit.value && selectedAssets[0] !== nextSelections[0])
    clearLocalMarks();
  for (const key of Object.keys(selectedAssets)) {
    Reflect.deleteProperty(selectedAssets, key);
  }
  Object.assign(selectedAssets, nextSelections);
}

function showComposerMediaProgress() {
  const progress = composerMediaProgress.value;
  if (progress.missingRequired > 0) {
    message.info(
      `已上传 ${progress.filled}/${progress.capacity} 张，还需上传 ${progress.missingRequired} 张`,
    );
    return;
  }
  message.success(
    progress.required === progress.capacity
      ? `已完成 ${progress.filled}/${progress.capacity} 张图片输入`
      : `必填图片已完成，当前 ${progress.filled}/${progress.capacity} 张`,
  );
}

const composerImageDropHint = computed(() => {
  if (composerImportingImage.value) return '正在添加图片，请稍候';
  const progress = composerMediaProgress.value;
  if (!progress.capacity) return '当前功能不接受图片输入，请先选择图生图功能';
  if (!composerCanAddMedia.value) {
    return `当前功能最多接收 ${progress.capacity} 张图片，请先移除已有图片`;
  }
  return `松开添加图片 · 已选 ${progress.filled}/${progress.capacity} 张${
    progress.missingRequired > 0 ? ` · 还需 ${progress.missingRequired} 张` : ''
  }`;
});

function isComposerImageDrag(event: DragEvent) {
  return event.dataTransfer?.types.includes(assetImageDragType);
}

function enterComposerImageDrag(event: DragEvent) {
  if (!isComposerImageDrag(event)) return;
  event.preventDefault();
  composerImageDragDepth.value += 1;
}

function overComposerImageDrag(event: DragEvent) {
  if (!isComposerImageDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}

function leaveComposerImageDrag(event: DragEvent) {
  if (!isComposerImageDrag(event)) return;
  composerImageDragDepth.value = Math.max(0, composerImageDragDepth.value - 1);
}

async function dropComposerImage(event: DragEvent) {
  if (!isComposerImageDrag(event) || !event.dataTransfer) return;
  event.preventDefault();
  event.stopPropagation();
  composerImageDragDepth.value = 0;
  const assetId = readDraggedAssetId(event.dataTransfer);
  if (!assetId) {
    message.warning('无法识别拖入的图片，请重新拖拽');
    return;
  }
  if (
    composerImportingImage.value ||
    composerUploading.value ||
    capabilityLoading.value ||
    submitting.value ||
    hydratingDraft ||
    !activeConversationId.value
  ) {
    message.info('输入区正在准备中，请稍后重新拖拽');
    return;
  }
  const projectId = platformStore.currentProjectId;
  const conversationId = activeConversationId.value;
  const generation = loadGeneration;
  const appKey = effectiveApplicationKey.value;
  const mode = draftMode.value;
  const output = conversationJobs.value
    .flatMap((job) => job.outputs)
    .find((item) => item.assetId === assetId);
  const isCurrent = () =>
    !composerDisposed &&
    projectId === platformStore.currentProjectId &&
    conversationId === activeConversationId.value &&
    generation === loadGeneration &&
    appKey === effectiveApplicationKey.value &&
    mode === draftMode.value &&
    !capabilityLoading.value &&
    !hydratingDraft;
  composerImportingImage.value = true;
  try {
    const added = await acceptComposerImageDrop({
      assetId,
      projectId,
      output,
      fields: () => mediaFields.value,
      selections: () => selectedAssets,
      isCurrent,
      getAsset: (id) =>
        getDesignConversationInputAssetApi(conversationId, projectId, id),
      commit: async (asset, field) => {
        conversationInputAssets[
          inputCacheKey(projectId, conversationId, asset.id)
        ] = asset;
        await selectAsset(field, asset.id);
        queueInputEditor(field);
      },
    });
    if (added && isCurrent()) showComposerMediaProgress();
  } catch (error) {
    if (!composerDisposed)
      message.warning(
        error instanceof Error ? error.message : '添加图片失败，请重试',
      );
  } finally {
    composerImportingImage.value = false;
  }
}

async function resolvePickedImage(asset: PlatformAsset) {
  const projectId = platformStore.currentProjectId;
  const conversationId = activeConversationId.value;
  const revision = composerContextRevision;
  if (!projectId || !conversationId) throw new Error('请先选择设计会话');
  if (asset.projectId === projectId) return asset;
  const imported = await referenceDesignConversationInputApi(
    conversationId,
    projectId,
    asset.id,
  );
  if (
    composerDisposed ||
    revision !== composerContextRevision ||
    projectId !== platformStore.currentProjectId ||
    conversationId !== activeConversationId.value
  )
    throw new Error('会话已切换，请重新选择图片');
  conversationInputAssets[
    inputCacheKey(projectId, conversationId, imported.id)
  ] = imported;
  return imported;
}

async function addComposerAssetIds(assetIds: string[]) {
  const targetField = composerImageFields.value.find(
    (field) => field.key === inputSourceFieldKey.value,
  );
  if (
    targetField &&
    assetIds[0] &&
    (!referenceEdit.value || selectedAssets[targetField.assetIndex ?? 0])
  ) {
    await selectAsset(targetField, assetIds[0]);
    composerAssetPickerOpen.value = false;
    queueInputEditor(targetField);
    return;
  }
  const before = { ...selectedAssets };
  const result = assignMediaAssetIds(
    mediaFields.value,
    selectedAssets,
    assetIds,
  );
  replaceSelectedAssets(result.nextSelections);
  composerAssetPickerOpen.value = false;
  await saveDraftNow();
  if (result.discardedCount > 0) {
    message.warning(
      `当前工作流最多需要 ${composerMediaProgress.value.capacity} 张图片，超出部分未加入`,
    );
  } else if (result.duplicateCount > 0) {
    message.warning('已忽略重复选择的图片');
  }
  if (result.acceptedAssetIds.length > 0) showComposerMediaProgress();
  for (const field of composerImageFields.value)
    if (
      field.assetIndex !== undefined &&
      selectedAssets[field.assetIndex] !== before[field.assetIndex]
    )
      queueInputEditor(field);
}

function chooseComposerSlot(field: CapabilityField) {
  if (liveInputFieldKey.value === field.key) liveInputFieldKey.value = '';
  inputSourceFieldKey.value = field.key;
  composerSourcePickerOpen.value = true;
}
function setComposerSourceOpen(field: CapabilityField, open: boolean) {
  if (open) chooseComposerSlot(field);
  else if (inputSourceFieldKey.value === field.key)
    composerSourcePickerOpen.value = false;
}
function openLiveInput(field: CapabilityField) {
  inputSourceFieldKey.value = '';
  composerSourcePickerOpen.value = false;
  composerAssetPickerOpen.value = false;
  liveInputFieldKey.value = field.key;
}
function chooseComposerLocalFiles() {
  composerSourcePickerOpen.value = false;
  composerFileInputRef.value?.click();
}

function chooseComposerProjectAssets() {
  composerSourcePickerOpen.value = false;
  composerAssetPickerOpen.value = true;
}

async function uploadComposerFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const selectedFiles = [...(input.files ?? [])].filter((file) =>
    file.type.startsWith('image/'),
  );
  input.value = '';
  if (selectedFiles.length === 0) {
    message.warning('请选择图片文件');
    return;
  }
  const targetField = composerImageFields.value.find(
    (field) => field.key === inputSourceFieldKey.value,
  );
  const emptyFields =
    targetField &&
    (!referenceEdit.value || selectedAssets[targetField.assetIndex ?? 0])
      ? [targetField]
      : composerImageFields.value.filter(
          (field) =>
            field.assetIndex !== undefined && !selectedAssets[field.assetIndex],
        );
  const retainedFiles = selectedFiles.slice(0, emptyFields.length);
  const discardedCount = selectedFiles.length - retainedFiles.length;
  if (retainedFiles.length === 0) {
    message.warning(
      `当前工作流最多需要 ${composerMediaProgress.value.capacity} 张图片`,
    );
    return;
  }
  composerUploading.value = true;
  const context = captureContextKey.value;
  let uploadedCount = 0;
  try {
    for (const [index, file] of retainedFiles.entries()) {
      const field = emptyFields[index];
      if (!field || context !== captureContextKey.value) break;
      await uploadMedia(field, file, { silent: true });
      if (context !== captureContextKey.value) break;
      uploadedCount += 1;
    }
  } catch (error) {
    message.error(error instanceof Error ? error.message : '图片上传失败');
  } finally {
    composerUploading.value = false;
  }
  if (context !== captureContextKey.value) return;
  if (discardedCount > 0) {
    message.warning(
      `本次选择 ${selectedFiles.length} 张，当前工作流仅剩 ${retainedFiles.length} 个位置，已只保留前 ${retainedFiles.length} 张`,
    );
  }
  inputSourceFieldKey.value = '';
  if (uploadedCount > 0) showComposerMediaProgress();
}

async function moveComposerInput(field: CapabilityField, direction: -1 | 1) {
  if (localEdit.value || field.assetIndex === undefined) return;
  const nextSelections = moveMediaAsset(
    mediaFields.value,
    selectedAssets,
    field.assetIndex,
    direction,
  );
  if (!nextSelections) return;
  replaceSelectedAssets(nextSelections);
  await saveDraftNow();
}

function composerInputPosition(field: CapabilityField) {
  return composerInputs.value.findIndex((item) => item.field.key === field.key);
}

function composerInputEditorLabel(field: CapabilityField) {
  if (localEdit.value && field.assetIndex === 0) return '局部编辑';
  if (field.type === 'region')
    return effectiveApplicationKey.value === 'region-marker-edit'
      ? '区域标记'
      : '分区编辑';
  return field.type === 'mask' ? '遮罩编辑' : '图片预览';
}

async function openComposerInputEditor(field: CapabilityField) {
  if (field.assetIndex === undefined || !selectedAssets[field.assetIndex])
    return;
  if (localEdit.value && field.assetIndex === 0) {
    await openLocalEditor();
    return;
  }
  const contextKey = captureContextKey.value;
  directMediaEditor.value = true;
  mediaEditorFieldKey.value = field.key;
  mediaPickerOpen.value = true;
  await nextTick();
  if (contextKey === captureContextKey.value && mediaPickerOpen.value)
    mediaEditorRequest.value += 1;
}

function queueInputEditor(field: CapabilityField) {
  if (localEdit.value) {
    if (field.assetIndex === 0) void openLocalEditor();
    return;
  }
  if (
    !['mask', 'region'].includes(field.type) ||
    field.assetIndex === undefined ||
    !selectedAssets[field.assetIndex]
  )
    return;
  if (
    !pendingInputEditors.includes(field.key) &&
    activeAutoEditorKey.value !== field.key
  )
    pendingInputEditors.push(field.key);
  void openNextInputEditor();
}
async function openNextInputEditor() {
  if (activeAutoEditorKey.value || pendingInputEditors.length === 0) return;
  const key = pendingInputEditors.shift();
  const field = mediaFields.value.find((item) => item.key === key);
  if (
    !field ||
    field.assetIndex === undefined ||
    !selectedAssets[field.assetIndex]
  ) {
    void openNextInputEditor();
    return;
  }
  activeAutoEditorKey.value = field.key;
  await openComposerInputEditor(field);
}
function inputEditorClosed(field: CapabilityField) {
  if (activeAutoEditorKey.value === field.key) {
    activeAutoEditorKey.value = '';
    if (pendingInputEditors.length > 0) {
      void nextTick().then(openNextInputEditor);
      return;
    }
  } else if (
    !directMediaEditor.value ||
    mediaEditorFieldKey.value !== field.key
  )
    return;
  directMediaEditor.value = false;
  mediaPickerOpen.value = false;
}

watch(mediaPickerOpen, (open) => {
  if (!open) {
    pendingInputEditors.length = 0;
    activeAutoEditorKey.value = '';
    mediaEditorFieldKey.value = '';
    directMediaEditor.value = false;
  }
});
watch(captureContextKey, () => {
  composerContextRevision += 1;
  capabilitySubmissionRequest += 1;
  submitting.value = false;
  closeLocalEditor();
  continueOpen.value = false;
  cmfMultiImageOpen.value = false;
  cmfUpscaleOpen.value = false;
  multiAngleOpen.value = false;
  threeDOpen.value = false;
  outputMaskEditorOpen.value = false;
  liveInputFieldKey.value = '';
  inputSourceFieldKey.value = '';
  composerSourcePickerOpen.value = false;
  composerAssetPickerOpen.value = false;
  pendingInputEditors.length = 0;
  activeAutoEditorKey.value = '';
  mediaEditorFieldKey.value = '';
  mediaPickerOpen.value = false;
});

async function loadMarkdownAsset(assetId: string) {
  const field = promptField.value;
  if (!field) return;
  try {
    const asset =
      markdownAssets.value.find((item) => item.id === assetId) ??
      (await getAssetApi(assetId));
    if (
      asset.projectId !== platformStore.currentProjectId ||
      asset.type !== 'text' ||
      asset.mimeType !== 'text/markdown'
    ) {
      message.warning('请选择当前项目中的 Markdown 文本资产');
      return;
    }
    const result = await getAssetDownloadApi(assetId);
    let rawContent: string;
    if (result.mode === 'inline') {
      rawContent = result.content;
    } else {
      const response = await fetch(result.url);
      rawContent = await response.text();
    }
    const imported = markdownTextContent(rawContent);
    if (!imported) {
      message.warning('该 Markdown 资产没有可读取的文本内容');
      return;
    }
    const next = appendTextInput(
      parameterValues[field.key],
      imported,
      field.maxLength,
    );
    setFieldValue(field, next.value);
    markdownPickerOpen.value = false;
    mediaPickerOpen.value = false;
    message.success(
      next.truncated
        ? 'Markdown 文本已加载，超出输入长度的内容已截断'
        : 'Markdown 文本已加载到输入框',
    );
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '读取 Markdown 资产失败',
    );
  }
}

async function removeSelectedAsset(field: CapabilityField) {
  if (field.assetIndex === undefined) return;
  Reflect.deleteProperty(selectedAssets, field.assetIndex);
  if (localEdit.value && field.assetIndex === 0) {
    clearLocalMarks();
  }
  if (referenceEdit.value) {
    liveInputFieldKey.value = '';
    replaceSelectedAssets(compactImageSelection(selectedAssets));
  }
  if (field.type === 'region') parameterValues[field.key] = '';
  await saveDraftNow();
}

function clearLocalMarks() {
  closeLocalEditor();
  localMaskAssetId.value = undefined;
  localDraft.value = { mode: localDraft.value.mode };
}

function closeLocalEditor() {
  localEditorRequest += 1;
  localEditor.value = undefined;
}

async function openLocalEditor(mode = localDraft.value.mode) {
  const assetId = selectedAssets[0];
  if (!localEdit.value || !assetId) return;
  const fallback = localEnabledTools.value[0];
  if (!fallback) {
    message.warning('局部编辑工作流暂不可用');
    return;
  }
  const requestedMode = mode === 'color' ? 'number' : mode;
  const tool = localEnabledTools.value.includes(requestedMode)
    ? requestedMode
    : fallback;
  mediaPickerOpen.value = false;
  const context = captureContextKey.value;
  const request = ++localEditorRequest;
  try {
    const [base, mask] = await Promise.all([
      getAssetPreviewApi(assetId),
      localMaskAssetId.value
        ? getAssetPreviewApi(localMaskAssetId.value).catch(() => undefined)
        : undefined,
    ]);
    if (
      request !== localEditorRequest ||
      context !== captureContextKey.value ||
      assetId !== selectedAssets[0]
    )
      return;
    if (base.mode !== 'url') throw new Error('底图没有可用预览');
    localEditor.value = {
      assetId,
      context,
      mode: tool,
      baseUrl: base.url,
      assetName: availableInputAssets.value.find(({ id }) => id === assetId)
        ?.name,
      maskUrl: mask?.mode === 'url' ? mask.url : undefined,
    };
  } catch (error) {
    if (request === localEditorRequest)
      message.warning(
        error instanceof Error ? error.message : '底图预览加载失败',
      );
  }
}

async function saveLocalMask(file: File) {
  const editor = localEditor.value;
  if (!editor) return;
  const mask = await platformStore.uploadAsset({
    derivedFromAssetId: editor.assetId,
    designConversationId: activeConversationId.value,
    description: '设计会话局部编辑遮罩',
    file,
    name: file.name.replace(/\.[^.]+$/, ''),
    tags: ['设计会话输入', '遮罩'],
    type: 'image',
  });
  if (
    editor !== localEditor.value ||
    editor.context !== captureContextKey.value ||
    editor.assetId !== selectedAssets[0]
  )
    return;
  localMaskAssetId.value = mask.id;
  localDraft.value = { ...localDraft.value, mode: 'mask' };
  closeLocalEditor();
  await saveDraftNow();
}

function setRegionPrompts(value: Record<string, string>) {
  localDraft.value = { ...localDraft.value, regionPrompts: value };
  scheduleDraftSave();
}

async function saveLocalRegion(mode: 'color' | 'number', marks: string) {
  const editor = localEditor.value;
  if (
    !editor ||
    editor.context !== captureContextKey.value ||
    editor.assetId !== selectedAssets[0]
  )
    return;
  localDraft.value = { ...localDraft.value, [mode]: marks, mode };
  if (liveInputFieldKey.value === localEditImageFields[1]?.key)
    liveInputFieldKey.value = '';
  closeLocalEditor();
  await saveDraftNow();
}

function resetDraftState(nextCapability?: PlatformCapability) {
  for (const key of Object.keys(selectedAssets)) {
    Reflect.deleteProperty(selectedAssets, key);
  }
  resetCapabilityParameters(nextCapability);
}

function resetCapabilityParameters(
  nextCapability?: PlatformCapability,
  preserveImageCount = false,
) {
  automaticPromptValue = undefined;
  const count = preserveImageCount
    ? parameterValues[imageGenerationCountKey]
    : undefined;
  for (const key of Object.keys(parameterValues)) {
    Reflect.deleteProperty(parameterValues, key);
  }
  for (const field of nextCapability?.fields ?? []) {
    if (!mediaTypes.has(field.type) || field.type === 'region') {
      parameterValues[field.key] = field.defaultValue;
    }
  }
  if ('tileable' in parameterValues && selectedModeKey.value === 'cmf')
    parameterValues.tileable = true;
  if (
    count !== undefined &&
    (!nextCapability || imageGenerationCountKey in parameterValues)
  )
    parameterValues[imageGenerationCountKey] = count;
}

function applyResultPrompt() {
  const field = promptField.value;
  if (!field) return;
  let appKey = effectiveApplicationKey.value;
  if (referenceEdit.value) appKey = referenceWorkflowKey.value ?? appKey;
  else if (localEdit.value) appKey = localWorkflowKey.value;
  const value = resolveDesignPrompt(
    selectedModeKey.value,
    appKey,
    capability.value?.workflow?.defaultPrompt,
    field.defaultValue,
    selectedBusinessToolKey.value,
  );
  if (value !== undefined) {
    parameterValues[field.key] = value;
    automaticPromptValue = value;
  }
}

watch(referenceWorkflowKey, (workflowKey) => {
  if (!referenceEdit.value || hydratingDraft || !draftReadyKey.value) return;
  if (referenceParameterWorkflowKey === workflowKey) return;
  referenceParameterWorkflowKey = workflowKey;
  const target = workflowKey ? referenceCapabilities[workflowKey] : undefined;
  const prompt = parameterValues[promptField.value?.key ?? 'prompt'];
  const followsDefault =
    automaticPromptValue !== undefined && prompt === automaticPromptValue;
  capability.value = target ?? null;
  resetCapabilityParameters(target, true);
  if (followsDefault) applyResultPrompt();
  else parameterValues[promptField.value?.key ?? 'prompt'] = prompt;
});

watch(localWorkflowKey, (key, previous) => {
  if (
    !localEdit.value ||
    hydratingDraft ||
    !draftReadyKey.value ||
    key === previous ||
    capability.value?.appKey === key
  )
    return;
  const prompt = parameterValues[promptField.value?.key ?? 'prompt'];
  const followsDefault =
    automaticPromptValue !== undefined && prompt === automaticPromptValue;
  const target = localCapabilities[key];
  capability.value = target ?? null;
  resetCapabilityParameters(target, true);
  if (followsDefault) applyResultPrompt();
  else parameterValues[promptField.value?.key ?? 'prompt'] = prompt;
});

function draftPayload() {
  const conversationId = activeConversationId.value;
  const appKey = application.value?.key;
  const projectId = platformStore.currentProjectId;
  if (
    !conversationId ||
    !appKey ||
    !projectId ||
    (!capability.value && !referenceEdit.value && !localEdit.value) ||
    draftReadyKey.value !== `${conversationId}:${appKey}:${draftMode.value}`
  ) {
    return;
  }
  return {
    appKey,
    conversationId,
    designMode: draftMode.value,
    inputAssetIds: Object.fromEntries(
      Object.entries({
        ...selectedAssets,
        ...(localEdit.value && localMaskAssetId.value
          ? { 2: localMaskAssetId.value }
          : {}),
      }).filter(([, id]) => Boolean(id)),
    ),
    parameterValues: localEdit.value
      ? { ...taskParameters(), localEdit: localDraft.value }
      : taskParameters(),
    projectId,
  };
}

async function saveDraftNow(supersedePending = true) {
  if (hydratingDraft) return;
  if (referenceEdit.value || localEdit.value) {
    const context = captureContextKey.value;
    await nextTick();
    if (context !== captureContextKey.value) return;
  }
  const payload = draftPayload();
  if (!payload) return;
  await draftSaver.save(payload, supersedePending);
}

function scheduleDraftSave() {
  const payload = draftPayload();
  if (hydratingDraft || !payload) return;
  draftSaver.stage(payload);
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    draftTimer = undefined;
    void saveDraftNow(false);
  }, 500);
}

async function loadCapability(appKey = effectiveApplicationKey.value) {
  const generation = ++loadGeneration;
  const mode = draftMode.value;
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = undefined;
  draftReadyKey.value = '';
  capability.value = null;
  const app = platformStore.applications.find((item) => item.key === appKey);
  const conversationId = activeConversationId.value;
  const projectId = platformStore.currentProjectId;
  if (!app?.capabilityCode || !conversationId || !projectId) return;
  capabilityLoading.value = true;
  try {
    const unified = appKey === referenceImageEditKey;
    const local = appKey === localImageEditKey;
    const loaded =
      unified || local
        ? await loadGroupedCapabilities(
            local ? isLocalEditWorkflow : isReferenceImageWorkflow,
          )
        : { [appKey]: await getCapabilityApi(app.capabilityCode) };
    Object.assign(capabilityCache, loaded);
    const remoteDraft = await getDesignConversationDraftApi(
      conversationId,
      projectId,
      appKey,
      mode,
    );
    if (generation !== loadGeneration) return;
    const draft = draftSaver.restore(
      { conversationId, projectId, appKey, designMode: mode },
      remoteDraft,
    );
    const draftAssets = await Promise.all(
      Object.values(draft.inputAssetIds).map((id) =>
        getDesignConversationInputAssetApi(conversationId, projectId, id),
      ),
    );
    if (
      generation !== loadGeneration ||
      draftMode.value !== mode ||
      effectiveApplicationKey.value !== appKey ||
      activeConversationId.value !== conversationId
    ) {
      return;
    }
    const draftSelections = unified
      ? compactImageSelection(draft.inputAssetIds)
      : draft.inputAssetIds;
    const nextLocalDraft = localEditDraft(draft.parameterValues.localEdit);
    let targetKey = unified
      ? referenceImageWorkflows[
          Math.max(0, Object.keys(draftSelections).length - 1)
        ]
      : appKey;
    if (local)
      targetKey = localEditWorkflow(
        nextLocalDraft.mode,
        Boolean(draftSelections['1']),
      );
    const nextCapability = targetKey ? loaded[targetKey] : undefined;
    if (unified) {
      referenceCapabilities = loaded;
      referenceParameterWorkflowKey = targetKey;
    }
    if (local) {
      localCapabilities = loaded;
      localCapabilityKeys.value = Object.keys(loaded);
    }
    capability.value = nextCapability ?? null;
    for (const asset of draftAssets)
      conversationInputAssets[
        inputCacheKey(projectId, conversationId, asset.id)
      ] = asset;
    hydratingDraft = true;
    resetDraftState(nextCapability);
    if (local) {
      localDraft.value = draftSelections['0']
        ? nextLocalDraft
        : { mode: nextLocalDraft.mode };
      localMaskAssetId.value = draftSelections['0']
        ? draftSelections['2']
        : undefined;
    }
    if (unified || local)
      parameterValues[promptField.value?.key ?? 'prompt'] = '';
    const scalarKeys = new Set(
      (nextCapability?.fields ?? [referencePromptField])
        .filter(
          (field) => !mediaTypes.has(field.type) || field.type === 'region',
        )
        .map((field) => field.key),
    );
    const values = draft.updatedAt ? draft.parameterValues : {};
    // Existing drafts predate the optional post-process and retain their output behaviour.
    if (
      draft.updatedAt &&
      'tileable' in parameterValues &&
      !Object.hasOwn(values, 'tileable')
    )
      parameterValues.tileable = false;
    for (const [key, value] of Object.entries(values)) {
      if (scalarKeys.has(key)) parameterValues[key] = value;
    }
    if (scalarKeys.has(imageGenerationCountKey) || unified || local) {
      const count = savedImageGenerationCount(nextCapability, values);
      if (count !== undefined) parameterValues[imageGenerationCountKey] = count;
    }
    if (scalarKeys.has(cameraViewsKey))
      parameterValues[cameraViewsKey] = restoreCameraViews(
        nextCapability?.fields ?? [],
        { ...values, generationCount: parameterValues.generationCount },
      );
    // A saved empty prompt is intentional; only initialize a brand-new draft.
    if (!draft.updatedAt) applyResultPrompt();
    for (const [index, assetId] of Object.entries(draftSelections)) {
      if (!local || index !== '2') selectedAssets[Number(index)] = assetId;
    }
    draftReadyKey.value = `${conversationId}:${appKey}:${draftMode.value}`;
  } finally {
    if (generation === loadGeneration) {
      hydratingDraft = false;
      capabilityLoading.value = false;
    }
  }
}

async function loadGroupedCapabilities(matches: (key: string) => boolean) {
  const candidates = platformStore.applications.flatMap(
    ({ key, capabilityCode, visible }) =>
      visible && capabilityCode && matches(key)
        ? [{ key, capabilityCode }]
        : [],
  );
  const results = await Promise.allSettled(
    candidates.map(
      async (app) =>
        [app.key, await getCapabilityApi(app.capabilityCode)] as const,
    ),
  );
  return Object.fromEntries(
    results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    ),
  ) as Record<string, PlatformCapability>;
}

async function hydrateTimelineCapabilities() {
  const appKeys = [...new Set(conversationJobs.value.map((job) => job.appKey))];
  await Promise.allSettled(
    appKeys.map(async (appKey) => {
      if (capabilityCache[appKey]) return;
      const app = platformStore.applications.find(
        (item) => item.key === appKey,
      );
      if (!app?.capabilityCode) return;
      capabilityCache[appKey] = await getCapabilityApi(app.capabilityCode);
    }),
  );
}

let conversationListRequest = 0;
async function refreshConversations() {
  const request = ++conversationListRequest;
  const projectId = platformStore.currentProjectId;
  const next = projectId ? await getDesignConversationsApi(projectId) : [];
  if (
    request === conversationListRequest &&
    projectId === platformStore.currentProjectId
  )
    conversations.value = next;
}

async function scrollToLatestRound() {
  const conversationId = activeConversationId.value;
  await nextTick();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const container = threadScrollRef.value;
  if (container) container.scrollTop = container.scrollHeight;
  window.setTimeout(() => {
    if (activeConversationId.value !== conversationId) return;
    const currentContainer = threadScrollRef.value;
    if (currentContainer) {
      currentContainer.scrollTop = currentContainer.scrollHeight;
    }
  }, 240);
}

async function ensureConversation() {
  let projectId = platformStore.currentProjectId;
  if (!projectId) return;
  await refreshConversations();
  const requestedId =
    typeof route.query.conversationId === 'string'
      ? route.query.conversationId
      : '';
  if (
    requestedId &&
    !regularConversations.value.some((item) => item.id === requestedId)
  ) {
    const requested = await getDesignConversationApi(requestedId);
    if (route.query.conversationId !== requestedId) return;
    if (requested.projectId !== projectId) {
      const wasReady = pageReady;
      pageReady = false;
      try {
        await saveDraftNow();
        activeConversationId.value = '';
        await platformStore.switchProject(requested.projectId);
        if (route.query.conversationId !== requestedId) return;
        projectId = platformStore.currentProjectId;
        if (projectId !== requested.projectId)
          throw new Error('无法访问会话所属项目');
        await refreshConversations();
      } finally {
        pageReady = wasReady;
      }
    }
    if (!regularConversations.value.some((item) => item.id === requestedId))
      throw new Error('该会话暂不能在设计生成中打开');
  }
  const requestedKey =
    route.query.appKey === retiredLoraTextKey
      ? DEFAULT_APP_KEY
      : route.query.appKey;
  const requestedAppKey =
    typeof requestedKey === 'string' &&
    platformStore.applications.some(
      (item) =>
        item.key === requestedKey &&
        item.visible &&
        isDesignGenerationApplication(item.key),
    )
      ? requestedKey
      : undefined;
  const target =
    regularConversations.value.find((item) => item.id === requestedId) ??
    regularConversations.value[0];
  if (target) {
    await selectConversation(target.id, requestedAppKey);
    return;
  }
  await createConversation();
}

async function createConversation() {
  const projectId = platformStore.currentProjectId;
  if (!projectId) {
    message.warning('请先创建或选择项目');
    return;
  }
  const conversation = await createDesignConversationApi({ projectId });
  conversations.value.unshift(conversation);
  const requestedAppKey =
    typeof route.query.appKey === 'string' ? route.query.appKey : undefined;
  await selectConversation(conversation.id, requestedAppKey);
}

async function selectConversation(
  conversationId: string,
  preferredAppKey?: string,
) {
  if (preferredAppKey === retiredLoraTextKey) preferredAppKey = DEFAULT_APP_KEY;
  const request = ++applicationSelectionRequest;
  const projectId = platformStore.currentProjectId;
  const isCurrent = () =>
    request === applicationSelectionRequest &&
    projectId === platformStore.currentProjectId &&
    !composerDisposed;
  if (conversationId) {
    cancelResultFlow();
  }
  if (!conversationId || activeConversationId.value === conversationId) {
    if (conversationId) {
      await loadCapability();
      if (isCurrent()) await scrollToLatestRound();
    }
    return;
  }
  await saveDraftNow();
  if (!isCurrent()) return;
  const conversation = await getDesignConversationApi(conversationId);
  if (!isCurrent()) return;
  const lastContext = conversation.lastContext;
  // Explicit result-flow/deep-link choices win; otherwise resume this session's
  // latest persisted draft (or last round), never another session's UI state.
  preferredAppKey ??=
    lastContext?.appKey === retiredLoraTextKey
      ? DEFAULT_APP_KEY
      : lastContext?.appKey;
  selectedModeKey.value = 'cabin';
  selectedBusinessToolKey.value = '';
  activeConversationId.value = conversationId;
  const availablePreferredApp =
    preferredAppKey &&
    platformStore.applications.some(
      (item) =>
        item.key === preferredAppKey &&
        item.visible &&
        isDesignGenerationApplication(item.key),
    )
      ? preferredAppKey
      : undefined;
  const requestedMode =
    designModes.find(
      (mode) =>
        route.query.conversationId === conversationId &&
        route.query.designMode === mode.key &&
        availablePreferredApp &&
        availableApplicationKeysForMode(mode.key).includes(
          availablePreferredApp,
        ),
    ) ??
    designModes.find(
      (mode) =>
        mode.key === lastContext?.designMode &&
        availablePreferredApp &&
        availableApplicationKeysForMode(mode.key).includes(
          availablePreferredApp,
        ),
    ) ??
    (availablePreferredApp &&
    ([localImageEditKey, referenceImageEditKey].includes(
      availablePreferredApp,
    ) ||
      !availableApplicationKeysForMode('cabin').includes(availablePreferredApp))
      ? designModes.find((mode) =>
          availableApplicationKeysForMode(mode.key).includes(
            availablePreferredApp,
          ),
        )
      : undefined);
  if (availablePreferredApp) {
    selectedModeKey.value = designModeForApplication(
      availablePreferredApp,
      requestedMode?.key ?? selectedModeKey.value,
    ).key;
  }
  selectedAppKey.value = availablePreferredApp ?? DEFAULT_APP_KEY;
  await router.replace({
    query: {
      ...(importingAsset ? route.query : {}),
      conversationId,
      appKey: selectedAppKey.value,
      ...(requestedMode ? { designMode: requestedMode.key } : {}),
    },
  });
  if (!isCurrent()) return;
  await loadCapability();
  if (!isCurrent()) return;
  void hydrateTimelineCapabilities();
  await scrollToLatestRound();
}

async function chooseApplication(
  appKey: string,
  businessToolKey = '',
  modeKey = selectedModeKey.value,
) {
  if (!availableApplicationKeysForMode(modeKey).includes(appKey)) {
    message.info('当前模块未启用该功能');
    return false;
  }
  if (!isDesignGenerationApplication(appKey)) {
    message.info('文本生成功能暂不接入设计工作台，历史结果仍可查看');
    return false;
  }
  const request = ++applicationSelectionRequest;
  const projectId = platformStore.currentProjectId;
  const conversationId = activeConversationId.value;
  generationMenuOpen.value = false;
  functionMenuOpen.value = false;
  appSearch.value = '';
  parameterDrawerOpen.value = false;
  mediaPickerOpen.value = false;
  if (
    modeKey === selectedModeKey.value &&
    appKey === selectedAppKey.value &&
    (capability.value ||
      ((referenceEdit.value || localEdit.value) && draftReadyKey.value))
  ) {
    const followsDefault =
      automaticPromptValue !== undefined &&
      parameterValues[promptField.value?.key ?? 'prompt'] ===
        automaticPromptValue;
    selectedBusinessToolKey.value = businessToolKey;
    if (followsDefault) {
      applyResultPrompt();
      scheduleDraftSave();
    }
    return true;
  }
  await saveDraftNow();
  if (
    request !== applicationSelectionRequest ||
    projectId !== platformStore.currentProjectId ||
    conversationId !== activeConversationId.value ||
    composerDisposed
  )
    return false;
  selectedModeKey.value = designModeForApplication(appKey, modeKey).key;
  selectedBusinessToolKey.value = businessToolKey;
  selectedAppKey.value = appKey;
  await loadCapability(appKey);
  if (
    composerDisposed ||
    request !== applicationSelectionRequest ||
    projectId !== platformStore.currentProjectId ||
    selectedModeKey.value !== modeKey ||
    activeConversationId.value !== conversationId ||
    selectedAppKey.value !== appKey ||
    effectiveApplicationKey.value !== appKey
  )
    return false;
  await router.replace({
    query: {
      ...(importingAsset ? route.query : {}),
      conversationId: activeConversationId.value,
      appKey,
      designMode: selectedModeKey.value,
    },
  });
  return (
    request === applicationSelectionRequest &&
    projectId === platformStore.currentProjectId &&
    activeConversationId.value === conversationId &&
    selectedModeKey.value === modeKey &&
    effectiveApplicationKey.value === appKey &&
    Boolean(
      capability.value ||
      ((referenceEdit.value || localEdit.value) && draftReadyKey.value),
    )
  );
}

async function chooseGenerationCategory(category: DesignGenerationCategory) {
  cancelResultFlow();
  generationMenuOpen.value = false;
  if (category === generationCategory.value) return;
  const appKey = defaultGenerationApplicationKey(
    designApplications.value,
    category,
    selectedModeKey.value,
  );
  if (!appKey) {
    message.info(
      category === 'text'
        ? '文生图工作流尚未接入或不可用'
        : '配置的图生图默认功能尚未接入或不可用',
    );
    return;
  }
  await chooseApplication(appKey);
}

async function chooseDesignMode(modeKey: DesignModeKey) {
  cancelResultFlow();
  const mode = getDesignMode(modeKey);
  if (mode.standalonePath) {
    await router.push(mode.standalonePath);
    return;
  }
  const applications = applicationsForDesignMode(
    platformStore.applications,
    mode,
  ).filter((item) => isDesignGenerationApplication(item.key));
  if (applications.length === 0) {
    message.info(`${mode.label}的执行服务与能力契约尚未接入`);
    return;
  }
  if (modeKey === selectedModeKey.value) return;
  const preferredKey = defaultGenerationApplicationKey(
    applications,
    generationCategory.value,
    mode.key,
  );
  if (!preferredKey) {
    message.info(`${mode.label}当前分类的默认功能不可用，请先检查模块配置`);
    return;
  }
  await chooseApplication(preferredKey, '', modeKey);
}

const dimensionFields = computed(() =>
  imageDimensionFields(scalarFields.value),
);
const sizeRevision = ref(0);
const imageSize = computed(() => ({
  width: Number(
    dimensionFields.value
      ? (parameterValues[dimensionFields.value.width.key] ??
          dimensionFields.value.width.defaultValue)
      : 0,
  ),
  height: Number(
    dimensionFields.value
      ? (parameterValues[dimensionFields.value.height.key] ??
          dimensionFields.value.height.defaultValue)
      : 0,
  ),
}));
const sizeChipVisible = computed(() =>
  Boolean(
    dimensionFields.value &&
    compactFields.value.some(
      (field) =>
        field.key === dimensionFields.value?.width.key ||
        field.key === dimensionFields.value?.height.key,
    ),
  ),
);
const compactDisplayFields = computed(() =>
  sizeChipVisible.value
    ? compactFields.value.filter(
        (field) =>
          field.key !== dimensionFields.value?.width.key &&
          field.key !== dimensionFields.value?.height.key,
      )
    : compactFields.value,
);
function applyImageSize(size: { height: number; width: number }) {
  const fields = dimensionFields.value;
  if (
    !fields ||
    !validDimension(size.width, fields.width) ||
    !validDimension(size.height, fields.height)
  )
    throw new Error('图片尺寸不符合当前工作流限制');
  parameterValues[fields.width.key] = size.width;
  parameterValues[fields.height.key] = size.height;
  scheduleDraftSave();
}
const promptTemplateContext = computed(() => ({
  workflowKey: selectedAppKey.value,
  editing: mediaFields.value.length > 0,
  maxLength: promptField.value?.maxLength ?? 10_000,
  defaultWidth: Number(dimensionFields.value?.width.defaultValue),
  defaultHeight: Number(dimensionFields.value?.height.defaultValue),
  width: dimensionFields.value ? imageSize.value.width : undefined,
  height: dimensionFields.value ? imageSize.value.height : undefined,
  widthLimit: dimensionFields.value
    ? {
        min: dimensionFields.value.width.min,
        max: dimensionFields.value.width.max,
        step: dimensionFields.value.width.step,
      }
    : undefined,
  heightLimit: dimensionFields.value
    ? {
        min: dimensionFields.value.height.min,
        max: dimensionFields.value.height.max,
        step: dimensionFields.value.height.step,
      }
    : undefined,
}));
function applyPromptTemplate(text: string, size?: TemplateSize) {
  const field = promptField.value;
  if (text && !field) {
    message.warning('当前应用没有可填写的提示词');
    return;
  }
  try {
    let resolved = imageSize.value;
    if (size) {
      const fields = dimensionFields.value;
      if (!fields) throw new Error('当前工作流不支持设置图片宽高');
      resolved = resolveTemplateSize(
        size,
        imageSize.value,
        fields.width,
        fields.height,
      );
    }
    const ratioOnly = size && text === syncPromptRatio('', resolved, true);
    const content =
      text && !ratioOnly
        ? text
        : String(field ? (parameterValues[field.key] ?? '') : '');
    const finalText = size ? syncPromptRatio(content, resolved, true) : content;
    if (field?.maxLength && finalText.length > field.maxLength) {
      throw new Error('提示词超出长度限制，请调整后重新应用');
    }
    // Validate the final text before changing either the prompt or dimensions.
    if (size) {
      applyImageSize(resolved);
      sizeRevision.value++;
    }
    if (field && (text || size)) setFieldValue(field, finalText);
  } catch (error) {
    message.warning(error instanceof Error ? error.message : '模板尺寸不可用');
  }
}

watch(
  () => [imageSize.value.width, imageSize.value.height],
  () => {
    const field = promptField.value;
    if (!field || !dimensionFields.value) return;
    const text = String(parameterValues[field.key] ?? '');
    const synced = syncPromptRatio(text, imageSize.value);
    if (synced !== text) setFieldValue(field, synced);
  },
);

function openRename() {
  if (!activeConversation.value) return;
  renameTitle.value = activeConversation.value.title;
  renameOpen.value = true;
}

async function renameConversation() {
  const title = renameTitle.value.trim();
  const conversation = activeConversation.value;
  if (!title || !conversation) return;
  const result = await renameDesignConversationApi(conversation.id, {
    projectId: platformStore.currentProjectId,
    title,
  });
  conversation.title = result.title;
  conversation.updatedAt = result.updatedAt;
  renameOpen.value = false;
  message.success('会话名称已更新');
}

function archiveConversation(conversation: DesignConversation) {
  Modal.confirm({
    content: '会话将从历史列表隐藏，项目资产、任务台账和审计记录会继续保留。',
    okButtonProps: { danger: true },
    okText: '删除会话',
    title: `删除“${conversation.title}”？`,
    async onOk() {
      await archiveDesignConversationApi(
        conversation.id,
        platformStore.currentProjectId,
      );
      conversations.value = conversations.value.filter(
        (item) => item.id !== conversation.id,
      );
      if (activeConversationId.value === conversation.id) {
        activeConversationId.value = '';
        const next = regularConversations.value[0];
        await (next ? selectConversation(next.id) : createConversation());
      }
    },
  });
}

function archiveRound(job: PlatformJob) {
  const { designConversationId, id, projectId } = job;
  if (!designConversationId) return;
  Modal.confirm({
    cancelText: '取消',
    content:
      '本轮输入和结果会从当前会话移除。任务台账、已保存的资产和其他轮次引用的素材会继续保留。',
    okButtonProps: { danger: true },
    okText: '删除本轮',
    title: '删除这轮交互？',
    async onOk() {
      await archiveDesignRoundApi(designConversationId, id, projectId);
      job.designRoundArchived = true;
      archivedRoundIds.add(id);
      if (projectId === platformStore.currentProjectId)
        await refreshConversations().catch(() => {});
      message.success('已删除本轮');
    },
  });
}

function taskParameters() {
  if ((referenceEdit.value || localEdit.value) && !capability.value)
    return {
      [imageGenerationCountKey]: parameterValues[imageGenerationCountKey],
      prompt: parameterValues.prompt,
    };
  return Object.fromEntries(
    (capability.value?.fields ?? [])
      .filter((field) => !mediaTypes.has(field.type) || field.type === 'region')
      .map((field) => [
        field.key,
        localEdit.value && field.key === 'regionPrompts'
          ? (localDraft.value.regionPrompts ?? {})
          : parameterValues[field.key],
      ]),
  );
}

async function prepareRegionAnnotations(
  fields = mediaFields.value,
  values = parameterValues,
  assets: Record<number, string> = selectedAssets,
) {
  return createRegionInputAnnotations({
    fields,
    parameterValues: values,
    async resolvePreviewUrl(assetId) {
      const preview = await getAssetPreviewApi(assetId);
      if (preview.mode !== 'url') throw new Error('分区底图没有可用预览');
      return preview.url;
    },
    async saveAnnotation({ file, originalAssetId }) {
      return platformStore.uploadAsset({
        description: `${capability.value?.name ?? application.value?.name} 分区标记输入快照`,
        derivedFromAssetId: originalAssetId,
        designConversationId: activeConversationId.value,
        file,
        name: file.name.replace(/\.[^.]+$/, ''),
        tags: ['设计会话输入', '分区标记'],
        type: 'image',
      });
    },
    selectedAssets: assets,
  });
}

async function clearSubmittedComposer() {
  automaticPromptValue = undefined;
  hydratingDraft = true;
  try {
    if (promptField.value) parameterValues[promptField.value.key] = '';
    if (localEdit.value) clearLocalMarks();
    for (const key of Object.keys(selectedAssets)) {
      Reflect.deleteProperty(selectedAssets, key);
    }
    for (const field of mediaFields.value) {
      if (field.type === 'region') parameterValues[field.key] = '';
    }
  } finally {
    hydratingDraft = false;
  }
  await saveDraftNow();
}

async function runCapability() {
  await submitCapability();
}

async function submitCapability(
  options: {
    isCurrent?: () => boolean;
    live?: boolean;
    localFrame?: { baseAssetId: string; maskAssetId?: string };
  } = {},
) {
  if (options.isCurrent && !options.isCurrent()) return;
  if (
    effectiveApplicationKey.value === 'camera-control-multi' &&
    !cameraViewValues(parameterValues[cameraViewsKey]).some(
      ({ enabled }) => enabled,
    )
  ) {
    message.warning('请至少选择一个视角');
    return;
  }

  if (composerImportingImage.value || composerUploading.value) {
    message.info('图片正在添加，请完成后再提交');
    return;
  }
  if (!isDesignGenerationApplication(effectiveApplicationKey.value)) return;
  if (
    !availableApplicationKeysForMode(selectedModeKey.value).includes(
      effectiveApplicationKey.value,
    )
  ) {
    message.warning('当前模块未启用此功能，请重新选择功能');
    return;
  }
  if (referenceEdit.value && !capability.value) {
    message.warning('当前图片张数对应的工作流暂不可用');
    return;
  }
  if (localEdit.value && !capability.value) {
    message.warning('当前局部编辑工具对应的工作流暂不可用');
    return;
  }
  if (!application.value || !capability.value || !activeConversationId.value) {
    return;
  }
  if (composerMediaProgress.value.missingRequired > 0) {
    const progress = composerMediaProgress.value;
    message.warning(
      `当前工作流需要 ${progress.required} 张图片，已上传 ${progress.filled} 张，还需上传 ${progress.missingRequired} 张`,
    );
    return;
  }
  if (localEdit.value && !localMarked.value) {
    message.warning('请先在编辑器中绘制并保存当前区域');
    return;
  }
  const missingAsset = mediaFields.value.find(
    (field) =>
      field.required &&
      !field.acceptedKinds.includes('image') &&
      (field.assetIndex === undefined || !selectedAssets[field.assetIndex]),
  );
  if (missingAsset) {
    parameterDrawerOpen.value = true;
    message.warning(`请先完成“${missingAsset.label}”`);
    return;
  }
  const missingParameter = scalarFields.value.find(
    (field) =>
      field.required &&
      String(parameterValues[field.key] ?? '').trim().length === 0,
  );
  if (missingParameter) {
    message.warning(`请填写“${missingParameter.label}”`);
    return;
  }
  if (activeJob.value) {
    message.warning('当前设计会话已有任务在运行，请等待完成或取消后再提交');
    return;
  }
  submitting.value = true;
  const submissionRequest = ++capabilitySubmissionRequest;
  const contextKey = captureContextKey.value;
  const contextRevision = composerContextRevision;
  const selectionRequest = applicationSelectionRequest;
  const isCurrent = () =>
    !composerDisposed &&
    contextRevision === composerContextRevision &&
    selectionRequest === applicationSelectionRequest &&
    contextKey === captureContextKey.value &&
    (!options.isCurrent || options.isCurrent());
  const referenceSubmission = referenceEdit.value
    ? { assetIds: selectedAssetIds.value, parameters: taskParameters() }
    : undefined;
  const localMode = localDraft.value.mode;
  const baseAssetId = options.localFrame?.baseAssetId ?? selectedAssets[0];
  const maskAssetId = options.localFrame?.maskAssetId ?? localMaskAssetId.value;
  const localSubmission =
    localEdit.value && baseAssetId
      ? {
          baseAssetId,
          mode: localMode,
          assetIds:
            localMode === 'mask' && maskAssetId
              ? [maskAssetId, ...(selectedAssets[1] ? [selectedAssets[1]] : [])]
              : [
                  baseAssetId,
                  ...(localReferenceAvailable.value && selectedAssets[1]
                    ? [selectedAssets[1]]
                    : []),
                ],
          parameters:
            localMode === 'mask'
              ? taskParameters()
              : {
                  ...taskParameters(),
                  regionMarks: localDraft.value[localMode],
                  ...(capability.value.fields.some(
                    (field) => field.key === 'regionPrompts',
                  )
                    ? { regionPrompts: localDraft.value.regionPrompts ?? {} }
                    : {}),
                },
          fields: capability.value.fields,
        }
      : undefined;
  try {
    const inputAnnotations = localSubmission
      ? await prepareRegionAnnotations(
          localSubmission.fields,
          localSubmission.parameters,
          { 0: localSubmission.baseAssetId },
        )
      : await prepareRegionAnnotations();
    if (!isCurrent()) return;
    const job = await platformStore.runApplication(
      application.value.key,
      {
        designConversationId: activeConversationId.value,
        designMode: selectedModeKey.value || undefined,
        ...(localSubmission
          ? {
              localEdit: {
                baseAssetId: localSubmission.baseAssetId,
                mode: localSubmission.mode,
              },
            }
          : {}),
      },
      localSubmission?.assetIds ??
        referenceSubmission?.assetIds ??
        selectedAssetIds.value,
      localSubmission?.parameters ??
        referenceSubmission?.parameters ??
        taskParameters(),
      [],
      inputAnnotations,
    );
    if (!isCurrent()) return job;
    if (job?.status === 'failed') {
      message.warning(job.error?.message ?? '能力服务执行失败');
    } else if (job) {
      if (options.live) {
        void refreshConversations().catch(() => {});
        void hydrateTimelineCapabilities();
        void scrollToLatestRound();
        return job;
      }
      if (!options.live) await clearSubmittedComposer();
      await scrollToLatestRound();
      if (!options.live)
        message.success('任务已提交，可以切换到其他设计会话继续工作');
    }
    await refreshConversations();
    void hydrateTimelineCapabilities();
    return job;
  } finally {
    if (submissionRequest === capabilitySubmissionRequest)
      submitting.value = false;
  }
}

async function cancelActiveJob() {
  const job = activeJob.value;
  if (!job || job.status === 'cancelling') return;
  try {
    const result = await platformStore.cancelJob(job.id);
    message.success(
      result.status === 'cancelling' ? '正在停止本轮生成' : '本轮生成已停止',
    );
    await refreshConversations();
  } catch (error) {
    message.error(error instanceof Error ? error.message : '停止任务失败');
  }
}

async function reuseRetiredLoraJob(job: PlatformJob, values = job.parameters) {
  if (activeJob.value || submitting.value) {
    message.warning('当前会话已有任务在运行，请等待完成后再复用');
    return;
  }
  const modes: (DesignModeKey | undefined)[] = [
    job.designMode,
    selectedModeKey.value,
    'cabin',
    'component',
    'cmf',
  ];
  const mode = modes.find((key): key is Exclude<DesignModeKey, 'report'> =>
    Boolean(
      key &&
      key !== 'report' &&
      availableApplicationKeysForMode(key).includes(DEFAULT_APP_KEY),
    ),
  );
  if (!mode) {
    message.info('当前没有启用文生图的设计模块，请先检查模块设置');
    return;
  }
  cancelResultFlow();
  const flow = resultFlowRequest;
  const projectId = platformStore.currentProjectId;
  const conversationId = activeConversationId.value;
  const isCurrent = () =>
    !composerDisposed &&
    flow === resultFlowRequest &&
    projectId === platformStore.currentProjectId &&
    conversationId === activeConversationId.value;
  try {
    if (!(await chooseApplication(DEFAULT_APP_KEY, '', mode)) || !isCurrent())
      return;
    resetDraftState(capability.value ?? undefined);
    for (const key of [
      'prompt',
      'width',
      'height',
      'seed',
      'steps',
      'batchSize',
    ]) {
      if (
        values[key] !== undefined &&
        scalarFields.value.some((field) => field.key === key)
      )
        parameterValues[key] = values[key];
    }
    // Never silently load a legacy fixed LoRA or its obsolete model fields.
    parameterValues.optionalLora = { enabled: false, selections: [] };
    await saveDraftNow();
    if (isCurrent())
      message.info(
        '已转入文生图并预填历史参数，请确认后发送；如需 LoRA，请通过旁边的开关重新选择',
      );
  } catch (error) {
    if (isCurrent())
      message.error(
        error instanceof Error ? error.message : '无法复用历史文生图任务',
      );
  }
}

async function runJobSnapshot(
  job: PlatformJob,
  override?: { parameterKey: string; value: string },
) {
  if (job.appKey === retiredLoraTextKey) {
    await reuseRetiredLoraJob(job, {
      ...job.parameters,
      ...(override ? { [override.parameterKey]: override.value } : {}),
    });
    return;
  }
  if (job.appKey === retiredBaseEditKey) {
    openBaseEditHistory(job, undefined, override?.value);
    return;
  }
  if (!isDesignGenerationApplication(job.appKey)) {
    message.info('文本生成功能暂不接入设计工作台，历史结果仍可查看');
    return;
  }
  const replayMode = getDesignMode(job.designMode ?? selectedModeKey.value);
  if (!availableApplicationKeysForMode(replayMode.key).includes(job.appKey)) {
    message.info('该历史功能未在当前模块启用，请先调整模块功能设置');
    return;
  }
  if (activeJob.value || submitting.value) {
    message.warning('当前设计会话已有任务在运行，请等待完成或停止后再提交');
    return;
  }
  const conversationId = activeConversationId.value;
  const projectId = platformStore.currentProjectId;
  const contextRevision = composerContextRevision;
  const selectionRequest = applicationSelectionRequest;
  const isCurrent = () =>
    !composerDisposed &&
    contextRevision === composerContextRevision &&
    selectionRequest === applicationSelectionRequest &&
    conversationId === activeConversationId.value &&
    projectId === platformStore.currentProjectId;
  if (!conversationId) return;
  const inputs = job.inputs.toSorted(
    (left, right) => left.position - right.position,
  );
  const inputAnnotations = inputs.flatMap((input) =>
    input.annotationAssetId
      ? [{ assetId: input.annotationAssetId, position: input.position }]
      : [],
  );
  const parameters = { ...job.parameters };
  if (override) parameters[override.parameterKey] = override.value;
  submitting.value = true;
  const submissionRequest = ++capabilitySubmissionRequest;
  try {
    await Promise.all([
      ...inputs.map((input) => resolveConversationInput(input.assetId)),
      ...inputAnnotations.map(({ assetId }) =>
        resolveConversationInput(assetId),
      ),
    ]);
    if (!isCurrent()) return;
    const replayed = await platformStore.runApplication(
      job.appKey,
      { designConversationId: conversationId, designMode: replayMode.key },
      inputs.map(({ assetId }) => assetId),
      parameters,
      [],
      inputAnnotations,
    );
    if (!isCurrent() || !replayed) return;
    if (replayed.status === 'failed') {
      message.warning(replayed.error?.message ?? '历史任务执行失败');
    } else {
      message.success('已按历史任务的输入重新提交');
      void scrollToLatestRound();
    }
    await refreshConversations();
    void hydrateTimelineCapabilities();
  } catch (error) {
    if (isCurrent())
      message.error(
        error instanceof Error ? error.message : '历史输入不可用，无法重新发送',
      );
  } finally {
    if (submissionRequest === capabilitySubmissionRequest)
      submitting.value = false;
  }
}

async function rerunJob(job: PlatformJob) {
  await runJobSnapshot(job);
}

async function editAndRerunJob(
  job: PlatformJob,
  parameterKey: string,
  value: string,
) {
  await runJobSnapshot(job, { parameterKey, value });
}

async function selectAsset(
  field: CapabilityField,
  assetId: string,
  preserveRegion = false,
) {
  if (field.assetIndex === undefined) return;
  const context = captureContextKey.value;
  if (!availableInputAssets.value.some((asset) => asset.id === assetId))
    await resolveConversationInput(assetId);
  if (context !== captureContextKey.value || composerDisposed) return;
  const occupied = Object.entries(selectedAssets).find(
    ([index, id]) => Number(index) !== field.assetIndex && id === assetId,
  );
  if (occupied) {
    message.warning('该资产已用于另一个输入位');
    return;
  }
  const previousAssetId = selectedAssets[field.assetIndex];
  if (localEdit.value && field.assetIndex === 0 && previousAssetId !== assetId)
    clearLocalMarks();
  selectedAssets[field.assetIndex] = assetId;
  if (
    !preserveRegion &&
    field.type === 'region' &&
    previousAssetId !== assetId
  ) {
    parameterValues[field.key] = '';
  }
  await saveDraftNow();
}

async function uploadMedia(
  field: CapabilityField,
  file: File,
  options: {
    derivedFromAssetId?: string;
    silent?: boolean;
    tags?: string[];
  } = {},
) {
  const contextKey = captureContextKey.value;
  const asset = await platformStore.uploadAsset({
    description: `${capability.value?.name ?? application.value?.name} 设计会话输入`,
    derivedFromAssetId: options.derivedFromAssetId,
    designConversationId: activeConversationId.value,
    file,
    name: file.name.replace(/\.[^.]+$/, ''),
    tags: options.tags ?? ['设计会话输入'],
    type: 'image',
  });
  if (composerDisposed || contextKey !== captureContextKey.value) return asset;
  await selectAsset(field, asset.id);
  if (contextKey !== captureContextKey.value || composerDisposed) return asset;
  if (!options.derivedFromAssetId) queueInputEditor(field);
  if (!options.silent) message.success('图片已添加到当前设计，未加入资产中心');
  return asset;
}

async function saveInputMask(field: CapabilityField, file: File) {
  const index = field.assetIndex;
  const selectedAsset =
    index === undefined
      ? undefined
      : availableInputAssets.value.find(
          (asset) => asset.id === selectedAssets[index],
        );
  await uploadMedia(field, file, {
    derivedFromAssetId: selectedAsset?.derivedFromAssetId ?? selectedAsset?.id,
    tags: ['设计会话输入', '遮罩'],
  });
}

function captureRefreshRate() {
  if (!mediaFields.value.some((field) => field.type === 'capture'))
    return liveRefreshRate.value;
  return captureRefreshRateValue(
    capability.value?.fields ?? [],
    parameterValues,
  );
}

async function waitForJob(jobId: string, isCurrent: () => boolean) {
  while (isCurrent()) {
    await platformStore.refreshCurrentProjectData();
    if (!isCurrent()) return false;
    const job = platformStore.currentJobs.find((item) => item.id === jobId);
    if (job && ['cancelled', 'failed', 'succeeded'].includes(job.status)) {
      return job.status === 'succeeded';
    }
    await new Promise((resolve) => window.setTimeout(resolve, 1000));
  }
  return false;
}

async function runLiveCapture(
  field: CapabilityField,
  file: File,
  session: CaptureSession,
) {
  if (activeJob.value || submitting.value) {
    message.warning('请等待当前任务完成后再开启实时生成');
    return false;
  }
  if (
    promptField.value?.required &&
    !String(parameterValues[promptField.value.key] ?? '').trim()
  ) {
    message.warning(`请填写“${promptField.value.label}”后开始实时生成`);
    return false;
  }
  const missingReference = composerImageFields.value.find(
    (item) =>
      item.required &&
      item.key !== field.key &&
      (item.assetIndex === undefined || !selectedAssets[item.assetIndex]),
  );
  if (missingReference) {
    message.warning(`请先添加“${missingReference.label}”`);
    return false;
  }
  if (
    field.type === 'region' &&
    !String(parameterValues[field.key] ?? '').trim()
  ) {
    message.warning('请先捕获当前帧并完成分区标记');
    return false;
  }
  if (localEdit.value && (!selectedAssets[0] || !localMarked.value)) {
    message.warning('请先捕获当前帧或选择底图，并保存需要编辑的区域');
    return false;
  }
  const localBaseCapture = localEdit.value && field.assetIndex === 0;
  const localSettings = localDraft.value;
  const contextKey = captureContextKey.value;
  const isCurrent = () =>
    session.isCurrent() &&
    (!localEdit.value ||
      (!localEditor.value && localDraft.value === localSettings)) &&
    !composerDisposed &&
    contextKey === captureContextKey.value;
  let maskUrl: string | undefined;
  if (
    field.type === 'mask' ||
    (localBaseCapture && localSettings.mode === 'mask')
  ) {
    const selectedId =
      field.assetIndex === undefined
        ? undefined
        : selectedAssets[field.assetIndex];
    const selected = availableInputAssets.value.find(
      (asset) => asset.id === selectedId,
    );
    const savedMaskId = selected?.derivedFromAssetId ? selected.id : undefined;
    const maskId = localBaseCapture ? localMaskAssetId.value : savedMaskId;
    if (!maskId) {
      message.warning('请先捕获当前帧并完成遮罩编辑');
      return false;
    }
    const preview = await getAssetPreviewApi(maskId);
    if (!isCurrent()) return false;
    if (preview.mode !== 'url') throw new Error('遮罩图片暂不可用');
    maskUrl = preview.url;
  }
  const maskedFile = maskUrl
    ? await applyCaptureMask(file, maskUrl)
    : undefined;
  if (!isCurrent()) return false;
  let localFrame: undefined | { baseAssetId: string; maskAssetId?: string };
  return submitCaptureFrame(isCurrent, {
    upload: async () => {
      const original = await platformStore.uploadAsset({
        designConversationId: activeConversationId.value,
        description: `${capability.value?.name ?? application.value?.name} 设计会话输入`,
        file,
        name: file.name.replace(/\.[^.]+$/, ''),
        tags: ['设计会话输入', '实时捕获'],
        type: 'image',
      });
      if (localBaseCapture) localFrame = { baseAssetId: original.id };
      if (!maskedFile || !isCurrent()) return original;
      const mask = await platformStore.uploadAsset({
        file: maskedFile,
        type: 'image',
        name: maskedFile.name,
        tags: ['设计会话输入', '遮罩', '实时捕获'],
        derivedFromAssetId: original.id,
        designConversationId: activeConversationId.value,
      });
      if (localFrame) localFrame.maskAssetId = mask.id;
      return mask;
    },
    select: async (assetId) => {
      if (!localBaseCapture) await selectAsset(field, assetId, true);
    },
    submit: () => submitCapability({ isCurrent, live: true, localFrame }),
    track: (jobId) => {
      if (jobId) liveCaptureJobs.set(session, jobId);
      else liveCaptureJobs.delete(session);
    },
    wait: (jobId) => waitForJob(jobId, isCurrent),
    cancel: (jobId) => platformStore.cancelJob(jobId),
  });
}

async function stopLiveCapture(session?: CaptureSession) {
  const jobId = session ? liveCaptureJobs.get(session) : undefined;
  if (jobId) await platformStore.cancelJob(jobId);
}

function saveOutput(output: PlatformJobOutput, job: PlatformJob) {
  if (output.saved) return;
  saveOutputTarget.value = output;
  saveOutputJob.value = job;
}

async function downloadOutput(output: PlatformJobOutput) {
  const result = await getAssetDownloadApi(output.assetId);
  if (result.mode === 'url') {
    window.open(result.url, '_blank', 'noopener,noreferrer');
    return;
  }
  Modal.info({
    content: result.content,
    okText: '关闭',
    title: output.name,
    width: 720,
  });
}

function designModeForOutput(output: PlatformJobOutput) {
  const mode = conversationJobs.value.find((job) =>
    job.outputs.some((item) => item.assetId === output.assetId),
  )?.designMode;
  if (mode === 'cabin' || mode === 'cmf' || mode === 'component') return mode;
  return selectedModeKey.value === 'report' ? 'cabin' : selectedModeKey.value;
}

async function openOutputMask(output: PlatformJobOutput, previewUrl: string) {
  resultFlowRequest += 1;
  try {
    const mode = designModeForOutput(output);
    const keys = availableApplicationKeysForMode(mode);
    if (keys.includes(localImageEditKey)) {
      await continueInLocalEditor(output, mode, 'mask');
      return;
    }
    if (!keys.includes('inpaint-single'))
      throw new Error('当前模块未启用局部编辑');
    await resolveConversationInput(output.assetId);
    actionOutput.value = output;
    actionDesignMode.value = designModeForOutput(output);
    maskEditSourceAssetId.value = output.assetId;
    maskEditDerivedFromAssetId.value = output.assetId;
    outputMaskSource.value = previewUrl;
    outputMaskTitle.value = output.name;
    outputMaskEditorOpen.value = true;
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法进入局部重绘');
  }
}

async function openInputMask(input: PlatformJobInput, previewUrl: string) {
  if (
    availableApplicationKeysForMode(selectedModeKey.value).includes(
      localImageEditKey,
    )
  ) {
    try {
      const context = activeConversationId.value;
      const sourceContext = captureContextKey.value;
      const baseAsset = await resolveConversationInput(
        input.derivedFromAssetId ?? input.assetId,
      );
      if (sourceContext !== captureContextKey.value || composerDisposed) return;
      if (
        !(await chooseApplication(localImageEditKey)) ||
        context !== activeConversationId.value
      )
        return;
      clearLocalMarks();
      replaceSelectedAssets({});
      localDraft.value = { mode: 'mask' };
      const targetContext = captureContextKey.value;
      await nextTick();
      if (targetContext !== captureContextKey.value || composerDisposed) return;
      resetCapabilityParameters(capability.value ?? undefined);
      applyResultPrompt();
      const field = localEditImageFields[0];
      if (!field) return;
      await selectAsset(field, baseAsset.id);
      localMaskAssetId.value = input.derivedFromAssetId
        ? input.assetId
        : undefined;
      await saveDraftNow();
      await openLocalEditor();
    } catch (error) {
      message.warning(
        error instanceof Error ? error.message : '历史输入暂不可编辑',
      );
    }
    return;
  }
  actionOutput.value = undefined;
  maskEditSourceAssetId.value = input.assetId;
  maskEditDerivedFromAssetId.value = input.derivedFromAssetId ?? input.assetId;
  outputMaskSource.value = previewUrl;
  outputMaskTitle.value = input.name || '本轮输入图片';
  outputMaskEditorOpen.value = true;
}

async function saveOutputMask(file: File) {
  if (!maskEditSourceAssetId.value) throw new Error('当前没有可编辑的图片');
  const contextKey = captureContextKey.value;
  const outputMode = actionOutput.value
    ? actionDesignMode.value
    : selectedModeKey.value;
  const maskAsset = await platformStore.uploadAsset({
    derivedFromAssetId: maskEditDerivedFromAssetId.value || undefined,
    designConversationId: activeConversationId.value,
    description: '设计会话图片遮罩编辑',
    file,
    name: file.name.replace(/\.[^.]+$/, ''),
    tags: ['设计会话图片编辑', '遮罩'],
    type: 'image',
  });
  if (contextKey !== captureContextKey.value || composerDisposed) return;
  selectedModeKey.value = outputMode;
  if (!(await chooseApplication('inpaint-single')))
    throw new Error('当前模块未启用局部重绘');
  const maskField = mediaFields.value.find(
    (field) => field.type === 'mask' && field.assetIndex !== undefined,
  );
  if (!maskField) throw new Error('局部重绘能力缺少遮罩输入位');
  resetDraftState(capability.value ?? undefined);
  applyResultPrompt();
  await selectAsset(maskField, maskAsset.id);
  message.success('遮罩已保存并填入“局部重绘”编辑框，请确认提示词后发送');
}

async function loadContinueCapability(appKey: string) {
  continueAssetIndex.value = undefined;
  if ([localImageEditKey, referenceImageEditKey].includes(appKey)) {
    continueAssetIndex.value = 0;
    return;
  }
  if (capabilityCache[appKey]) return;
  const app = platformStore.applications.find((item) => item.key === appKey);
  if (app?.capabilityCode) {
    capabilityCache[appKey] = await getCapabilityApi(app.capabilityCode);
  }
}

function openBaseEditHistory(
  job: PlatformJob,
  baseAssetId?: string,
  prompt = job.parameters.prompt,
) {
  cancelResultFlow();
  baseEditHistory.value = {
    baseAssetId,
    conversationId: activeConversationId.value,
    job,
    prompt,
  };
}

async function continueBaseEdit(
  option: (typeof baseEditOptions.value)[number],
) {
  const history = baseEditHistory.value;
  const flowRequest = resultFlowRequest;
  const mode = option.mode;
  if (!history || !mode || baseEditContinuing.value) return;
  const { conversationId, job, prompt } = history;
  const { projectId } = job;
  const isCurrent = () =>
    !composerDisposed &&
    flowRequest === resultFlowRequest &&
    baseEditHistory.value === history &&
    platformStore.currentProjectId === projectId &&
    activeConversationId.value === conversationId;
  baseEditContinuing.value = option.key;
  try {
    if (!isCurrent()) throw new Error('会话已切换，请重新选择历史任务');
    const sourceImage =
      history.baseAssetId ??
      job.inputs.find((input) => input.kind === 'image' && input.position === 0)
        ?.assetId;
    const referenceImage =
      option.key === 'image-edit-kv'
        ? job.inputs.find(
            (input) => input.kind === 'image' && input.position === 1,
          )?.assetId
        : undefined;
    const images = await Promise.all(
      [
        sourceImage,
        referenceImage === sourceImage ? undefined : referenceImage,
      ].map(async (assetId) => {
        if (!assetId) return undefined;
        try {
          if (job.designConversationId !== conversationId)
            await referenceDesignConversationInputApi(
              conversationId,
              projectId,
              assetId,
            );
          if (!isCurrent()) return undefined;
          const asset = await resolveConversationInput(assetId);
          return asset.id;
        } catch {
          return undefined;
        }
      }),
    );
    const targetAppKey = availableApplicationKeysForMode(mode.key).includes(
      referenceImageEditKey,
    )
      ? referenceImageEditKey
      : option.key;
    if (!isCurrent() || !(await chooseApplication(targetAppKey, '', mode.key)))
      return;
    if (!isCurrent()) return;
    for (const index of Object.keys(selectedAssets))
      Reflect.deleteProperty(selectedAssets, index);
    for (const field of mediaFields.value) {
      const index = field.assetIndex;
      if (index === undefined || !field.acceptedKinds.includes('image'))
        continue;
      const assetId = images[index];
      if (assetId) selectedAssets[index] = assetId;
    }
    await nextTick();
    if (!isCurrent()) return;
    resetCapabilityParameters(capability.value ?? undefined);
    if (promptField.value && typeof prompt === 'string')
      parameterValues[promptField.value.key] = prompt;
    await saveDraftNow();
    if (!isCurrent()) return;
    await router.replace({
      query: { appKey: targetAppKey, conversationId, designMode: mode.key },
    });
    if (!isCurrent()) return;
    baseEditHistory.value = undefined;
    const missingRequiredImage =
      (option.key === 'image-edit-kv' && !selectedAssets[1]) ||
      mediaFields.value.some(
        (field) =>
          field.required &&
          field.assetIndex !== undefined &&
          !selectedAssets[field.assetIndex],
      );
    if (missingRequiredImage) message.info('已打开编辑框，请补齐图片后发送');
    else message.success('已填入历史图片和提示词，请确认后发送');
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法继续编辑');
  } finally {
    if (flowRequest === resultFlowRequest) baseEditContinuing.value = undefined;
  }
}

function openContinue(output: PlatformJobOutput, job: PlatformJob) {
  resultFlowRequest += 1;
  if (job.appKey === retiredBaseEditKey) {
    openBaseEditHistory(job, output.assetId);
    return;
  }
  actionOutput.value = output;
  if (continueDestinations.value.length === 0) {
    message.warning('当前没有可接收该结果的应用');
    return;
  }
  continueAppKey.value = continueDestinations.value[0]?.value ?? '';
  continueOpen.value = true;
  void loadContinueCapability(continueAppKey.value);
}

async function continueDesign() {
  const output = actionOutput.value;
  if (
    !output ||
    !continueAppKey.value ||
    continueAssetIndex.value === undefined
  ) {
    return;
  }
  continueSubmitting.value = true;
  try {
    if (continueAppKey.value === localImageEditKey) {
      continueOpen.value = false;
      await continueInLocalEditor(output, selectedModeKey.value, 'mask');
      return;
    }
    if (continueAppKey.value === referenceImageEditKey) {
      await prepareReferenceResult(output, draftMode.value);
      continueOpen.value = false;
      return;
    }
    await prepareOutputInComposer(
      output,
      continueAppKey.value,
      draftMode.value,
      '',
      continueAssetIndex.value,
    );
    continueOpen.value = false;
    parameterDrawerOpen.value = false;
    mediaPickerOpen.value = false;
    message.success('结果已填入当前会话，未自动加入资产中心');
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法流转图片');
  } finally {
    continueSubmitting.value = false;
  }
}

async function prepareOutputInComposer(
  output: PlatformJobOutput,
  appKey: string,
  modeKey = designModeForOutput(output),
  businessToolKey = '',
  assetIndex?: number,
) {
  const projectId = platformStore.currentProjectId;
  const conversationId = activeConversationId.value;
  const flowRequest = resultFlowRequest;
  const sourceContext = captureContextKey.value;
  await resolveConversationInput(output.assetId);
  if (
    sourceContext !== captureContextKey.value ||
    composerDisposed ||
    flowRequest !== resultFlowRequest
  )
    throw new Error('编辑位置已切换，请重新选择图片');
  if (!(await chooseApplication(appKey, businessToolKey, modeKey)))
    throw new Error('当前模块未启用目标功能或编辑位置已切换');
  if (
    flowRequest !== resultFlowRequest ||
    projectId !== platformStore.currentProjectId ||
    conversationId !== activeConversationId.value
  )
    throw new Error('会话已切换，请重新选择图片');
  const target = mediaFields.value.find(
    (field) =>
      field.assetIndex !== undefined &&
      (assetIndex === undefined || field.assetIndex === assetIndex) &&
      field.acceptedKinds.includes(output.kind),
  );
  if (!target) throw new Error('目标能力没有可接收该结果的输入位');
  const targetContext = captureContextKey.value;
  resetDraftState(capability.value ?? undefined);
  applyResultPrompt();
  await selectAsset(target, output.assetId);
  parameterDrawerOpen.value = false;
  mediaPickerOpen.value = false;
  await nextTick();
  if (
    targetContext !== captureContextKey.value ||
    composerDisposed ||
    flowRequest !== resultFlowRequest
  )
    throw new Error('编辑位置已切换，请重新选择图片');
  return target;
}

async function understandOutput(
  output: PlatformJobOutput,
  mode: Exclude<DesignModeKey, 'report'>,
) {
  try {
    await prepareOutputInComposer(output, 'image-understanding', mode);
    message.success('图片已填入“图像理解”编辑框，请确认提示词后再发送');
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '无法将图片填入图像理解编辑框',
    );
  }
}

function openMultiImage(
  output: PlatformJobOutput,
  mode: Exclude<DesignModeKey, 'report'>,
) {
  cmfMultiImageOutput.value = output;
  cmfMultiImageDesignMode.value = mode;
  cmfMultiImageMode.value = 'choose';
  cmfMultiImagePrompt.value = '';
  cmfMultiImageCount.value = 1;
  cmfMultiImageFiles.value = [];
  cmfMultiImageOpen.value = true;
}

async function prepareReferenceResult(
  output: PlatformJobOutput,
  mode: Exclude<DesignModeKey, 'report'>,
) {
  const keys = availableApplicationKeysForMode(mode);
  if (!keys.includes(referenceImageEditKey)) {
    await prepareOutputInComposer(output, 'multi-image-edit', mode);
    return;
  }
  const projectId = platformStore.currentProjectId;
  const conversationId = activeConversationId.value;
  const flowRequest = resultFlowRequest;
  const sourceContext = captureContextKey.value;
  await resolveConversationInput(output.assetId);
  if (
    sourceContext !== captureContextKey.value ||
    composerDisposed ||
    flowRequest !== resultFlowRequest
  )
    throw new Error('编辑位置已切换，请重新选择图片');
  if (
    !(await chooseApplication(referenceImageEditKey, '', mode)) ||
    flowRequest !== resultFlowRequest ||
    projectId !== platformStore.currentProjectId ||
    conversationId !== activeConversationId.value
  )
    throw new Error('会话已切换或当前模块未启用参考图编辑');
  const targetContext = captureContextKey.value;
  replaceSelectedAssets({ 0: output.assetId });
  await nextTick();
  if (
    targetContext !== captureContextKey.value ||
    composerDisposed ||
    flowRequest !== resultFlowRequest
  )
    throw new Error('编辑位置已切换，请重新选择图片');
  resetCapabilityParameters(capability.value ?? undefined);
  applyResultPrompt();
  await saveDraftNow();
  if (
    targetContext !== captureContextKey.value ||
    composerDisposed ||
    flowRequest !== resultFlowRequest
  )
    throw new Error('编辑位置已切换，请重新选择图片');
}

async function transferCmfMultiImageToComposer() {
  const output = cmfMultiImageOutput.value;
  if (!output) return;
  cmfMultiImageSubmitting.value = true;
  try {
    await prepareReferenceResult(output, cmfMultiImageDesignMode.value);
    cmfMultiImageOpen.value = false;
    message.success('已将结果用作底图，请填写指令或补充参考图');
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '无法进入多图融合编辑框',
    );
  } finally {
    cmfMultiImageSubmitting.value = false;
  }
}

function selectCmfMultiImageFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = [...(input.files ?? [])].filter((file) =>
    file.type.startsWith('image/'),
  );
  cmfMultiImageFiles.value = files.slice(0, referenceImageSlots.length - 1);
  if (files.length >= referenceImageSlots.length)
    message.info('已保留前 4 张参考图');
  input.value = '';
}

async function runCmfMultiImageDialog() {
  const flowRequest = resultFlowRequest;
  const output = cmfMultiImageOutput.value;
  const prompt = cmfMultiImagePrompt.value.trim();
  const files = [...cmfMultiImageFiles.value];
  const count = cmfMultiImageCount.value;
  if (
    !output ||
    files.length === 0 ||
    files.length >= referenceImageSlots.length ||
    !prompt
  ) {
    message.warning('请上传 1 至 4 张参考图并填写融合提示词');
    return;
  }
  cmfMultiImageSubmitting.value = true;
  try {
    await prepareReferenceResult(output, cmfMultiImageDesignMode.value);
    const context = captureContextKey.value;
    const referenceFields = mediaFields.value
      .filter(
        (field) =>
          field.assetIndex !== undefined &&
          field.assetIndex > 0 &&
          field.acceptedKinds.includes('image'),
      )
      .toSorted(
        (left, right) => (left.assetIndex ?? 0) - (right.assetIndex ?? 0),
      );
    if (referenceFields.length < files.length) {
      throw new Error('多图融合能力的参考图输入契约不完整');
    }
    for (const [index, file] of files.entries()) {
      const field = referenceFields[index];
      if (!field) continue;
      await uploadMedia(field, file, {
        silent: true,
        tags: ['设计会话输入', `${activeDesignMode.value.label}多图融合`],
      });
      if (
        context !== captureContextKey.value ||
        composerDisposed ||
        flowRequest !== resultFlowRequest
      )
        return;
    }
    if (!promptField.value) throw new Error('多图融合能力缺少提示词输入');
    setFieldValue(promptField.value, prompt);
    parameterValues[imageGenerationCountKey] = count;
    await saveDraftNow();
    if (
      context !== captureContextKey.value ||
      composerDisposed ||
      flowRequest !== resultFlowRequest
    )
      return;
    cmfMultiImageOpen.value = false;
    await submitCapability({
      isCurrent: () =>
        context === captureContextKey.value &&
        !composerDisposed &&
        flowRequest === resultFlowRequest,
    });
  } catch (error) {
    message.error(error instanceof Error ? error.message : '多图融合提交失败');
  } finally {
    cmfMultiImageSubmitting.value = false;
  }
}

function openUpscale(
  output: PlatformJobOutput,
  mode: Exclude<DesignModeKey, 'report'>,
) {
  cmfUpscaleOutput.value = output;
  cmfUpscaleDesignMode.value = mode;
  cmfUpscaleFactor.value = 4;
  cmfUpscaleCount.value = 1;
  cmfUpscaleOpen.value = true;
}

async function runCmfUpscale() {
  const flowRequest = resultFlowRequest;
  const output = cmfUpscaleOutput.value;
  const factor = cmfUpscaleFactor.value;
  const count = cmfUpscaleCount.value;
  if (!output) return;
  cmfUpscaleSubmitting.value = true;
  try {
    await prepareOutputInComposer(
      output,
      'image-upscale',
      cmfUpscaleDesignMode.value,
    );
    const context = captureContextKey.value;
    const factorField = scalarFields.value.find(
      (field) => field.key === 'upscaleFactor',
    );
    if (!factorField) throw new Error('图像放大能力缺少倍率参数');
    setFieldValue(factorField, factor);
    parameterValues[imageGenerationCountKey] = count;
    await saveDraftNow();
    if (
      context !== captureContextKey.value ||
      composerDisposed ||
      flowRequest !== resultFlowRequest
    )
      return;
    cmfUpscaleOpen.value = false;
    await submitCapability({
      isCurrent: () =>
        context === captureContextKey.value &&
        !composerDisposed &&
        flowRequest === resultFlowRequest,
    });
  } catch (error) {
    message.error(error instanceof Error ? error.message : '图像放大提交失败');
  } finally {
    cmfUpscaleSubmitting.value = false;
  }
}

async function continueInLocalEditor(
  output: PlatformJobOutput,
  mode: DesignModeKey,
  tool: LocalEditMode,
) {
  if (output.kind !== 'image') throw new Error('局部编辑需要图片');
  const conversation = activeConversationId.value;
  const project = platformStore.currentProjectId;
  const flowRequest = resultFlowRequest;
  const sourceContext = captureContextKey.value;
  await resolveConversationInput(output.assetId);
  if (
    sourceContext !== captureContextKey.value ||
    composerDisposed ||
    flowRequest !== resultFlowRequest
  )
    throw new Error('编辑位置已切换，请重新选择图片');
  if (
    !(await chooseApplication(
      localImageEditKey,
      '',
      mode === 'report' ? 'cabin' : mode,
    )) ||
    flowRequest !== resultFlowRequest ||
    conversation !== activeConversationId.value ||
    project !== platformStore.currentProjectId
  )
    throw new Error('会话已切换或当前模块未启用局部编辑');
  // A result begins a new round. The source task keeps its own parameters and markings.
  const context = captureContextKey.value;
  clearLocalMarks();
  replaceSelectedAssets({});
  localDraft.value = { mode: tool };
  await nextTick();
  if (
    context !== captureContextKey.value ||
    composerDisposed ||
    flowRequest !== resultFlowRequest
  )
    return;
  resetCapabilityParameters(capability.value ?? undefined);
  applyResultPrompt();
  const base = localEditImageFields[0];
  if (!base) return;
  await selectAsset(base, output.assetId);
  if (context === captureContextKey.value && flowRequest === resultFlowRequest)
    await openLocalEditor(tool);
}

async function markOutput(
  output: PlatformJobOutput,
  mode: 'cabin' | 'component',
) {
  try {
    if (availableApplicationKeysForMode(mode).includes(localImageEditKey)) {
      await continueInLocalEditor(output, mode, 'number');
      return;
    }
    await prepareOutputInComposer(output, 'region-marker-edit', mode);
    const field = mediaFields.value.find((item) => item.type === 'region');
    if (!field) throw new Error('区域标记能力缺少区域输入位');
    await openComposerInputEditor(field);
    message.success('图片已进入标记编辑器，请完成区域标记和修改指令');
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '无法进入标记编辑器',
    );
  }
}

async function editImage(
  output: PlatformJobOutput,
  mode: Exclude<DesignModeKey, 'report'>,
) {
  try {
    if (!availableApplicationKeysForMode(mode).includes(referenceImageEditKey))
      throw new Error('当前模块未启用参考图编辑');
    await prepareReferenceResult(output, mode);
    message.success(
      '图片已作为图1填入，请填写编辑指令或补充参考图（最多4张），确认后发送',
    );
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法进入图片编辑');
  }
}

async function openMultiAngle(
  output: PlatformJobOutput,
  mode: 'cabin' | 'component',
) {
  const request = ++multiAngleRequest;
  const context = captureContextKey.value;
  multiAngleOutput.value = output;
  multiAngleDesignMode.value = mode;
  multiAngleMode.value = 'choose';
  multiAngleCount.value = 5;
  multiAngleFile.value = undefined;
  multiAngleOpen.value = true;
  multiAngleViews.value = [];
  multiAngleLoading.value = true;
  try {
    const app = platformStore.applications.find(
      ({ key }) => key === 'camera-control-multi',
    );
    if (app?.capabilityCode) {
      const loaded = await getCapabilityApi(app.capabilityCode);
      if (
        request !== multiAngleRequest ||
        context !== captureContextKey.value ||
        !multiAngleOpen.value
      )
        return;
      multiAngleDefaults.value = restoreCameraViews(loaded.fields, {});
      multiAngleViews.value = multiAngleDefaults.value;
      multiAngleCount.value = cameraViewValues(multiAngleViews.value).filter(
        ({ enabled }) => enabled,
      ).length;
    }
  } catch {
    if (
      request === multiAngleRequest &&
      context === captureContextKey.value &&
      multiAngleOpen.value
    )
      message.error('多视角参数加载失败，请重新打开');
  } finally {
    if (request === multiAngleRequest) multiAngleLoading.value = false;
  }
}

function setMultiAngleViews(value: unknown) {
  const values = {
    cameraViews: multiAngleViews.value,
    generationCount: multiAngleCount.value,
  };
  setCameraViewParameters(values, value);
  multiAngleViews.value = values.cameraViews;
  multiAngleCount.value = values.generationCount;
}

function selectMultiAngleFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = [...(input.files ?? [])].find((item) =>
    item.type.startsWith('image/'),
  );
  multiAngleFile.value = file;
  input.value = '';
}

async function transferMultiAngleToComposer() {
  const output = multiAngleOutput.value;
  if (!output) return;
  multiAngleSubmitting.value = true;
  try {
    await prepareOutputInComposer(
      output,
      'camera-control-multi',
      multiAngleDesignMode.value,
    );
    multiAngleOpen.value = false;
    message.success('图片已填入“多角度生成”编辑框，请确认参数后发送');
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '无法进入多角度生成编辑框',
    );
  } finally {
    multiAngleSubmitting.value = false;
  }
}

async function runMultiAngleDialog() {
  const flowRequest = resultFlowRequest;
  const output = multiAngleOutput.value;
  const file = multiAngleFile.value;
  const count = multiAngleCount.value;
  const views = multiAngleViews.value;
  if (!output) return;
  multiAngleSubmitting.value = true;
  try {
    const sourceField = await prepareOutputInComposer(
      output,
      'camera-control-multi',
      multiAngleDesignMode.value,
    );
    const context = captureContextKey.value;
    if (file) {
      await uploadMedia(sourceField, file, {
        silent: true,
        tags: ['设计会话输入', '多角度生成'],
      });
    }
    if (
      context !== captureContextKey.value ||
      composerDisposed ||
      flowRequest !== resultFlowRequest
    )
      return;
    parameterValues[imageGenerationCountKey] = count;
    parameterValues[cameraViewsKey] = views;
    await saveDraftNow();
    if (
      context !== captureContextKey.value ||
      composerDisposed ||
      flowRequest !== resultFlowRequest
    )
      return;
    multiAngleOpen.value = false;
    await submitCapability({
      isCurrent: () =>
        context === captureContextKey.value &&
        !composerDisposed &&
        flowRequest === resultFlowRequest,
    });
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '多角度生成提交失败',
    );
  } finally {
    multiAngleSubmitting.value = false;
  }
}

function openThreeD(output: PlatformJobOutput) {
  threeDOutput.value = output;
  threeDMode.value = 'choose';
  threeDFiles.value = [];
  threeDOpen.value = true;
}

function selectThreeDFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = [...(input.files ?? [])].filter((item) =>
    item.type.startsWith('image/'),
  );
  threeDFiles.value = files.slice(0, 3);
  if (files.length > 3) message.info('三维生成只需补充后、左、右三张视图');
  input.value = '';
}

async function transferThreeDToComposer() {
  const output = threeDOutput.value;
  if (!output) return;
  threeDSubmitting.value = true;
  try {
    await prepareOutputInComposer(output, 'multiview-to-3d', 'component');
    threeDOpen.value = false;
    message.success('当前图片已作为前视图，请继续补充后、左、右三张视图');
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法进入三维生成');
  } finally {
    threeDSubmitting.value = false;
  }
}

async function runThreeDDialog() {
  const flowRequest = resultFlowRequest;
  const output = threeDOutput.value;
  const files = [...threeDFiles.value];
  if (!output || files.length !== 3) {
    message.warning('请补充后、左、右三张视图');
    return;
  }
  threeDSubmitting.value = true;
  try {
    await prepareOutputInComposer(output, 'multiview-to-3d', 'component');
    const context = captureContextKey.value;
    const viewFields = mediaFields.value
      .filter(
        (field) =>
          field.assetIndex !== undefined &&
          field.assetIndex > 0 &&
          field.acceptedKinds.includes('image'),
      )
      .toSorted(
        (left, right) => (left.assetIndex ?? 0) - (right.assetIndex ?? 0),
      );
    if (viewFields.length < 3)
      throw new Error('三维生成能力缺少四视图输入契约');
    for (const [index, file] of files.entries()) {
      const field = viewFields[index];
      if (!field) continue;
      await uploadMedia(field, file, {
        silent: true,
        tags: ['设计会话输入', '三维生成多视图'],
      });
      if (
        context !== captureContextKey.value ||
        composerDisposed ||
        flowRequest !== resultFlowRequest
      )
        return;
    }
    await saveDraftNow();
    if (
      context !== captureContextKey.value ||
      composerDisposed ||
      flowRequest !== resultFlowRequest
    )
      return;
    threeDOpen.value = false;
    await submitCapability({
      isCurrent: () =>
        context === captureContextKey.value &&
        !composerDisposed &&
        flowRequest === resultFlowRequest,
    });
  } catch (error) {
    message.error(error instanceof Error ? error.message : '三维生成提交失败');
  } finally {
    threeDSubmitting.value = false;
  }
}

function cancelResultFlow() {
  resultFlowRequest += 1;
  baseEditHistory.value = undefined;
  baseEditContinuing.value = undefined;
}

function handleBusinessResultAction(
  action: BusinessResultAction,
  output: PlatformJobOutput,
  mode: Exclude<DesignModeKey, 'report'>,
) {
  resultFlowRequest += 1;
  if (action === 'multi-image') return openMultiImage(output, mode);
  if (action === 'upscale') return openUpscale(output, mode);
  if (action === 'understand') return understandOutput(output, mode);
  if (action === 'mark' && mode !== 'cmf') return markOutput(output, mode);
  if (action === 'image-edit') return editImage(output, mode);
  if (action === 'multi-angle' && mode !== 'cmf') {
    return openMultiAngle(output, mode);
  }
  if (action === 'three-d' && mode === 'component') return openThreeD(output);
}

async function switchProject(projectId: string) {
  if (projectId === platformStore.currentProjectId) return;
  await saveDraftNow();
  pageReady = false;
  loading.value = true;
  try {
    activeConversationId.value = '';
    await router.replace({
      query:
        typeof route.query.appKey === 'string'
          ? { appKey: route.query.appKey }
          : {},
    });
    await platformStore.switchProject(projectId);
    await ensureConversation();
  } catch (error) {
    message.error(error instanceof Error ? error.message : '项目切换失败');
  } finally {
    pageReady = true;
    loading.value = false;
  }
}

function jobApplication(job: PlatformJob) {
  return platformStore.applications.find((item) => item.key === job.appKey);
}

function jobCapability(job: PlatformJob) {
  return capabilityCache[job.appKey];
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    await platformStore.refreshCurrentProjectData();
    void hydrateTimelineCapabilities();
  }, 2000);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
}

// One design page owns its sidebar; query changes must not create a second
// composer or reset the workflow when continuing from a task/asset entry.
watch(
  () => [
    route.query.conversationId,
    route.query.appKey,
    route.query.designMode,
    loading.value,
  ],
  async () => {
    if (
      !pageReady ||
      loading.value ||
      importingAsset ||
      route.path !== '/design' ||
      route.query.sourceAssetId
    )
      return;
    const id = route.query.conversationId;
    const appKey =
      typeof route.query.appKey === 'string' ? route.query.appKey : undefined;
    if (typeof id === 'string' && id !== activeConversationId.value) {
      try {
        await ensureConversation();
      } catch (error) {
        message.error(
          error instanceof Error ? error.message : '无法打开设计会话',
        );
      }
    } else if (appKey) {
      const mode = designModes.find(
        ({ key }) => key !== 'report' && key === route.query.designMode,
      )?.key;
      if (
        appKey !== selectedAppKey.value ||
        (mode && mode !== selectedModeKey.value)
      ) {
        cancelResultFlow();
        await chooseApplication(appKey, '', mode ?? selectedModeKey.value);
      }
    }
  },
);

let importingAsset = false;
async function importAssetAction() {
  const assetId = route.query.sourceAssetId;
  const action = assetImageAction(route.query.assetAction);
  if (typeof assetId !== 'string' || importingAsset) return;
  importingAsset = true;
  pageReady = false;
  loading.value = true;
  try {
    if (!action) throw new Error('不支持的图片操作');
    const targetConversation =
      typeof route.query.conversationId === 'string'
        ? await getDesignConversationApi(route.query.conversationId)
        : undefined;
    const asset = targetConversation
      ? await referenceDesignConversationInputApi(
          targetConversation.id,
          targetConversation.projectId,
          assetId,
        )
      : await getAssetApi(assetId);
    if (route.query.sourceAssetId !== assetId) return;
    const unavailable = assetImageActionUnavailable(
      asset,
      action.key,
      platformStore.applications
        .filter((app) => app.visible)
        .map((app) => app.key),
    );
    if (unavailable) throw new Error(unavailable);
    // Resolve project from the authorized API asset, never from a caller-supplied project id.
    await saveDraftNow();
    await platformStore.switchProject(asset.projectId);
    if (platformStore.currentProjectId !== asset.projectId)
      throw new Error('无法访问图片所属项目');
    const sourceJobs =
      action.key === 'rerun' ? await getJobsApi(asset.projectId) : [];
    const sourceJob = sourceJobs.find((job) => job.id === asset.sourceJobId);
    if (
      action.key === 'rerun' &&
      (!sourceJob ||
        !sourceJob.outputs.some((output) => output.assetId === asset.id))
    )
      throw new Error('图片的来源任务已不可用');
    await refreshConversations();
    let conversation = targetConversation
      ? regularConversations.value.find(
          (item) => item.id === targetConversation.id,
        )
      : undefined;
    if (!conversation) {
      if (targetConversation)
        throw new Error('图片编辑会话不属于当前项目或已不可用');
      conversation = await createDesignConversationApi({
        projectId: asset.projectId,
      });
      conversations.value.unshift(conversation);
    }
    await referenceDesignConversationInputApi(
      conversation.id,
      asset.projectId,
      asset.id,
    );
    if (route.query.sourceAssetId !== assetId) return;
    activeConversationId.value = '';
    await selectConversation(conversation.id);
    if (route.query.sourceAssetId !== assetId) return;
    const mode = assetImageActionMode(
      asset,
      action.key,
      availableApplicationKeysForMode,
    );
    if (!mode) throw new Error('管理员尚未在设计模块启用此图片操作');
    selectedModeKey.value = mode;
    const output = assetImageOutput(asset);
    if (sourceJob?.appKey === retiredLoraTextKey) {
      await reuseRetiredLoraJob(sourceJob);
    } else if (sourceJob?.appKey === retiredBaseEditKey) {
      openBaseEditHistory(sourceJob, asset.id);
    } else if (sourceJob) {
      const conversationId = conversation.id;
      const isCurrent = () =>
        route.query.sourceAssetId === assetId &&
        activeConversationId.value === conversationId &&
        platformStore.currentProjectId === asset.projectId;
      for (const input of sourceJob.inputs) {
        if (!isCurrent()) return;
        if (sourceJob.designConversationId !== conversationId)
          await referenceDesignConversationInputApi(
            conversationId,
            asset.projectId,
            input.assetId,
          );
        if (!isCurrent()) return;
        await resolveConversationInput(input.assetId);
      }
      const mode =
        sourceJob.designMode === 'report' ? 'cabin' : sourceJob.designMode;
      if (!isCurrent()) return;
      if (!(await chooseApplication(sourceJob.appKey, '', mode)))
        throw new Error('当前模块未启用来源任务的功能');
      if (!isCurrent()) return;
      resetDraftState(capability.value ?? undefined);
      for (const [key, value] of Object.entries(sourceJob.parameters))
        parameterValues[key] = value;
      for (const input of sourceJob.inputs)
        selectedAssets[input.position] = input.assetId;
      await saveDraftNow();
      message.success('已复用来源任务的参数和输入，请确认后发送');
    } else if (action.key === 'mask') {
      const preview = await getAssetPreviewApi(asset.id);
      if (preview.mode !== 'url') throw new Error('无法读取图片');
      await openOutputMask(output, preview.url);
    } else if (
      action.key !== 'rerun' &&
      action.key !== 'save' &&
      action.key !== 'download'
    ) {
      await handleBusinessResultAction(action.key, output, mode);
    }
    if (route.query.sourceAssetId === assetId)
      await router.replace({
        query: {
          conversationId: activeConversationId.value,
          appKey: effectiveApplicationKey.value,
          designMode: draftMode.value,
        },
      });
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法打开图片操作');
    if (route.query.sourceAssetId === assetId)
      await router.replace({
        query: activeConversationId.value
          ? { conversationId: activeConversationId.value }
          : {},
      });
  } finally {
    importingAsset = false;
    pageReady = true;
    loading.value = false;
    if (route.query.sourceAssetId && route.query.sourceAssetId !== assetId)
      void importAssetAction();
  }
}
watch(
  () => route.query.sourceAssetId,
  () => {
    if (importingAsset && route.query.sourceAssetId) cancelResultFlow();
    if (pageReady && route.query.sourceAssetId) void importAssetAction();
  },
);

function flushDraftOnUnload(event?: BeforeUnloadEvent) {
  if (draftTimer) {
    const payload = draftPayload();
    if (payload) draftSaver.stage(payload);
    clearTimeout(draftTimer);
    draftTimer = undefined;
  }
  if (!draftSaver.status.dirty) return;
  draftSaver.flushForUnload(saveDesignConversationDraftOnUnloadApi);
  if (event) {
    event.preventDefault();
    event.returnValue = '';
  }
}
function saveDraftWhenHidden() {
  if (document.visibilityState === 'hidden') void saveDraftNow();
}
async function retryDraftSave() {
  await saveDraftNow();
  await draftSaver.flush();
}
onBeforeRouteLeave(async () => {
  await saveDraftNow();
  await draftSaver.flush();
  if (draftSaver.status.dirty) {
    message.error('草稿尚未保存，请重试成功后再离开');
    return false;
  }
  return true;
});
onMounted(() => {
  window.addEventListener('beforeunload', flushDraftOnUnload);
  window.addEventListener('pagehide', flushDraftOnPageHide);
  document.addEventListener('visibilitychange', saveDraftWhenHidden);
});
function flushDraftOnPageHide() {
  flushDraftOnUnload();
}
onMounted(async () => {
  loading.value = true;
  try {
    await platformStore.initialize();
    await (route.query.sourceAssetId
      ? importAssetAction()
      : ensureConversation());
    pageReady = true;
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法打开设计会话');
  } finally {
    loading.value = false;
  }
});
watch(
  () => platformStore.currentProjectId,
  async () => {
    if (!pageReady) return;
    loading.value = true;
    activeConversationId.value = '';
    try {
      await ensureConversation();
    } finally {
      loading.value = false;
    }
  },
);
watch(activeJob, (job) => (job ? startPolling() : stopPolling()), {
  immediate: true,
});
watch(continueAppKey, (appKey) => {
  if (continueOpen.value && appKey) void loadContinueCapability(appKey);
});
watch(
  () => composerInputs.value.map((item) => item.asset.id).join('|'),
  () => {
    for (const { asset } of composerInputs.value) {
      void loadComposerPreview(asset.id);
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  composerDisposed = true;
  window.removeEventListener('beforeunload', flushDraftOnUnload);
  window.removeEventListener('pagehide', flushDraftOnPageHide);
  document.removeEventListener('visibilitychange', saveDraftWhenHidden);
  stopPolling();
  if (draftTimer) clearTimeout(draftTimer);
  void saveDraftNow();
});
</script>

<template>
  <main :class="{ 'sidebar-collapsed': sidebarCollapsed }" class="design-page">
    <button
      v-if="narrowScreen && !sidebarCollapsed"
      class="conversation-sidebar-backdrop"
      aria-label="关闭任务栏"
      type="button"
      @click="sidebarCollapsed = true"
    ></button>
    <aside
      class="conversation-sidebar"
      :inert="sidebarCollapsed"
      :aria-hidden="sidebarCollapsed"
    >
      <div class="conversation-sidebar__heading">
        <span>任务栏</span>
      </div>
      <Select
        :options="projectOptions"
        :value="platformStore.currentProjectId"
        class="project-select"
        placeholder="选择项目"
        @change="(value) => switchProject(String(value))"
      />
      <Button
        block
        data-testid="design-new-conversation"
        type="primary"
        @click="createConversation"
      >
        <IconifyIcon :icon="platformSemanticIcons.newDesign" />
        新建会话
      </Button>
      <Input
        v-model:value="conversationSearch"
        allow-clear
        class="conversation-search"
        placeholder="搜索会话"
      >
        <template #prefix>
          <IconifyIcon :icon="platformUiIcons.search" />
        </template>
      </Input>
      <div class="conversation-list-heading">
        <span>历史会话</span>
      </div>
      <div class="conversation-list">
        <div
          v-for="item in visibleConversations"
          :key="item.id"
          :class="{ active: item.id === activeConversationId }"
          :data-conversation-id="item.id"
          class="conversation-item"
          role="button"
          tabindex="0"
          @click="selectConversation(item.id)"
          @keydown.enter="selectConversation(item.id)"
          @keydown.space.prevent="selectConversation(item.id)"
        >
          <span class="conversation-item__body">
            <strong :title="item.title">{{ item.title }}</strong>
            <small>
              <span v-if="item.publicId">{{ item.publicId }} ·</span>
              {{ item.roundCount }} 轮 ·
              {{ formatConversationTime(item.updatedAt) }}
            </small>
          </span>
          <span class="conversation-item__tail">
            <i v-if="item.activeJobCount" title="任务运行中"></i>
            <span
              v-if="item.id === activeConversationId"
              class="conversation-actions"
            >
              <button
                aria-label="重命名当前会话"
                title="重命名"
                type="button"
                @click.stop="openRename"
              >
                <IconifyIcon :icon="platformUiIcons.pencil" />
              </button>
              <button
                aria-label="删除当前会话"
                title="删除"
                type="button"
                @click.stop="archiveConversation(item)"
              >
                <IconifyIcon :icon="platformUiIcons.trash2" />
              </button>
            </span>
          </span>
        </div>
        <div
          v-if="visibleConversations.length === 0"
          class="conversation-empty"
        >
          {{ conversationSearch ? '没有匹配的会话' : '还没有设计会话' }}
        </div>
      </div>
    </aside>

    <button
      :aria-label="sidebarCollapsed ? '展开任务栏' : '收起任务栏'"
      class="conversation-sidebar-toggle"
      data-testid="conversation-sidebar-toggle"
      :title="sidebarCollapsed ? '展开任务栏' : '收起任务栏'"
      type="button"
      @click="sidebarCollapsed = !sidebarCollapsed"
    >
      <IconifyIcon
        :icon="
          sidebarCollapsed
            ? platformUiIcons.chevronRight
            : platformUiIcons.chevronLeft
        "
      />
    </button>

    <section class="design-thread">
      <div ref="threadScrollRef" class="thread-scroll">
        <Spin :spinning="loading">
          <div v-if="conversationJobs.length" class="thread-timeline">
            <WorkflowRunCard
              v-for="(job, index) in conversationJobs"
              :key="job.id"
              :accent="jobApplication(job)?.color ?? '#b91c32'"
              :available-application-keys="
                availableApplicationKeysForMode(
                  job.designMode ?? selectedModeKey,
                )
              "
              :fields="jobCapability(job)?.fields ?? []"
              conversation-layout
              flow-label="继续编辑"
              :job="job"
              :round="index + 1"
              :supports-image-comparison="
                jobCapability(job)?.supportsImageComparison ?? false
              "
              @archive-round="archiveRound"
              @business-action="handleBusinessResultAction"
              @download="downloadOutput"
              @edit-rerun="editAndRerunJob"
              @edit-input="openInputMask"
              @flow="openContinue($event, job)"
              @mask="openOutputMask"
              @rerun="rerunJob"
              @save="saveOutput($event, job)"
            />
          </div>
          <div v-else class="thread-welcome">
            <h2>今天想设计什么？</h2>
            <p>在下方输入想法，开始设计</p>
          </div>
        </Spin>
      </div>

      <footer class="design-composer" data-testid="design-composer">
        <div
          class="composer-box"
          :class="{ 'composer-box--image-drop': composerImageDragDepth > 0 }"
          :data-application-count="availableApplications.length"
          :data-effective-app-key="effectiveApplicationKey"
          :style="{ '--app-accent': application?.color }"
          @dragenter="enterComposerImageDrag"
          @dragover="overComposerImageDrag"
          @dragleave="leaveComposerImageDrag"
          @drop="dropComposerImage"
        >
          <div
            v-if="composerImageDragDepth > 0 || composerImportingImage"
            class="composer-image-drop-hint"
            role="status"
          >
            {{ composerImageDropHint }}
          </div>
          <section
            v-if="composerCaptureFields.length && !capabilityLoading"
            class="composer-capture-fields"
            data-testid="composer-capture-fields"
          >
            <CapabilityMediaField
              :projects="platformStore.projects"
              :resolve-asset="resolvePickedImage"
              v-for="field in composerCaptureFields"
              :key="`${captureContextKey}:${field.key}`"
              composer
              capture-input
              :capture-scope="captureContextKey"
              :accent="application?.color ?? '#b91c32'"
              :assets="availableInputAssets"
              :field="field"
              :live-capture="
                (file, session) => runLiveCapture(field, file, session)
              "
              :project-id="platformStore.currentProjectId"
              :refresh-rate="captureRefreshRate()"
              :selected-asset-id="
                field.assetIndex === undefined
                  ? undefined
                  : selectedAssets[field.assetIndex]
              "
              :stop-live-capture="stopLiveCapture"
              @editor-closed="inputEditorClosed(field)"
              @select="
                selectAsset(field, $event).then(() => queueInputEditor(field))
              "
              @upload="uploadMedia(field, $event)"
            >
              <template #capture-switch>
                <button
                  v-if="field.type !== 'capture'"
                  class="composer-capture-switch"
                  type="button"
                  @click="liveInputFieldKey = ''"
                >
                  切换为图片
                </button>
              </template>
            </CapabilityMediaField>
          </section>
          <section
            v-if="composerSlots.length"
            class="composer-media-tray"
            :class="{ 'composer-media-tray--camera': multiCamera }"
            data-testid="composer-media-tray"
          >
            <div
              class="composer-input-assets"
              data-testid="composer-input-assets"
            >
              <div
                v-for="item in composerSlots"
                :key="item.field.key"
                class="composer-slot-card"
              >
                <div class="composer-slot-entries">
                  <article v-if="item.asset" class="composer-input-asset">
                    <span class="composer-input-number">
                      {{
                        localEdit
                          ? item.field.label
                          : `图片${(item.field.assetIndex ?? 0) + 1}`
                      }}
                    </span>
                    <button
                      :aria-label="`${composerInputEditorLabel(item.field)}：${item.asset.name}`"
                      class="composer-input-asset__preview"
                      :title="`点击进入${composerInputEditorLabel(item.field)}`"
                      type="button"
                      @click="openComposerInputEditor(item.field)"
                    >
                      <img
                        v-if="composerPreviewUrls[item.asset.id]"
                        :alt="item.asset.name"
                        :src="composerPreviewUrls[item.asset.id]"
                      />
                      <IconifyIcon v-else :icon="assetTypeIcons.image" />
                    </button>
                    <div class="composer-input-asset__move-actions">
                      <button
                        v-if="!localEdit"
                        :aria-label="`左移${item.asset.name}`"
                        :disabled="composerInputPosition(item.field) === 0"
                        title="左移"
                        type="button"
                        @click="moveComposerInput(item.field, -1)"
                      >
                        <IconifyIcon :icon="platformUiIcons.arrowLeft" />
                      </button>
                      <button
                        :aria-label="`编辑${item.asset.name}`"
                        :title="composerInputEditorLabel(item.field)"
                        type="button"
                        @click.stop="openComposerInputEditor(item.field)"
                      >
                        <IconifyIcon
                          :icon="
                            localEdit && item.field.assetIndex === 0
                              ? platformUiIcons.scanLine
                              : item.field.type === 'region'
                                ? platformUiIcons.scanLine
                                : item.field.type === 'mask'
                                  ? platformSemanticIcons.mask
                                  : platformUiIcons.maximize2
                          "
                        />
                      </button>
                      <button
                        v-if="!localEdit"
                        :aria-label="`右移${item.asset.name}`"
                        :disabled="
                          composerInputPosition(item.field) ===
                          composerInputs.length - 1
                        "
                        title="右移"
                        type="button"
                        @click="moveComposerInput(item.field, 1)"
                      >
                        <IconifyIcon :icon="platformUiIcons.arrowRight" />
                      </button>
                    </div>
                    <button
                      :aria-label="`移除${item.asset.name}`"
                      class="composer-input-asset__remove"
                      title="移除"
                      type="button"
                      @click="removeSelectedAsset(item.field)"
                    >
                      <IconifyIcon :icon="platformUiIcons.close" />
                    </button>
                  </article>

                  <Popover
                    :open="
                      composerSourcePickerOpen &&
                      inputSourceFieldKey === item.field.key
                    "
                    placement="topLeft"
                    :trigger="['hover', 'click', 'focus']"
                    @update:open="setComposerSourceOpen(item.field, $event)"
                  >
                    <template #content>
                      <div class="composer-media-source-menu">
                        <button type="button" @click="chooseComposerLocalFiles">
                          <IconifyIcon :icon="platformUiIcons.upload" />
                          <span>
                            <strong>本地上传</strong>
                            <small>从电脑选择图片</small>
                          </span>
                        </button>
                        <button
                          type="button"
                          @click="chooseComposerProjectAssets"
                        >
                          <IconifyIcon :icon="platformSemanticIcons.assets" />
                          <span>
                            <strong>资产选图</strong>
                            <small>选择可用的项目图片</small>
                          </span>
                        </button>
                        <button
                          :aria-label="`窗口截图：${item.field.label}`"
                          class="composer-live-entry"
                          type="button"
                          @click="openLiveInput(item.field)"
                        >
                          <IconifyIcon :icon="platformUiIcons.monitorUp" />
                          <span>
                            <strong>窗口截图</strong>
                            <small>选择窗口并截取画面</small>
                          </span>
                        </button>
                      </div>
                    </template>
                    <button
                      :class="
                        item.asset
                          ? 'composer-input-source-switch'
                          : 'composer-input-slot'
                      "
                      :aria-label="`${item.asset ? '更换' : '添加'}图片${(item.field.assetIndex ?? 0) + 1}：${item.field.label}`"
                      :disabled="composerUploading || composerImportingImage"
                      type="button"
                    >
                      <IconifyIcon
                        v-if="!item.asset"
                        :icon="platformUiIcons.plus"
                      />
                      <span>
                        {{
                          item.asset
                            ? '更换图片'
                            : localEdit
                              ? item.field.label
                              : `添加图片${(item.field.assetIndex ?? 0) + 1}`
                        }}
                      </span>
                    </button>
                  </Popover>
                </div>
              </div>
            </div>
            <span
              v-if="multiCamera"
              class="camera-selection-hint"
              role="status"
            >
              {{ cameraSelectionSummary(parameterValues[cameraViewsKey]) }}
            </span>
          </section>
          <input
            ref="composerFileInputRef"
            accept="image/*"
            hidden
            multiple
            type="file"
            @change="uploadComposerFiles"
          />
          <RegionPromptFields
            v-if="
              localEdit &&
              localDraft.mode !== 'mask' &&
              localMarked &&
              capability?.fields.some((field) => field.key === 'regionPrompts')
            "
            :marks="localDraft[localDraft.mode] ?? ''"
            :value="localDraft.regionPrompts"
            @change="setRegionPrompts($event)"
          />
          <Textarea
            v-if="promptField"
            :auto-size="{ minRows: 2, maxRows: 8 }"
            :value="fieldTextValue(promptField)"
            :maxlength="promptField.maxLength"
            :placeholder="composerPlaceholder"
            data-testid="design-prompt-input"
            @update:value="setFieldValue(promptField, $event)"
            @press-enter="
              !$event.shiftKey && (runCapability(), $event.preventDefault())
            "
          />
          <div v-else-if="!multiCamera" class="composer-no-prompt">
            该应用主要使用图片或结构化参数，请添加素材或打开“更多”完成输入。
          </div>
          <p
            v-if="
              referenceEdit &&
              referenceImageCount &&
              !capability &&
              !capabilityLoading
            "
            class="composer-no-prompt"
            role="status"
          >
            当前图片张数对应的工作流暂不可用
          </p>
          <div v-if="localEdit && selectedAssets[0]" class="local-edit-status">
            {{
              localEditTools.find((tool) => tool.mode === localDraft.mode)
                ?.label
            }}
            · {{ localMarked ? '已保存区域' : '待保存区域' }}
            <Button size="small" type="link" @click="openLocalEditor()">
              编辑区域
            </Button>
            <span v-if="!capability && !capabilityLoading">
              当前工具对应的工作流暂不可用
            </span>
          </div>
          <div
            v-if="draftSaveStatus.initialized"
            class="draft-save-state"
            role="status"
            aria-live="polite"
          >
            <span>
              {{
                draftSaveStatus.saving
                  ? '正在保存草稿…'
                  : draftSaveStatus.error
                    ? `草稿未保存：${draftSaveStatus.error}`
                    : draftSaveStatus.dirty
                      ? '草稿待保存'
                      : '草稿已保存'
              }}
            </span>
            <Button
              v-if="draftSaveStatus.error"
              :loading="draftSaveStatus.saving"
              type="link"
              size="small"
              @click="retryDraftSave"
            >
              重试保存
            </Button>
          </div>
          <div class="composer-bottom">
            <div class="composer-toolbar">
              <Popover
                v-model:open="generationMenuOpen"
                placement="topLeft"
                trigger="click"
              >
                <template #content>
                  <div class="design-generation-menu" aria-label="生成类别列表">
                    <button
                      v-for="category in designGenerationCategories"
                      :key="category.key"
                      :data-generation-category="category.key"
                      :aria-pressed="category.key === generationCategory"
                      type="button"
                      @click="chooseGenerationCategory(category.key)"
                    >
                      <IconifyIcon :icon="category.icon" />
                      <span>{{ category.label }}</span>
                      <IconifyIcon
                        v-if="category.key === generationCategory"
                        :icon="platformUiIcons.check"
                      />
                    </button>
                  </div>
                </template>
                <button
                  class="design-function-trigger design-generation-trigger"
                  data-testid="active-design-category"
                  :data-generation-category="generationCategory"
                  aria-label="切换生成类别"
                  type="button"
                >
                  <IconifyIcon :icon="activeGenerationCategory.icon" />
                  <span>{{ activeGenerationCategory.label }}</span>
                  <IconifyIcon :icon="platformUiIcons.chevronDown" />
                </button>
              </Popover>
              <Popover
                v-if="generationCategory === 'image'"
                v-model:open="functionMenuOpen"
                placement="topLeft"
                trigger="click"
              >
                <template #content>
                  <div class="design-function-menu" aria-label="工作流功能列表">
                    <Input
                      v-model:value="appSearch"
                      placeholder="搜索功能"
                      allow-clear
                    />
                    <div class="design-function-options">
                      <button
                        v-for="item in availableApplications"
                        :key="item.key"
                        :data-app-key="item.key"
                        :aria-pressed="item.key === selectedAppKey"
                        type="button"
                        @click="
                          cancelResultFlow();
                          chooseApplication(item.key);
                        "
                      >
                        <IconifyIcon :icon="item.icon" />
                        <span>{{ item.name || item.shortName }}</span>
                        <IconifyIcon
                          v-if="item.key === selectedAppKey"
                          :icon="platformUiIcons.check"
                        />
                      </button>
                      <small v-if="!availableApplications.length">
                        暂无可用功能
                      </small>
                    </div>
                  </div>
                </template>
                <button
                  class="design-function-trigger"
                  data-testid="active-design-application"
                  aria-label="切换功能"
                  type="button"
                >
                  <IconifyIcon
                    :icon="application?.icon ?? platformUiIcons.imagePlus"
                  />
                  <span>
                    {{
                      application?.name || application?.shortName || '文生图'
                    }}
                  </span>
                  <IconifyIcon :icon="platformUiIcons.chevronDown" />
                </button>
              </Popover>
              <div class="parameter-chips">
                <div class="parameter-chips__scroll">
                  <DesignQuickField
                    :camera-preview-url="cameraPreviewUrl"
                    v-for="field in compactDisplayFields"
                    :key="field.key"
                    :field="cameraCountField(field, parameterValues)"
                    :value="parameterValues[field.key]"
                    :generation-count="parameterValues.generationCount"
                    :parameters="taskParameters()"
                    @change="setQuickFieldValue(field, $event)"
                  />
                  <DesignImageSize
                    v-if="sizeChipVisible && dimensionFields"
                    :key="`${selectedAppKey}-${activeConversationId}-${draftMode}-${sizeRevision}`"
                    :width="imageSize.width"
                    :height="imageSize.height"
                    :width-field="dimensionFields.width"
                    :height-field="dimensionFields.height"
                    @change="applyImageSize"
                  />
                  <button
                    v-if="additionalMediaFields.length"
                    class="composer-media-summary"
                    type="button"
                    @click="openMediaPicker"
                  >
                    <IconifyIcon :icon="platformUiIcons.paperclip" />
                    素材
                    <strong>
                      {{ selectedAssetIds.length }}/{{ mediaFields.length }}
                    </strong>
                  </button>
                  <DesignPromptTemplatePopover
                    v-if="!multiCamera"
                    :mode="promptTemplateMode"
                    :context="promptTemplateContext"
                    :scope-key="captureContextKey"
                    :current-prompt="
                      String(
                        promptField
                          ? (parameterValues[promptField.key] ?? '')
                          : '',
                      )
                    "
                    @apply="applyPromptTemplate"
                    @size-change="applyImageSize"
                  />
                </div>
                <button
                  class="composer-more-button"
                  data-testid="open-design-parameters"
                  type="button"
                  :disabled="!capability || capabilityLoading"
                  @click="parameterDrawerOpen = true"
                >
                  <IconifyIcon :icon="platformUiIcons.slidersHorizontal" />
                  更多
                </button>
              </div>
            </div>
            <Button
              :aria-busy="
                submitting || activeJob?.status === 'cancelling' || undefined
              "
              :aria-label="
                submitting
                  ? '正在发送'
                  : activeJob?.status === 'cancelling'
                    ? '正在停止生成'
                    : activeJob
                      ? '停止生成'
                      : '发送'
              "
              class="composer-submit"
              :class="{
                'composer-submit--busy':
                  submitting || activeJob?.status === 'cancelling',
                'composer-submit--stop': activeJob,
              }"
              :disabled="
                !activeConversationId ||
                submitting ||
                activeJob?.status === 'cancelling' ||
                (!activeJob &&
                  effectiveApplicationKey === 'camera-control-multi' &&
                  !cameraViewValues(parameterValues[cameraViewsKey]).some(
                    ({ enabled }) => enabled,
                  )) ||
                composerImportingImage ||
                composerUploading ||
                (referenceEdit &&
                  !activeJob &&
                  (capabilityLoading || !referenceImageCount || !capability))
              "
              shape="circle"
              type="primary"
              @click="activeJob ? cancelActiveJob() : runCapability()"
            >
              <span class="composer-submit__stage" aria-hidden="true">
                <Transition name="composer-submit-glyph">
                  <span
                    v-if="submitting || activeJob?.status === 'cancelling'"
                    key="busy"
                    class="composer-submit__glyph"
                  >
                    <span class="composer-submit__spinner"></span>
                  </span>
                  <span
                    v-else-if="activeJob"
                    key="stop"
                    class="composer-submit__glyph"
                  >
                    <span class="composer-stop-mark"></span>
                  </span>
                  <span v-else key="send" class="composer-submit__glyph">
                    <IconifyIcon
                      class="composer-send-mark"
                      :icon="platformUiIcons.send"
                    />
                  </span>
                </Transition>
              </span>
            </Button>
          </div>
        </div>
        <nav aria-label="设计业务模式" class="design-mode-switcher">
          <button
            v-for="mode in designModes"
            :key="mode.key"
            :class="{
              active: mode.key === selectedModeKey,
              unavailable: !modeAvailability[mode.key],
            }"
            :data-unavailable="!modeAvailability[mode.key] || undefined"
            :aria-pressed="mode.key === selectedModeKey"
            :style="{
              backgroundImage: `linear-gradient(90deg, rgba(8, 17, 23, 0.96) 0%, rgba(8, 17, 23, 0.82) 48%, rgba(8, 17, 23, 0.18) 100%), url(${mode.backgroundImage})`,
            }"
            :title="
              modeAvailability[mode.key]
                ? mode.description
                : `${mode.label}执行服务待接入`
            "
            type="button"
            @click="chooseDesignMode(mode.key)"
          >
            <span class="design-mode-switcher__label">
              {{ mode.label }}
              <IconifyIcon
                :icon="
                  mode.key === selectedModeKey
                    ? platformUiIcons.circleCheck
                    : platformUiIcons.chevronRight
                "
              />
            </span>
            <small v-if="!modeAvailability[mode.key]">待接入</small>
          </button>
        </nav>
      </footer>
    </section>

    <Modal
      v-model:open="mediaPickerOpen"
      :footer="null"
      title="添加输入素材"
      width="min(780px, 94vw)"
    >
      <p class="media-picker-description">
        上传新素材、从当前项目资产中选择，或加载 Markdown
        文本；所选内容会立即显示在发送框中。
      </p>
      <button
        v-if="promptField"
        class="markdown-asset-entry"
        data-testid="open-markdown-asset-picker-from-media"
        type="button"
        @click="markdownPickerOpen = true"
      >
        <IconifyIcon :icon="assetTypeIcons.document" />
        <span>
          <strong>从资产加载 Markdown 文本</strong>
          <small>只提取 .md 文件中的文字，不加载文档内图片</small>
        </span>
        <em>{{ markdownAssets.length }} 个可用</em>
      </button>
      <div class="media-picker-fields">
        <CapabilityMediaField
          :projects="platformStore.projects"
          :resolve-asset="resolvePickedImage"
          v-for="field in referenceEdit
            ? additionalMediaFields.slice(0, referenceImageCount + 1)
            : additionalMediaFields"
          :key="`${captureContextKey}:${field.key}`"
          accent="#c51f3a"
          :assets="availableInputAssets"
          :field="field"
          :open-editor-request="
            field.key === mediaEditorFieldKey ? mediaEditorRequest : 0
          "
          :project-id="platformStore.currentProjectId"
          :refresh-rate="captureRefreshRate()"
          :save-mask="(file) => saveInputMask(field, file)"
          :selected-asset-id="
            field.assetIndex === undefined
              ? undefined
              : selectedAssets[field.assetIndex]
          "
          :value="parameterValues[field.key]"
          @editor-closed="inputEditorClosed(field)"
          @select="
            selectAsset(field, $event).then(() => queueInputEditor(field))
          "
          @update:value="setFieldValue(field, $event)"
          @upload="uploadMedia(field, $event)"
        />
      </div>
      <div class="media-picker-footer">
        <Button type="primary" @click="mediaPickerOpen = false">完成</Button>
      </div>
    </Modal>

    <LocalImageEditor
      v-if="localEditor"
      :asset-id="localEditor.assetId"
      :asset-name="localEditor.assetName"
      :base-url="localEditor.baseUrl"
      :draft="localDraft"
      :enabled-tools="localEnabledTools"
      :mask-url="localEditor.maskUrl"
      :mode="localEditor.mode"
      :save-mask="saveLocalMask"
      @close="closeLocalEditor"
      @save-region="saveLocalRegion"
    />

    <AssetPickerModal
      :accepted-kinds="['text']"
      :assets="markdownAssets"
      :open="markdownPickerOpen"
      :project-id="platformStore.currentProjectId"
      @select="loadMarkdownAsset"
      @update:open="markdownPickerOpen = $event"
    />

    <AssetPickerModal
      :accepted-kinds="['image']"
      :assets="platformStore.currentAssets"
      multiple
      :open="composerAssetPickerOpen"
      :projects="platformStore.projects"
      :resolve-asset="resolvePickedImage"
      :project-id="platformStore.currentProjectId"
      :selected-asset-ids="[]"
      @select-multiple="addComposerAssetIds"
      @update:open="composerAssetPickerOpen = $event"
    />

    <Drawer
      v-model:open="parameterDrawerOpen"
      :title="`${application?.name ?? '应用'} · 参数与输入`"
      class="design-parameter-drawer"
      placement="right"
      width="min(520px, 94vw)"
    >
      <Spin :spinning="capabilityLoading">
        <div v-if="promptField" class="drawer-section">
          <h3>文本素材</h3>
          <button
            class="markdown-asset-entry"
            data-testid="open-markdown-asset-picker"
            type="button"
            @click="markdownPickerOpen = true"
          >
            <IconifyIcon :icon="assetTypeIcons.document" />
            <span>
              <strong>从资产加载 Markdown 文本</strong>
              <small>只提取文字并追加到当前编辑框</small>
            </span>
            <em>{{ markdownAssets.length }} 个可用</em>
          </button>
        </div>
        <div v-if="composerCaptureFields.length" class="drawer-section">
          <p>请在主输入框共享窗口、选择区域并捕获当前帧。</p>
        </div>
        <div class="drawer-section" v-if="additionalMediaFields.length">
          <h3>输入内容</h3>
          <CapabilityMediaField
            :projects="platformStore.projects"
            :resolve-asset="resolvePickedImage"
            v-for="field in additionalMediaFields"
            :key="field.key"
            :accent="application?.color ?? '#b91c32'"
            :assets="availableInputAssets"
            :field="field"
            :project-id="platformStore.currentProjectId"
            :refresh-rate="captureRefreshRate()"
            :save-mask="(file) => saveInputMask(field, file)"
            :selected-asset-id="
              field.assetIndex === undefined
                ? undefined
                : selectedAssets[field.assetIndex]
            "
            :value="parameterValues[field.key]"
            @editor-closed="inputEditorClosed(field)"
            @select="
              selectAsset(field, $event).then(() => queueInputEditor(field))
            "
            @update:value="setFieldValue(field, $event)"
            @upload="uploadMedia(field, $event)"
          />
        </div>
        <div v-if="cameraFields.length" class="drawer-section">
          <h3>镜头控制</h3>
          <CameraAngleControl
            :accent="application?.color ?? '#b91c32'"
            :fields="cameraFields"
            :preview-url="cameraPreviewUrl"
            :values="parameterValues"
            @update="setFieldNumberValue"
          />
        </div>
        <div class="drawer-section">
          <h3>应用参数</h3>
          <div
            v-for="field in scalarFields"
            :key="field.key"
            class="drawer-field"
          >
            <span>
              {{ field.label }}
              <i v-if="field.required">必填</i>
              <em v-if="field.advanced">高级</em>
            </span>
            <small v-if="field.help">{{ field.help }}</small>
            <WorkflowLoraPicker
              v-if="field.loraCapabilityCode"
              :code="field.loraCapabilityCode"
              :value="parameterValues[field.key]"
              :parameters="taskParameters()"
              @change="setFieldValue(field, $event)"
            />
            <Textarea
              v-else-if="field.type === 'textarea'"
              :value="fieldTextValue(field)"
              :maxlength="field.maxLength"
              :placeholder="field.placeholder"
              :rows="4"
              @update:value="setFieldValue(field, $event)"
            />
            <RegionPromptFields
              v-else-if="field.key === 'regionPrompts'"
              :marks="String(parameterValues.regionMarks ?? '')"
              :value="parameterValues[field.key]"
              @change="setFieldValue(field, $event)"
            />
            <Textarea
              v-else-if="field.type === 'json' && field.key !== cameraViewsKey"
              :value="fieldJsonValue(field)"
              :rows="5"
              @update:value="setFieldValue(field, $event)"
            />
            <CameraViewPicker
              v-else-if="field.key === cameraViewsKey"
              :preview-url="cameraPreviewUrl"
              :defaults="field.defaultValue"
              :value="parameterValues[field.key]"
              :count="parameterValues.generationCount"
              @change="setFieldValue(field, $event)"
            />
            <Input
              v-else-if="field.type === 'text'"
              :value="fieldTextValue(field)"
              :maxlength="field.maxLength"
              :placeholder="field.placeholder"
              @update:value="setFieldValue(field, $event)"
            />
            <InputNumber
              v-else-if="field.type === 'number'"
              :aria-label="field.label"
              :max="field.max"
              :min="cameraCountField(field, parameterValues).min"
              :precision="field.integer ? 0 : undefined"
              :step="field.step"
              :value="fieldNumberValue(field)"
              class="w-full"
              @update:value="setFieldNumberValue(field, $event)"
            />
            <Select
              v-else-if="field.type === 'select'"
              :options="field.options"
              :value="fieldTextValue(field)"
              class="w-full"
              @update:value="setFieldValue(field, $event)"
            />
            <Switch
              v-else
              :checked="fieldBooleanValue(field)"
              @update:checked="setFieldValue(field, $event)"
            />
          </div>
        </div>
      </Spin>
      <template #extra>
        <Button type="primary" @click="parameterDrawerOpen = false">
          完成
        </Button>
      </template>
    </Drawer>

    <Modal
      v-model:open="renameOpen"
      ok-text="保存"
      title="重命名设计会话"
      @ok="renameConversation"
    >
      <Input
        v-model:value="renameTitle"
        :maxlength="120"
        @press-enter="renameConversation"
      />
    </Modal>

    <AssetSaveModal
      :asset-id="saveOutputTarget?.assetId"
      :job-id="saveOutputJob?.id"
      @close="saveOutputTarget = undefined"
    />

    <Modal
      :open="Boolean(baseEditHistory)"
      :footer="null"
      :mask-closable="!baseEditContinuing"
      :closable="!baseEditContinuing"
      :keyboard="!baseEditContinuing"
      title="继续编辑历史任务"
      @cancel="cancelResultFlow"
    >
      <p class="continue-description">
        选择编辑方式后，系统会填入可用图片和历史提示词。确认输入后发送。
      </p>
      <div class="flex flex-wrap gap-2">
        <Button
          v-for="option in baseEditOptions"
          :key="option.key"
          :disabled="!option.mode || Boolean(baseEditContinuing)"
          :loading="baseEditContinuing === option.key"
          :title="option.mode?.label ?? '管理员尚未在设计模块启用此功能'"
          @click="continueBaseEdit(option)"
        >
          {{ option.label }}
        </Button>
      </div>
    </Modal>

    <Modal
      v-model:open="continueOpen"
      @cancel="cancelResultFlow"
      :confirm-loading="continueSubmitting"
      :ok-button-props="{ disabled: continueAssetIndex === undefined }"
      ok-text="继续编辑"
      title="在本会话中继续编辑"
      @ok="continueDesign"
    >
      <p class="continue-description">
        图片直接填入本会话所选功能，不会自动加入资产中心，也无需下载和重新上传。本人其他会话中的图片经权限校验并建立引用后可继续编辑；跨用户共享需主动加入资产中心。
      </p>
      <Select
        v-model:value="continueAppKey"
        :options="continueDestinations"
        class="w-full"
        placeholder="选择下一步应用"
      />
      <Select
        v-model:value="continueAssetIndex"
        :options="continueInputOptions"
        class="mt-3 w-full"
        placeholder="选择目标输入位"
      />
    </Modal>

    <Modal
      v-model:open="cmfMultiImageOpen"
      @cancel="cancelResultFlow"
      :footer="null"
      :title="
        cmfMultiImageDesignMode === 'cabin' ? '部件/材质融合' : '多图融合'
      "
      width="min(720px, 94vw)"
    >
      <div
        v-if="cmfMultiImageMode === 'choose'"
        class="cmf-action-choices"
        data-testid="cmf-multi-image-methods"
      >
        <button type="button" @click="transferCmfMultiImageToComposer">
          <IconifyIcon :icon="platformUiIcons.panelBottomOpen" />
          <span>
            <strong>转入下方编辑框</strong>
            <small>将当前图片用作底图，可直接编辑或补充参考图</small>
          </span>
          <IconifyIcon :icon="platformUiIcons.arrowRight" />
        </button>
        <button
          v-if="
            availableApplicationKeysForMode(cmfMultiImageDesignMode).includes(
              'multi-image-edit',
            )
          "
          type="button"
          @click="cmfMultiImageMode = 'dialog'"
        >
          <IconifyIcon :icon="platformSemanticIcons.workbench" />
          <span>
            <strong>在弹窗中完成</strong>
            <small>
              上传 1 至 4 张参考图并填写提示词，确认后直接进入生成流程
            </small>
          </span>
          <IconifyIcon :icon="platformUiIcons.arrowRight" />
        </button>
      </div>
      <div v-else class="cmf-multi-dialog">
        <p class="continue-description">
          当前生成图将作为基础图。请再上传 1 至 4
          张参考图，并描述要保留、融合或替换的内容。
        </p>
        <label class="cmf-file-picker">
          <input
            accept="image/*"
            multiple
            type="file"
            @change="selectCmfMultiImageFiles"
          />
          <IconifyIcon :icon="platformUiIcons.images" />
          <span>
            <strong>上传 1 至 4 张参考图</strong>
            <small>已选择 {{ cmfMultiImageFiles.length }}/4 张</small>
          </span>
        </label>
        <div v-if="cmfMultiImageFiles.length" class="cmf-file-list">
          <span
            v-for="file in cmfMultiImageFiles"
            :key="`${file.name}:${file.size}`"
          >
            <IconifyIcon :icon="assetTypeIcons.image" />
            {{ file.name }}
          </span>
        </div>
        <Textarea
          v-model:value="cmfMultiImagePrompt"
          :auto-size="{ minRows: 4, maxRows: 8 }"
          :maxlength="6000"
          placeholder="分别描述每张图的用途、目标纹样、色彩与材质效果……"
        />
        <div class="flex flex-wrap items-center gap-2">
          <label for="fusion-generation-count">生成数量</label>
          <Select
            id="fusion-generation-count"
            v-model:value="cmfMultiImageCount"
            :options="imageGenerationCountOptions"
            class="w-24"
          />
        </div>
        <div class="cmf-dialog-actions">
          <Button
            @click="
              cancelResultFlow();
              cmfMultiImageMode = 'choose';
            "
          >
            返回
          </Button>
          <Button
            :disabled="
              !cmfMultiImageFiles.length || !cmfMultiImagePrompt.trim()
            "
            :loading="cmfMultiImageSubmitting"
            type="primary"
            @click="runCmfMultiImageDialog"
          >
            开始融合
          </Button>
        </div>
      </div>
    </Modal>

    <Modal
      v-model:open="cmfUpscaleOpen"
      @cancel="cancelResultFlow"
      :confirm-loading="cmfUpscaleSubmitting"
      ok-text="开始放大"
      title="图像放大"
      @ok="runCmfUpscale"
    >
      <p class="continue-description">当前图片会作为原始图像。</p>
      <div class="flex flex-wrap items-center gap-2">
        <label for="upscale-factor">放大倍率</label>
        <Select
          id="upscale-factor"
          v-model:value="cmfUpscaleFactor"
          :options="[
            { label: '2 倍', value: 2 },
            { label: '4 倍（推荐）', value: 4 },
            { label: '8 倍', value: 8 },
          ]"
          class="w-32"
        />
        <label for="upscale-generation-count">生成数量</label>
        <Select
          id="upscale-generation-count"
          v-model:value="cmfUpscaleCount"
          :options="imageGenerationCountOptions"
          class="w-24"
        />
      </div>
    </Modal>

    <Modal
      v-model:open="multiAngleOpen"
      @cancel="cancelResultFlow"
      :footer="null"
      title="多角度生成"
      width="min(720px, 94vw)"
    >
      <div v-if="multiAngleMode === 'choose'" class="cmf-action-choices">
        <button type="button" @click="transferMultiAngleToComposer">
          <IconifyIcon :icon="platformUiIcons.panelBottomOpen" />
          <span>
            <strong>转入下方编辑框</strong>
            <small>使用当前图片作为源图，检查参数后再发送</small>
          </span>
          <IconifyIcon :icon="platformUiIcons.arrowRight" />
        </button>
        <button type="button" @click="multiAngleMode = 'dialog'">
          <IconifyIcon :icon="platformSemanticIcons.workbench" />
          <span>
            <strong>在弹窗中完成</strong>
            <small>直接使用当前图片，或上传另一张图片替换后生成</small>
          </span>
          <IconifyIcon :icon="platformUiIcons.arrowRight" />
        </button>
      </div>
      <div v-else class="cmf-multi-dialog">
        <p class="continue-description">
          多角度工作流只接收一张源图。未上传替换图时，将使用当前生成结果。
        </p>
        <label class="cmf-file-picker">
          <input accept="image/*" type="file" @change="selectMultiAngleFile" />
          <IconifyIcon :icon="platformUiIcons.imageUp" />
          <span>
            <strong>可选：替换源图</strong>
            <small>{{ multiAngleFile?.name ?? '当前使用生成结果' }}</small>
          </span>
        </label>
        <div class="flex flex-wrap items-center gap-2">
          <label for="multi-angle-generation-count">生成数量</label>
          <CameraViewPicker
            :value="multiAngleViews"
            :preview-url="multiAnglePreview"
            :defaults="multiAngleDefaults"
            :count="multiAngleCount"
            @change="setMultiAngleViews"
          />
          <Select
            id="multi-angle-generation-count"
            v-model:value="multiAngleCount"
            :options="
              imageGenerationCountOptions.filter(
                ({ value }) =>
                  value >=
                  cameraViewValues(multiAngleViews).filter(
                    ({ enabled }) => enabled,
                  ).length,
              )
            "
            class="w-24"
          />
        </div>
        <div class="cmf-dialog-actions">
          <Button
            @click="
              cancelResultFlow();
              multiAngleMode = 'choose';
            "
          >
            返回
          </Button>
          <Button
            :loading="multiAngleSubmitting || multiAngleLoading"
            :disabled="
              multiAngleLoading ||
              !cameraViewValues(multiAngleViews).some(({ enabled }) => enabled)
            "
            type="primary"
            @click="runMultiAngleDialog"
          >
            开始生成
          </Button>
        </div>
      </div>
    </Modal>

    <Modal
      v-model:open="threeDOpen"
      @cancel="cancelResultFlow"
      :footer="null"
      title="三维生成"
      width="min(720px, 94vw)"
    >
      <div v-if="threeDMode === 'choose'" class="cmf-action-choices">
        <button type="button" @click="transferThreeDToComposer">
          <IconifyIcon :icon="platformUiIcons.panelBottomOpen" />
          <span>
            <strong>转入下方编辑框</strong>
            <small>将当前图片作为前视图，再自行补充后、左、右视图</small>
          </span>
          <IconifyIcon :icon="platformUiIcons.arrowRight" />
        </button>
        <button type="button" @click="threeDMode = 'dialog'">
          <IconifyIcon :icon="platformSemanticIcons.workbench" />
          <span>
            <strong>在弹窗中完成</strong>
            <small>补充三张视图，确认后直接进入三维生成流程</small>
          </span>
          <IconifyIcon :icon="platformUiIcons.arrowRight" />
        </button>
      </div>
      <div v-else class="cmf-multi-dialog">
        <p class="continue-description">
          当前图片作为前视图。请按后视图、左视图、右视图的顺序上传三张图片。
        </p>
        <label class="cmf-file-picker">
          <input
            accept="image/*"
            multiple
            type="file"
            @change="selectThreeDFiles"
          />
          <IconifyIcon :icon="assetTypeIcons.model3d" />
          <span>
            <strong>上传后、左、右三张视图</strong>
            <small>已选择 {{ threeDFiles.length }}/3 张</small>
          </span>
        </label>
        <div v-if="threeDFiles.length" class="cmf-file-list">
          <span
            v-for="(file, index) in threeDFiles"
            :key="`${file.name}:${file.size}`"
          >
            <IconifyIcon :icon="assetTypeIcons.image" />
            {{ ['后视图', '左视图', '右视图'][index] }}：{{ file.name }}
          </span>
        </div>
        <div class="cmf-dialog-actions">
          <Button
            @click="
              cancelResultFlow();
              threeDMode = 'choose';
            "
          >
            返回
          </Button>
          <Button
            :disabled="threeDFiles.length !== 3"
            :loading="threeDSubmitting"
            type="primary"
            @click="runThreeDDialog"
          >
            开始生成
          </Button>
        </div>
      </div>
    </Modal>

    <ComfyMaskEditor
      v-if="maskEditSourceAssetId"
      v-model:open="outputMaskEditorOpen"
      :on-save="saveOutputMask"
      :src="outputMaskSource"
      :title="outputMaskTitle"
    />
  </main>
</template>

<style scoped>
.draft-save-state {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 12px;
  color: var(--rail-theme-secondary, #68737e);
}

.local-edit-status {
  display: flex;
  gap: 6px;
  align-items: center;
  min-height: 28px;
  font-size: 12px;
  color: var(--rail-theme-secondary, #68737e);
}

.composer-slot-card {
  flex: 0 0 80px;
  width: 80px;
  min-width: 0;
}

.composer-slot-entries {
  position: relative;
  display: flex;
  align-items: center;
}

.composer-input-slot {
  display: flex;
  flex: 0 0 80px;
  flex-direction: column;
  gap: 6px;
  align-items: center;
  justify-content: center;
  width: 80px;
  height: 80px;
  padding: 5px;
  font-size: 12px;
  color: var(--rail-theme-secondary, #655c60);
  background: var(--rail-theme-surface, #faf7f8);
  border: 1px dashed var(--rail-theme-border, #d8cbd0);
  border-radius: 10px;
}

.composer-input-slot:hover {
  color: var(--app-accent, #c51f3a);
  border-color: currentcolor;
}

.composer-input-slot svg {
  width: 22px;
  height: 22px;
}

.composer-input-number {
  position: absolute;
  top: 3px;
  left: 3px;
  z-index: 1;
  padding: 1px 4px;
  font-size: 10px;
  color: #fff;
  pointer-events: none;
  background: rgb(18 25 30 / 76%);
  border-radius: 4px;
}

.composer-input-source-switch {
  position: absolute;
  right: 3px;
  bottom: 3px;
  z-index: 3;
  padding: 2px 5px;
  font-size: 10px;
  color: #fff;
  background: rgb(18 25 30 / 76%);
  border: 0;
  border-radius: 4px;
}

.composer-capture-switch {
  flex-shrink: 0;
  padding: 3px 0;
  font-size: 12px;
  color: var(--app-accent, #c51f3a);
  background: transparent;
  border: 0;
}

.design-page {
  --design-border: var(--rail-theme-border, #e3e6e8);
  --design-content-width: 1120px;
  --design-muted: var(--rail-theme-secondary, #68747d);

  display: grid;
  grid-template-columns: 250px minmax(0, 1fr);
  height: calc(100vh - 106px);
  min-height: 640px;
  overflow: hidden;
  color: var(--rail-theme-text, #172027);
  background: var(--rail-theme-surface, #f5f6f7);
}

.conversation-sidebar {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 20px 14px;
  background: var(--rail-theme-surface, #fff);
  border-right: 1px solid var(--design-border);
}

.conversation-brand {
  padding: 0 5px 18px;
}

.conversation-brand span {
  font:
    700 11px/1.2 'IBM Plex Mono',
    monospace;
  color: var(--rail-red);
  letter-spacing: 0.16em;
}

.conversation-brand h1 {
  margin: 4px 0 2px;
  font-size: 23px;
  font-weight: 760;
}

.conversation-brand p,
.conversation-list-heading {
  margin: 0;
  font-size: 12px;
  color: var(--design-muted);
}

.conversation-list-heading {
  padding: 22px 7px 8px;
  font-weight: 700;
}

.conversation-list {
  display: grid;
  gap: 4px;
  overflow-y: auto;
}

.conversation-item {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 0;
  align-items: center;
  width: 100%;
  padding: 9px 8px;
  color: inherit;
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 10px;
}

.conversation-item:hover,
.conversation-item.active {
  background: var(--rail-theme-surface, #f3f4f5);
}

.conversation-item.active {
  box-shadow: inset 3px 0 #bd1934;
}

.conversation-item__body {
  display: grid;
  min-width: 0;
}

.conversation-item__body strong {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 13px;
  white-space: nowrap;
}

.conversation-item__body small {
  font-size: 11px;
  color: var(--design-muted);
}

.conversation-item__tail {
  display: flex;
  gap: 4px;
  align-items: center;
  justify-content: flex-end;
  min-width: 0;
}

.conversation-item__tail > i {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  margin-left: 8px;
  background: #2f9e62;
  border-radius: 50%;
  box-shadow: 0 0 0 4px rgb(47 158 98 / 12%);
}

.conversation-actions {
  display: none;
  flex: 0 0 auto;
  gap: 2px;
  margin-left: 8px;
}

.conversation-item:hover .conversation-actions,
.conversation-item:focus-within .conversation-actions {
  display: flex;
}

.conversation-actions button {
  display: grid;
  place-items: center;
  width: 25px;
  height: 25px;
  color: var(--design-muted);
  cursor: pointer;
  background: var(--rail-theme-surface, #fff);
  border: 1px solid var(--design-border);
  border-radius: 7px;
}

.design-thread {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  min-width: 0;
  overflow: hidden;
}

.thread-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 60px;
  padding: 10px 24px;
  background: rgb(255 255 255 / 94%);
  border-bottom: 1px solid var(--design-border);
}

.thread-header > div:first-child {
  display: grid;
  text-align: center;
}

.thread-header strong {
  font-size: 15px;
}

.thread-header span,
.thread-status {
  font-size: 12px;
  color: var(--design-muted);
}

.thread-status {
  display: flex;
  gap: 7px;
  align-items: center;
}

.thread-status i {
  width: 8px;
  height: 8px;
  background: var(--rail-theme-surface, #91a09a);
  border-radius: 50%;
}

.thread-status i.running {
  background: #2f9e62;
  animation: design-pulse 1.2s ease-in-out infinite;
}

.thread-scroll {
  padding: 24px clamp(18px, 5vw, 72px);
  overflow-y: auto;
}

.thread-timeline {
  display: grid;
  gap: 18px;
  max-width: var(--design-content-width);
  margin: 0 auto;
}

.thread-welcome {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  max-width: 620px;
  margin: auto;
  text-align: center;
}

.thread-welcome h2 {
  margin: 0 0 12px;
  font-size: clamp(20px, 2vw, 24px);
  font-weight: 500;
}

.thread-welcome p {
  margin: 0;
  font-size: 14px;
  line-height: 1.8;
  color: var(--design-muted);
}

.design-composer {
  padding: 0 clamp(18px, 5vw, 72px) 20px;
  background: linear-gradient(
    transparent,
    var(--rail-theme-surface, #f5f6f7) 24%
  );
}

.composer-toolbar,
.composer-application-shortcuts,
.parameter-chips {
  display: flex;
  align-items: center;
  min-width: 0;
}

.composer-application-shortcuts,
.parameter-chips {
  gap: 2px;
  overflow-x: auto;
}

.composer-application-shortcuts button,
.parameter-chips button,
.selected-application-chip button {
  display: inline-flex;
  flex: 0 0 auto;
  gap: 5px;
  align-items: center;
  justify-content: center;
  min-height: 30px;
  padding: 4px 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--rail-theme-text, #17191c);
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 6px;
}

.composer-box {
  width: 100%;
  max-width: var(--design-content-width);
  padding: 12px 14px;
  margin: 0 auto;
  background: var(--rail-theme-surface, #fff);
  border: 1px solid
    color-mix(in srgb, var(--app-accent) 35%, var(--design-border));
  border-radius: 20px;
  box-shadow: 0 14px 42px rgb(29 38 44 / 10%);
}

.composer-title,
.composer-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.composer-title > span {
  display: flex;
  gap: 7px;
  align-items: center;
  font-size: 13px;
  font-weight: 750;
  color: var(--app-accent);
}

.composer-box :deep(textarea.ant-input) {
  padding: 9px 0;
  font-size: 14px;
  line-height: 1.65;
  resize: none;
  border: 0;
  box-shadow: none;
}

.composer-no-prompt {
  padding: 14px 0;
  font-size: 13px;
  color: var(--design-muted);
}

.parameter-chips strong {
  max-width: 86px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--rail-theme-text, #1f2b32);
  white-space: nowrap;
}

.drawer-section + .drawer-section {
  padding-top: 20px;
  margin-top: 20px;
  border-top: 1px solid var(--design-border);
}

.drawer-section h3 {
  margin: 0 0 14px;
  font-size: 15px;
}

.drawer-field {
  display: grid;
  gap: 7px;
  margin-bottom: 16px;
}

.drawer-field > span {
  font-size: 13px;
  font-weight: 700;
}

.drawer-field i,
.drawer-field em {
  padding: 2px 5px;
  margin-left: 5px;
  font-size: 11px;
  font-style: normal;
  color: var(--rail-red);
  background: var(--rail-theme-surface, #fff0f2);
  border-radius: 5px;
}

.drawer-field em {
  color: var(--rail-theme-secondary, #65737d);
  background: var(--rail-theme-surface, #f0f2f3);
}

.drawer-field small,
.continue-description {
  font-size: 12px;
  line-height: 1.6;
  color: var(--design-muted);
}

.cmf-action-choices {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.cmf-action-choices > button {
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr) 20px;
  gap: 10px;
  align-items: center;
  min-height: 112px;
  padding: 16px;
  color: var(--rail-theme-text, #26323a);
  text-align: left;
  cursor: pointer;
  background: var(--rail-theme-surface, #f7f8f9);
  border: 1px solid var(--rail-theme-border, #e2e6e9);
  border-radius: 12px;
}

.cmf-action-choices > button:hover {
  color: var(--rail-theme-accent, #b91c32);
  background: var(--rail-theme-surface, #fff4f5);
  border-color: var(--rail-theme-border, #d8dde3);
}

.cmf-action-choices > button > svg:first-child {
  width: 34px;
  height: 34px;
  padding: 8px;
  background: var(--rail-theme-surface, #fff);
  border-radius: 10px;
}

.cmf-action-choices span {
  display: grid;
  gap: 5px;
}

.cmf-action-choices strong {
  font-size: 14px;
}

.cmf-action-choices small {
  font-size: 12px;
  line-height: 1.55;
  color: var(--rail-theme-secondary, #74808a);
}

.cmf-multi-dialog {
  display: grid;
  gap: 12px;
}

.cmf-file-picker {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 16px;
  cursor: pointer;
  background: var(--rail-theme-surface, #f7f8f9);
  border: 1px dashed var(--rail-theme-border, #cbd2d7);
  border-radius: 10px;
}

.cmf-file-picker input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}

.cmf-file-picker > svg {
  width: 28px;
  height: 28px;
  color: var(--rail-theme-accent, #b91c32);
}

.cmf-file-picker span {
  display: grid;
  gap: 2px;
}

.cmf-file-picker small {
  color: var(--rail-theme-secondary, #74808a);
}

.cmf-file-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cmf-file-list span {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  max-width: 100%;
  padding: 5px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  white-space: nowrap;
  background: var(--rail-theme-surface, #f2f4f5);
  border-radius: 7px;
}

.cmf-dialog-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

@keyframes design-pulse {
  50% {
    opacity: 0.35;
  }
}

@media (max-width: 1500px) {
  .thread-scroll,
  .design-composer {
    padding-right: 18px;
    padding-left: 18px;
  }
}

@media (max-width: 900px) {
  .design-page {
    grid-template-columns: 210px minmax(0, 1fr);
  }

  .thread-scroll,
  .design-composer {
    padding-right: 14px;
    padding-left: 14px;
  }
}

/* 0820 工作区骨架：平台壳层提供功能侧栏与顶部栏，页面内部只承载任务栏和设计区。 */
main.design-page {
  --design-sidebar-width: 248px;

  position: relative;
  grid-template-columns: var(--design-sidebar-width) minmax(0, 1fr);
  width: 100%;
  height: var(--vben-content-height, calc(100dvh - 106px));
  min-height: 0;
  background: var(--rail-theme-surface, #fff);
  transition: grid-template-columns 180ms ease;
}

.design-page .conversation-sidebar {
  width: var(--design-sidebar-width);
  padding: 14px 12px 12px;
  overflow: hidden;
  background: var(--rail-theme-surface, #f7f7f8);
  border-color: var(--rail-theme-border, #e6e6e8);
  transition:
    opacity 140ms ease,
    transform 180ms ease;
}

.design-page.sidebar-collapsed {
  grid-template-columns: 0 minmax(0, 1fr);
}

.design-page.sidebar-collapsed .conversation-sidebar {
  pointer-events: none;
  opacity: 0;
  transform: translateX(-100%);
}

.conversation-sidebar-toggle {
  position: absolute;
  top: 50%;
  left: calc(var(--design-sidebar-width) - 13px);
  z-index: 1010;
  display: grid;
  place-items: center;
  width: 28px;
  height: 48px;
  color: var(--rail-theme-muted, #9da2aa);
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 0 8px 8px 0;
  opacity: 0.62;
  transform: translateY(-50%);
  transition:
    left 180ms ease,
    opacity 140ms ease,
    color 140ms ease,
    background 140ms ease;
}

.conversation-sidebar-toggle:hover {
  color: var(--rail-theme-secondary, #646a73);
  background: rgb(17 24 39 / 5%);
  opacity: 1;
}

.conversation-sidebar-toggle:focus-visible {
  color: var(--rail-theme-secondary, #646a73);
  outline: 2px solid rgb(194 24 54 / 45%);
  outline-offset: -2px;
  background: rgb(17 24 39 / 5%);
  opacity: 1;
}

.conversation-sidebar-toggle svg {
  width: 14px;
  height: 14px;
}

.design-page.sidebar-collapsed .conversation-sidebar-toggle {
  left: 0;
}

.conversation-sidebar__heading {
  display: grid;
  gap: 3px;
  padding: 4px 4px 13px;
}

.conversation-sidebar__heading span {
  font-size: 15px;
  font-weight: 750;
  color: var(--rail-theme-text, #2c3338);
}

.project-select {
  width: 100%;
  margin-bottom: 9px;
}

.conversation-search {
  margin-top: 10px;
}

.conversation-search :deep(.ant-input-affix-wrapper) {
  background: var(--rail-theme-surface, #fff);
  border-color: transparent;
  border-radius: 10px;
  box-shadow: none;
}

.design-page .conversation-list-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px 7px 7px;
}

.design-page .conversation-list {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  padding-right: 2px;
}

.design-page .conversation-item {
  min-height: 52px;
  padding: 7px;
  border-radius: 12px;
}

.design-page .conversation-item:hover,
.design-page .conversation-item.active {
  background: var(--rail-theme-surface, #fff);
}

.design-page .conversation-item.active {
  box-shadow:
    inset 3px 0 #bd1934,
    0 3px 12px rgb(25 31 35 / 5%);
}

.design-page .conversation-item__body strong {
  font-size: 13px;
  font-weight: 650;
}

.conversation-empty {
  padding: 24px 10px;
  font-size: 12px;
  color: var(--design-muted);
  text-align: center;
}

.conversation-sidebar__footer {
  display: grid;
  gap: 8px;
  padding-top: 10px;
  margin-top: auto;
  border-top: 1px solid var(--rail-theme-border, #e6e6e8);
}

.sidebar-user {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) 30px;
  gap: 9px;
  align-items: center;
  padding: 8px;
  background: var(--rail-theme-surface, #fff);
  border-radius: 11px;
}

.sidebar-user__avatar {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  overflow: hidden;
  font-size: 13px;
  font-weight: 700;
  color: #fff;
  background: var(--rail-theme-solid-accent, var(--rail-red));
  border-radius: 50%;
}

.sidebar-user__avatar img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.sidebar-user__avatar b {
  font: inherit;
}

.sidebar-user > div {
  display: grid;
  min-width: 0;
}

.sidebar-user strong,
.sidebar-user small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar-user strong {
  font-size: 12px;
}

.sidebar-user small {
  font-size: var(--rail-font-caption);
  color: var(--design-muted);
}

.sidebar-user button,
.thread-header__actions > button {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  color: var(--design-muted);
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 8px;
}

.design-page .design-thread {
  grid-template-rows: minmax(0, 1fr) auto;
  height: 100%;
  background: var(--rail-theme-surface, #fff);
}

.design-page .thread-scroll {
  min-width: 0;
  min-height: 0;
  padding: 26px 18px 18px;
  scrollbar-gutter: stable;
  background: var(--rail-theme-surface, #fff);
}

.thread-scroll > :deep(.ant-spin-nested-loading),
.thread-scroll > :deep(.ant-spin-nested-loading > .ant-spin-container) {
  min-height: 100%;
}

.design-page .thread-timeline {
  box-sizing: border-box;
  width: 100%;
  max-width: var(--design-content-width);
}

.design-page .thread-welcome {
  box-sizing: border-box;
  width: 100%;
  max-width: 720px;
  min-height: clamp(180px, 35vh, 360px);
  padding: 32px 20px;
}

.design-page .thread-welcome p {
  max-width: 620px;
}

.design-page .design-composer {
  position: relative;
  z-index: 4;
  min-width: 0;
  padding: 10px 18px 18px;
  overflow-y: hidden;
  scrollbar-gutter: stable;
  background: linear-gradient(
    rgb(255 255 255 / 10%),
    var(--rail-theme-surface, #fff) 20%
  );
}

.design-mode-switcher {
  display: grid;
  grid-template-columns: repeat(4, minmax(138px, 1fr));
  gap: 8px;
  width: 100%;
  max-width: var(--design-content-width);
  padding: 8px 0 0;
  margin: 0 auto;
  overflow-x: auto;
  scrollbar-width: none;
}

.design-mode-switcher::-webkit-scrollbar {
  display: none;
}

.design-mode-switcher button {
  position: relative;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  min-width: 138px;
  min-height: 48px;
  padding: 8px 11px;
  overflow: hidden;
  font-size: 14px;
  font-weight: 600;
  color: #fff;
  text-align: left;
  cursor: pointer;
  background-color: var(--rail-theme-surface, #111c23);
  background-repeat: no-repeat;
  background-position: center;
  background-size: cover;
  border: 1px solid rgb(255 255 255 / 14%);
  border-radius: 11px;
  box-shadow: 0 4px 12px rgb(15 23 42 / 14%);
  transition:
    transform 160ms ease,
    border-color 160ms ease,
    box-shadow 160ms ease;
}

.design-mode-switcher button:hover,
.design-mode-switcher button:focus-visible {
  color: #fff;
  border-color: rgb(255 255 255 / 42%);
  box-shadow: 0 7px 16px rgb(15 23 42 / 20%);
  transform: translateY(-1px);
}

.design-mode-switcher button.active {
  font-size: 15px;
  font-weight: 800;
  color: #fff;
  border-color: var(--rail-theme-accent, #d4203c);
  box-shadow:
    inset 0 0 0 1px var(--rail-theme-accent, #d4203c),
    0 0 0 2px rgb(212 32 60 / 18%),
    0 7px 16px rgb(15 23 42 / 20%);
  opacity: 1;
  filter: none;
}

.design-mode-switcher button.unavailable {
  color: rgb(255 255 255 / 70%);
  cursor: not-allowed;
  opacity: 0.62;
  filter: grayscale(0.85);
}

.design-mode-switcher__label {
  position: relative;
  z-index: 1;
  display: inline-flex;
  gap: 2px;
  align-items: center;
  min-width: 0;
  white-space: nowrap;
  text-shadow: 0 1px 4px rgb(0 0 0 / 50%);
}

.design-mode-switcher__label svg {
  width: 14px;
  height: 14px;
}

.design-mode-switcher small {
  position: relative;
  z-index: 1;
  padding: 2px 5px;
  font-size: var(--rail-font-caption);
  font-weight: 500;
  color: rgb(255 255 255 / 80%);
  white-space: nowrap;
  background: rgb(0 0 0 / 24%);
  border-radius: 999px;
}

.design-page .composer-box {
  box-sizing: border-box;
  max-width: var(--design-content-width);
  padding: 10px 12px 9px;
  border-color: var(--rail-theme-border, #d8dde3);
  border-radius: 22px;
  box-shadow: 0 10px 30px rgb(30 41 59 / 4%);
}

.composer-box:focus-within {
  border-color: var(--rail-theme-border, #4b5563);
  box-shadow:
    0 0 0 3px rgb(30 41 59 / 5%),
    0 14px 36px rgb(30 41 59 / 6%);
}

.composer-capture-fields {
  max-height: min(40dvh, 300px);
  margin-bottom: 8px;
  overflow: auto;
  overscroll-behavior: contain;
}

.design-page .composer-box--image-drop {
  border-color: var(--rail-theme-primary, #cf123b);
  box-shadow: 0 0 0 3px rgb(207 18 59 / 10%);
}

.composer-image-drop-hint {
  padding: 6px 10px;
  margin-bottom: 8px;
  font-size: 12px;
  color: #cf123b;
  background: #fff1f4;
  border-radius: 8px;
}

.design-page .composer-box :deep(textarea.ant-input) {
  min-height: 50px;
  max-height: 220px !important;
  padding: 5px 2px 8px;
  overflow-y: auto !important;
  font-size: 17px;
  font-weight: 500;
  scrollbar-color: #c8cdd1 transparent;
  scrollbar-width: thin;
}

.design-page .composer-box :deep(textarea.ant-input::-webkit-scrollbar) {
  width: 6px;
}

.design-page .composer-box :deep(textarea.ant-input::-webkit-scrollbar-thumb) {
  background: var(--rail-theme-surface, #c8cdd1);
  border-radius: 999px;
}

.design-page .composer-no-prompt {
  padding: 10px 2px 14px;
}

.composer-bottom {
  gap: 10px;
  min-height: 34px;
}

.composer-toolbar {
  flex: 1;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}

.composer-application-shortcuts button:hover,
.parameter-chips button:hover {
  color: var(--rail-theme-accent, #bd1934);
  background: var(--rail-theme-surface, #fff1f3);
}

.composer-application-shortcuts {
  flex: 1;
  scrollbar-width: none;
}

.composer-application-shortcuts::-webkit-scrollbar,
.parameter-chips::-webkit-scrollbar {
  display: none;
}

.composer-application-shortcuts--business > button,
.composer-application-shortcuts--business > :deep(button) {
  gap: 3px;
  padding-right: 4px;
  padding-left: 4px;
  font-size: 14px;
  font-weight: 650;
}

.composer-application-shortcuts--business > button svg,
.composer-application-shortcuts--business > :deep(button svg) {
  width: 14px;
  height: 14px;
}

.primary-tool-scroll,
.primary-tool-fixed {
  display: flex;
  gap: 2px;
  align-items: center;
}

.primary-tool-scroll {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.primary-tool-scroll::-webkit-scrollbar {
  display: none;
}

.primary-tool-fixed {
  position: relative;
  z-index: 2;
  flex: 0 0 auto;
  background: var(--rail-theme-surface, #fff);
  box-shadow: -10px 0 10px #fff;
}

.selected-application-chip {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  color: var(--rail-theme-accent, #bd1934);
  background: var(--rail-theme-surface, #fff1f3);
  border: 1px solid var(--rail-theme-border, #d8dde3);
  border-radius: 6px;
}

.selected-application-chip > span,
.selected-application-chip button {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  min-height: 28px;
  padding: 4px 3px 4px 8px;
  font-size: 15px;
  font-weight: 600;
  color: inherit;
}

.selected-application-chip button:last-child {
  width: 24px;
  padding: 0 5px 0 1px;
}

.design-page .parameter-chips {
  --design-parameter-font-size: 14px;

  display: grid;
  flex: 1;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 24px;
  padding: 0;
  overflow: hidden;
}

.parameter-chips__scroll {
  display: flex;
  flex: 1 1 auto;
  gap: 2px;
  min-width: 0;
  padding-right: 20px;
  overflow: auto hidden;
  overscroll-behavior-x: contain;
  scrollbar-width: none;
  mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent);
}

.parameter-chips__scroll::-webkit-scrollbar {
  display: none;
}

.composer-more-button {
  position: relative;
  flex: 0 0 auto;
  color: #bd1934 !important;
  background: var(--rail-theme-surface, #fff1f3) !important;
}

.composer-more-button::before {
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: -12px;
  width: 1px;
  pointer-events: none;
  content: '';
  background: var(--rail-theme-border, #e4e6e8);
}

.design-page .parameter-chips button {
  padding: 4px 7px;
  background: transparent;
  border-color: transparent;
}

.design-page .parameter-chips :deep(button) {
  font-family: inherit;
  font-size: var(--design-parameter-font-size);
  font-weight: 400;
  line-height: 22px;
}

.design-page .parameter-chips :deep(strong) {
  font-weight: 600;
}

.composer-submit.ant-btn {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 42px;
  min-width: 42px;
  height: 42px;
  padding: 0;
  overflow: hidden;
  line-height: 1;
  vertical-align: middle;
  color: #fff;
  background: #c51f3a;
  border-color: var(--rail-theme-accent, #c51f3a);
  box-shadow: none;
  transition:
    color 160ms ease,
    background-color 160ms ease,
    border-color 160ms ease,
    transform 120ms ease;
}

.composer-submit__stage,
.composer-submit__glyph {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  pointer-events: none;
}

.composer-submit__stage {
  line-height: 0;
}

.composer-send-mark {
  width: 20px;
  height: 20px;
  stroke-width: 2.5;
  transform: translate(-1px, -1px);
}

.composer-submit-glyph-enter-active,
.composer-submit-glyph-leave-active {
  transition:
    opacity 140ms ease,
    transform 140ms ease;
}

.composer-submit-glyph-enter-from {
  opacity: 0;
  transform: scale(0.72);
}

.composer-submit-glyph-leave-to {
  opacity: 0;
  transform: scale(1.12);
}

.composer-submit.ant-btn:not(:disabled):hover {
  background: #a9142d;
  border-color: var(--rail-theme-accent, #a9142d);
}

.composer-submit--stop.ant-btn,
.composer-submit--stop.ant-btn:not(:disabled):hover {
  color: var(--rail-theme-text, #1f2428);
  background: var(--rail-theme-surface, #f2f3f4);
  border-color: var(--rail-theme-border, #e5e7e9);
}

.composer-stop-mark {
  display: block;
  width: 10px;
  height: 10px;
  background: currentcolor;
  border-radius: 2px;
}

.composer-submit__spinner {
  display: block;
  width: 17px;
  height: 17px;
  border: 2px solid currentcolor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: composer-submit-spin 700ms linear infinite;
}

.composer-submit.ant-btn:disabled {
  color: #fff;
  background: #e6a2ad;
  border-color: #e6a2ad;
  opacity: 1;
}

.composer-submit--busy.ant-btn:disabled:not(.composer-submit--stop) {
  background: #c51f3a;
  border-color: var(--rail-theme-accent, #c51f3a);
}

.composer-submit--stop.ant-btn:disabled {
  color: var(--rail-theme-text, #1f2428);
  background: var(--rail-theme-surface, #f2f3f4);
  border-color: var(--rail-theme-border, #e5e7e9);
}

.composer-submit.ant-btn:not(:disabled):active {
  transform: scale(0.96);
}

@keyframes composer-submit-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .composer-submit.ant-btn,
  .composer-submit-glyph-enter-active,
  .composer-submit-glyph-leave-active {
    transition: none;
  }

  .composer-submit__spinner {
    animation-duration: 1200ms;
  }
}

.composer-media-tray {
  display: grid;
  padding: 2px 0 10px;
}

.composer-media-tray--camera {
  grid-template-columns: auto minmax(0, 1fr);
  gap: 14px;
  align-items: center;
  padding-bottom: 4px;
}

.camera-selection-hint {
  font-size: 13px;
  line-height: 1.65;
  color: var(--rail-theme-secondary, #667085);
}

.composer-input-assets {
  display: flex;
  gap: 9px;
  align-items: flex-start;
  min-height: 82px;
  padding: 1px 0 3px;
  overflow-x: auto;
  scrollbar-width: thin;
}

.composer-input-asset {
  position: relative;
  flex: 0 0 80px;
  width: 80px;
  height: 80px;
}

.composer-input-asset__preview {
  position: relative;
  display: grid;
  place-items: center;
  width: 80px;
  height: 80px;
  padding: 0;
  overflow: hidden;
  color: var(--rail-theme-secondary, #52606d);
  cursor: pointer;
  background: var(--rail-theme-surface, #fff);
  border: 0;
  border-radius: 11px;
}

.composer-input-asset__preview img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
}

.composer-input-asset__move-actions {
  position: absolute;
  top: 50%;
  left: 50%;
  z-index: 2;
  display: flex;
  gap: 2px;
  opacity: 0;
  transform: translate(-50%, -50%);
  transition: opacity 150ms ease;
}

.composer-input-asset:hover .composer-input-asset__move-actions,
.composer-input-asset:focus-within .composer-input-asset__move-actions {
  opacity: 1;
}

.composer-input-asset__move-actions button,
.composer-input-asset__remove {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  padding: 0;
  color: #fff;
  cursor: pointer;
  background: rgb(18 25 30 / 76%);
  border: 0;
  border-radius: 7px;
}

.composer-input-asset__move-actions button:disabled {
  cursor: not-allowed;
  opacity: 0.35;
}

.composer-input-asset__remove {
  position: absolute;
  top: 3px;
  right: 3px;
  z-index: 3;
  width: 21px;
  height: 21px;
  background: var(--rail-theme-surface, #343a3f);
  border: 2px solid var(--rail-theme-border, #fff);
  border-radius: 50%;
}

.composer-input-asset__remove:hover {
  color: #fff;
  background: var(--rail-theme-surface, #52606d);
}

.composer-input-asset__add {
  display: grid;
  flex: 0 0 78px;
  gap: 4px;
  place-items: center;
  align-content: center;
  width: 78px;
  height: 78px;
  padding: 0;
  font-size: 22px;
  color: var(--rail-theme-secondary, #6c777e);
  cursor: pointer;
  background: var(--rail-theme-surface, #f3f4f5);
  border: 1px dashed var(--rail-theme-border, #cfd5d8);
  border-radius: 11px;
}

.composer-input-asset__add span {
  font-size: var(--rail-font-caption);
  font-weight: 650;
}

.composer-input-asset__add:hover {
  color: var(--rail-theme-secondary, #52606d);
  background: var(--rail-theme-surface, #fff5f6);
  border-color: #cf6476;
}

.composer-input-asset__add:disabled {
  cursor: wait;
  opacity: 0.7;
}

:global(.composer-media-source-menu) {
  display: grid;
  gap: 6px;
  width: min(208px, calc(100vw - 48px));
}

:global(.composer-media-source-menu > button) {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  gap: 9px;
  align-items: center;
  padding: 7px;
  color: var(--rail-theme-text, #20272c);
  text-align: left;
  background: transparent;
  border: 0;
  border-radius: 9px;
}

:global(.composer-media-source-menu > button:hover) {
  color: var(--rail-theme-secondary, #52606d);
  background: var(--rail-theme-surface, #f2f4f6);
}

:global(.composer-media-source-menu > button > svg) {
  width: 21px;
  height: 21px;
  margin: auto;
}

:global(.composer-media-source-menu span),
:global(.composer-media-source-menu strong),
:global(.composer-media-source-menu small) {
  display: block;
  overflow-wrap: break-word;
  white-space: normal;
}

:global(.composer-media-source-menu strong) {
  font-size: 13px;
}

:global(.composer-media-source-menu small) {
  margin-top: 2px;
  font-size: 11px;
  color: var(--rail-theme-secondary, #758087);
}

.composer-media-summary strong {
  color: var(--rail-theme-secondary, #52606d);
}

.media-picker-description {
  margin: 0 0 16px;
  font-size: 14px;
  color: var(--rail-theme-secondary, #66727a);
}

.markdown-asset-entry {
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  width: 100%;
  padding: 11px 12px;
  margin-bottom: 16px;
  text-align: left;
  cursor: pointer;
  background: var(--rail-theme-surface, #f5f6f8);
  border: 1px solid var(--rail-theme-border, #dde2e7);
  border-radius: 12px;
}

.markdown-asset-entry > svg {
  width: 38px;
  height: 38px;
  padding: 9px;
  color: var(--rail-theme-secondary, #52606d);
  background: var(--rail-theme-surface, #fff);
  border-radius: 10px;
}

.markdown-asset-entry span {
  display: grid;
  gap: 2px;
}

.markdown-asset-entry strong {
  font-size: 14px;
}

.markdown-asset-entry small,
.markdown-asset-entry em {
  font-size: 12px;
  font-style: normal;
  color: var(--design-muted);
}

.markdown-asset-entry:hover {
  border-color: var(--rail-theme-border, #a4aeb9);
}

.media-picker-fields {
  display: grid;
  gap: 14px;
  max-height: 66vh;
  overflow-y: auto;
}

.media-picker-footer {
  display: flex;
  justify-content: flex-end;
  padding-top: 16px;
}

.media-picker-footer :deep(.ant-btn-primary) {
  background: var(--rail-theme-surface, #4b5563);
}

:global(.more-applications-grid) {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 220px));
  gap: 4px;
  width: min(460px, 80vw);
  max-height: 360px;
  overflow-y: auto;
}

:global(.more-applications-grid > button) {
  display: flex;
  gap: 10px;
  align-items: center;
  min-width: 0;
  padding: 9px;
  color: var(--rail-theme-text, #20262b);
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 8px;
}

:global(.more-applications-grid > button:hover) {
  background: var(--rail-theme-surface, #f2f4f6);
}

:global(.more-applications-grid > button > svg) {
  flex: 0 0 auto;
  font-size: 18px;
  color: var(--rail-theme-secondary, #52606d);
}

:global(.more-applications-grid > button > span) {
  display: grid;
  min-width: 0;
}

:global(.more-applications-grid strong),
:global(.more-applications-grid small) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:global(.more-applications-grid strong) {
  font-size: 13px;
}

:global(.more-applications-grid small) {
  font-size: 11px;
  color: var(--rail-theme-secondary, #73808a);
}

@media (max-width: 900px) {
  main.design-page {
    --design-sidebar-width: 224px;
  }

  .conversation-brand strong {
    font-size: 12px;
  }

  .thread-status {
    display: none;
  }
}
</style>

<style scoped>
.design-function-trigger {
  display: inline-flex;
  flex: 0 0 auto;
  gap: 6px;
  align-items: center;
  max-width: 220px;
  padding: 6px 9px;
  font-size: 15px;
  font-weight: 600;
  color: var(--rail-theme-accent, #bd1934);
  cursor: pointer;
  background: var(--rail-theme-surface, #fff1f3);
  border: 0;
  border-radius: 8px;
}

.design-function-trigger span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.design-generation-menu {
  display: grid;
  gap: 4px;
  min-width: 150px;
}

.design-function-menu {
  width: min(300px, 75vw);
}

.design-function-options {
  display: grid;
  gap: 4px;
  max-height: min(400px, 55vh);
  margin-top: 8px;
  overflow-y: auto;
}

.design-function-options button,
.design-generation-menu button {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 10px;
  text-align: left;
  cursor: pointer;
  border-radius: 6px;
}

.design-function-options button span,
.design-generation-menu button span {
  flex: 1;
}

.design-function-options button:hover,
.design-function-options button[aria-pressed='true'],
.design-generation-menu button:hover,
.design-generation-menu button[aria-pressed='true'] {
  color: var(--rail-theme-accent, #bd1934);
  background: var(--rail-theme-surface, #fff1f3);
}

@media (max-width: 640px) {
  .design-thread {
    grid-column: 2;
  }

  main.design-page {
    grid-template-columns: 0 minmax(0, 1fr);
  }

  .design-page .conversation-sidebar {
    position: absolute;
    inset: 0 auto 0 0;
    z-index: 1009;
    height: 100%;
  }

  .conversation-sidebar-backdrop {
    position: absolute;
    inset: 0;
    z-index: 1008;
    background: rgb(0 0 0 / 18%);
  }

  .composer-toolbar {
    flex-wrap: wrap;
  }

  .design-page .parameter-chips {
    flex-basis: 100%;
  }

  .design-function-trigger {
    max-width: 100%;
  }
}
</style>

<style scoped>
.conversation-sidebar-toggle {
  left: calc(var(--design-sidebar-width) - 12px);
  width: 24px;
  height: 34px;
  color: var(--rail-theme-secondary, #6b7280);
  background: var(--rail-theme-surface, #fff);
  border: 1px solid var(--rail-theme-border, #e0e4e8);
  border-radius: 9px;
  box-shadow: 0 2px 7px rgb(15 23 42 / 6%);
  opacity: 1;
}

.conversation-sidebar-toggle:hover {
  color: var(--rail-theme-text, #303b47);
  background: var(--rail-theme-surface, #f5f6f8);
  border-color: var(--rail-theme-border, #b8c1ca);
}

.design-page.sidebar-collapsed .conversation-sidebar-toggle {
  left: 6px;
}

.conversation-sidebar-toggle:focus-visible {
  outline: 2px solid var(--rail-theme-border, #94a3b8);
  outline-offset: 2px;
}
</style>
