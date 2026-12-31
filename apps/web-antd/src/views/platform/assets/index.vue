<script lang="ts" setup>
import type { AssetListOptions } from '#/api/platform/assets';
import type { AssetModuleKey } from '#/modules/platform/asset-browser';
import type {
  AssetGenerationCategory,
  AssetType,
  PlatformAsset,
  ProjectMember,
} from '#/modules/platform/types';

import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';

import { IconifyIcon } from '@vben/icons';
import { useUserStore } from '@vben/stores';

import {
  Button,
  Checkbox,
  Drawer,
  Input,
  message,
  Modal,
  Pagination,
  Select,
  Textarea,
  Tooltip,
} from 'ant-design-vue';

import {
  batchAssetsApi,
  createDesignConversationApi,
  deleteAssetApi,
  getAssetApi,
  getAssetDownloadApi,
  getAssetPreviewApi,
  getAssetsApi,
  getProjectMembersApi,
  setAssetFavoriteApi,
} from '#/api';
import AssetModelPreview from '#/components/platform/asset-model-preview.vue';
import AssetTextPreview from '#/components/platform/asset-text-preview.vue';
import ComfyMaskIcon from '#/components/platform/comfy-mask-icon.vue';
import ImageLightbox from '#/components/platform/image-lightbox.vue';
import {
  assetCategoryLabel,
  assetDateBoundary,
  assetDetailMode,
  assetFolderOptions,
  assetGenerationModules,
  isTrainedLora,
  selectedAssetCategory,
  sortBrowserAssets,
} from '#/modules/platform/asset-browser';
import {
  assetImageActions,
  assetImageActionUnavailable,
} from '#/modules/platform/asset-image-actions';
import {
  assetTypeIcons,
  assetTypeLabels,
  assetTypeOptions,
  assetUploadAccept,
} from '#/modules/platform/asset-types';
import { platformUiIcons } from '#/modules/platform/ui-icons';
import { usePlatformStore } from '#/store';

import { importTrainingModel } from '../model-management/import-training-model';
const userStore = useUserStore();
const platformStore = usePlatformStore();
const route = useRoute();
const router = useRouter();
const keyword = ref('');
const searchInput = ref('');
const matchMode = ref<'exact' | 'fuzzy'>('fuzzy');
const moduleKey = ref<AssetModuleKey>('all');
const filterOpen = ref(false);
const sourceJobFilter = ref('all');
const createdFrom = ref('');
const createdTo = ref('');
const page = ref(1);
const pageSize = ref(12);
const loadError = ref('');
const scopeAssets = ref<PlatformAsset[]>([]);
const selectedGenerationCategory = computed<
  AssetGenerationCategory | undefined
>(() =>
  ['cabin', 'cmf', 'component', 'lora', 'report'].includes(moduleKey.value)
    ? (moduleKey.value as AssetGenerationCategory)
    : undefined,
);
const moduleLabel = computed(
  () =>
    assetGenerationModules.find((item) => item.key === moduleKey.value)
      ?.label ?? '全部',
);
const activeFilterCount = computed(
  () =>
    [
      typeFilter.value !== 'all',
      ownerFilter.value !== 'all',
      sourceJobFilter.value !== 'all',
      Boolean(createdFrom.value || createdTo.value),
    ].filter(Boolean).length,
);
const taskOptions = computed(() => [
  { label: '全部任务', value: 'all' },
  ...new Map(
    scopeAssets.value
      .filter((asset): asset is PlatformAsset & { sourceJobId: string } =>
        Boolean(asset.sourceJobId),
      )
      .map((asset) => [
        asset.sourceJobId,
        {
          label: asset.sourceJobPublicId ?? asset.sourceJobId,
          value: asset.sourceJobId,
        },
      ]),
  ).values(),
]);
let searchTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer);
  ++assetLoadGeneration;
});
function submitSearch() {
  if (searchTimer) clearTimeout(searchTimer);
  keyword.value = searchInput.value.trim();
}
watch(searchInput, () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(submitSearch, 300);
});
function selectModule(key: AssetModuleKey) {
  moduleKey.value = key;
  currentFolderId.value = null;
  selectedAssetIds.value = [];
  page.value = 1;
}
function resetFilters() {
  typeFilter.value = 'all';
  ownerFilter.value = 'all';
  sourceJobFilter.value = 'all';
  createdFrom.value = '';
  createdTo.value = '';
}

const typeFilter = ref<'all' | AssetType>('all');
const sortValue = ref<
  | 'createdAt-asc'
  | 'createdAt-desc'
  | 'name-asc'
  | 'name-desc'
  | 'owner-asc'
  | 'owner-desc'
  | 'task-asc'
  | 'task-desc'
  | 'type-asc'
  | 'type-desc'
>('createdAt-desc');
const ownerFilter = ref('all');
const projectSwitching = ref(false);
const projectFilter = ref('all');
const allProjectAssets = ref<PlatformAsset[]>([]);
const assetsLoading = ref(false);
let assetLoadGeneration = 0;
const visibleAssets = computed(() => {
  // Archived deployment samples remain available via their folder, search and favorites.
  if (
    currentFolderId.value ||
    keyword.value ||
    !['all', 'unclassified'].includes(moduleKey.value)
  )
    return allProjectAssets.value;
  const tests = new Set(
    platformStore.projects
      .filter((project) => /^离线迁移验收 [0-9a-f]{12}$/u.test(project.name))
      .map((project) => project.id),
  );
  return allProjectAssets.value.filter(
    (asset) =>
      !(
        tests.has(asset.projectId) &&
        asset.folderId &&
        asset.name === '迁移测试红色方图' &&
        asset.type === 'image'
      ),
  );
});
const archivedSampleCount = computed(
  () => allProjectAssets.value.length - visibleAssets.value.length,
);
const projectOptions = computed(() => [
  { label: '全部项目', value: 'all' },
  ...platformStore.projects.map((project) => ({
    label: `${project.name}（${project.code}）`,
    value: project.id,
  })),
]);
const projectMembers = ref<ProjectMember[]>([]);
const selectedAsset = ref<null | PlatformAsset>(null);
const uploadOpen = ref(false);
const uploadName = ref('');
const uploadType = ref<AssetType>('image');
const uploadFile = ref<File>();
const uploadFileInput = ref<HTMLInputElement>();
const uploadText = ref('');
const uploadSubmitting = ref(false);
const assetPreviewUrls = reactive(new Map<string, string>());
const assetPreviewStatuses = reactive(
  new Map<string, 'error' | 'loading' | 'ready'>(),
);
const assetPreviewRequestKeys = new Map<string, string>();
const lightboxAsset = ref<null | PlatformAsset>(null);
const deletingAssetId = ref('');
const detailPreview = reactive({
  assetId: '',
  loading: false,
  text: '',
  unsupported: false,
  url: '',
});
let detailPreviewRequest = 0;
const detailPreviewCache = new Map<
  string,
  { text: string; unsupported: boolean; url: string }
>();
const detailPreviewLoading = computed(
  () =>
    detailPreview.assetId === selectedAsset.value?.id && detailPreview.loading,
);
const detailPreviewText = computed(() =>
  detailPreview.assetId === selectedAsset.value?.id ? detailPreview.text : '',
);
const detailPreviewUrl = computed(() =>
  detailPreview.assetId === selectedAsset.value?.id ? detailPreview.url : '',
);
const detailPreviewUnsupported = computed(
  () =>
    detailPreview.assetId === selectedAsset.value?.id &&
    detailPreview.unsupported,
);
const detailName = ref('');
const detailNameSaving = ref(false);
const currentFolderId = ref<null | string>(null);
const selectedAssetIds = ref<string[]>([]);
const viewMode = ref<'grid' | 'list'>('grid');
const folderModalOpen = ref(false);
const folderEditingId = ref('');
const folderName = ref('');
const batchModalOpen = ref(false);
const batchOperation = ref<'copy' | 'move'>('move');
const batchTargetFolderId = ref<null | string>(null);
const batchSubmitting = ref(false);
const favoriteUpdatingIds = ref(new Set<string>());

const typeOptions = [{ label: '全部类型', value: 'all' }, ...assetTypeOptions];
const sortOptions = [
  { label: '创建时间：最新优先', value: 'createdAt-desc' },
  { label: '创建时间：最早优先', value: 'createdAt-asc' },
  { label: '名称：A–Z', value: 'name-asc' },
  { label: '名称：Z–A', value: 'name-desc' },
  { label: '创建人：A–Z', value: 'owner-asc' },
  { label: '创建人：Z–A', value: 'owner-desc' },
  { label: '类型：正序', value: 'type-asc' },
  { label: '类型：倒序', value: 'type-desc' },
  { label: '任务编号：正序', value: 'task-asc' },
  { label: '任务编号：倒序', value: 'task-desc' },
];
const memberOptions = computed(() => [
  { label: '全部成员', value: 'all' },
  ...(projectFilter.value === 'all'
    ? [
        ...new Map(
          scopeAssets.value.map((asset) => [
            asset.ownerId,
            {
              label: `${asset.owner} · ${asset.ownerPublicId}`,
              value: asset.ownerId,
            },
          ]),
        ).values(),
      ]
    : projectMembers.value.map((member) => ({
        label: `${member.name} · ${member.publicId}`,
        value: member.userId,
      }))),
]);

const uploadTypeOptions = computed(() =>
  selectedGenerationCategory.value === 'lora'
    ? assetTypeOptions.filter((option) => option.value === 'model')
    : assetTypeOptions,
);

watch(
  () => route.query.type,
  (type) => {
    const normalized = String(type ?? 'all');
    typeFilter.value = typeOptions.some((option) => option.value === normalized)
      ? (normalized as 'all' | AssetType)
      : 'all';
  },
  { immediate: true },
);

watch(
  () => route.query.assetId,
  async (value) => {
    const assetId = typeof value === 'string' ? value : '';
    if (!assetId) {
      selectedAsset.value = null;
      return;
    }
    const listedAsset = visibleAssets.value.find(
      (asset) => asset.id === assetId,
    );
    if (listedAsset) {
      selectedAsset.value = listedAsset;
      return;
    }
    try {
      const asset = await getAssetApi(assetId);
      if (
        projectFilter.value !== 'all' &&
        asset.projectId !== projectFilter.value
      ) {
        await selectProject(asset.projectId);
      }
      if (route.query.assetId === assetId) selectedAsset.value = asset;
    } catch {
      if (route.query.assetId !== assetId) return;
      message.error('资产不存在或当前账号无权查看');
      const query = { ...route.query };
      delete query.assetId;
      await router.replace({ query });
    }
  },
  { immediate: true },
);

const uploadFileAccept = computed(() => {
  if (selectedGenerationCategory.value === 'lora') return '.safetensors';
  return uploadType.value === 'text'
    ? undefined
    : assetUploadAccept[uploadType.value];
});

const filteredAssets = computed(() => visibleAssets.value);
const pagedAssets = computed(() =>
  filteredAssets.value.slice(
    (page.value - 1) * pageSize.value,
    page.value * pageSize.value,
  ),
);
watch([filteredAssets, pageSize], () => {
  page.value = Math.min(
    page.value,
    Math.max(1, Math.ceil(filteredAssets.value.length / pageSize.value)),
  );
});
const currentFolder = computed(() =>
  platformStore.assetFolders.find(
    (folder) => folder.id === currentFolderId.value,
  ),
);
const isFavoritesFolder = computed(
  () =>
    moduleKey.value === 'favorites' ||
    currentFolder.value?.kind === 'favorites',
);
const currentFolders = computed(() =>
  projectFilter.value === 'all' || isFavoritesFolder.value
    ? []
    : platformStore.assetFolders
        .filter(
          (folder) =>
            folder.kind === 'normal' &&
            folder.parentId === currentFolderId.value &&
            (currentFolderId.value ||
              moduleKey.value === 'all' ||
              (folder.generationCategory ?? 'unclassified') ===
                moduleKey.value),
        )
        .toSorted((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
);
const batchCategory = computed(() =>
  selectedAssetCategory(
    visibleAssets.value.filter((asset) =>
      selectedAssetIds.value.includes(asset.id),
    ),
  ),
);
const folderOptions = computed(() =>
  assetFolderOptions(platformStore.assetFolders, batchCategory.value.category),
);
const directoryHint = computed(() => {
  if (projectFilter.value === 'all')
    return '请先选择具体项目，再管理该项目的分类目录';
  if (isFavoritesFolder.value) return '收藏是快捷视图，请进入业务大类整理目录';
  if (moduleKey.value === 'all')
    return '请先选择客室、零部件、CMF、报告、LoRA 模型或未分类，再新建子目录';
  return '';
});
const batchHint = computed(() => {
  if (projectFilter.value === 'all') return '请先选择具体项目';
  if (isFavoritesFolder.value) return '请进入业务大类移动或复制资产';
  if (batchCategory.value.mixed) return '请选择同一业务大类的资产';
  return '';
});
const breadcrumbs = computed(() => {
  const items: Array<{ id: null | string; name: string }> = [
    {
      id: null,
      name: moduleKey.value === 'all' ? '全部资产' : moduleLabel.value,
    },
  ];
  const chain: Array<{ id: string; name: string }> = [];
  let folderId = currentFolderId.value;
  const visited = new Set<string>();
  while (folderId && !visited.has(folderId)) {
    visited.add(folderId);
    const folder = platformStore.assetFolders.find(
      (item) => item.id === folderId,
    );
    if (!folder) break;
    chain.unshift({ id: folder.id, name: folder.name });
    folderId = folder.parentId;
  }
  return [...items, ...chain];
});

function folderPathLabel(folderId: string) {
  const names: string[] = [];
  let current = platformStore.assetFolders.find((item) => item.id === folderId);
  const visited = new Set<string>();
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    names.unshift(current.name);
    current = current.parentId
      ? platformStore.assetFolders.find((item) => item.id === current?.parentId)
      : undefined;
  }
  return names.join(' / ');
}

function canPreviewAsset(asset: PlatformAsset) {
  const previewableType = asset.type === 'image';
  const previewableMime =
    !asset.mimeType || asset.mimeType.startsWith('image/');
  const available = !asset.status || asset.status === 'available';
  return previewableType && previewableMime && available;
}

async function loadAssetPreview(asset: PlatformAsset, requestKey: string) {
  assetPreviewStatuses.set(asset.id, 'loading');
  try {
    const preview = await getAssetPreviewApi(asset.id);
    if (preview.mode !== 'url') throw new Error('图片资产没有返回预览地址');
    if (assetPreviewRequestKeys.get(asset.id) !== requestKey) return;
    assetPreviewUrls.set(asset.id, preview.url);
    assetPreviewStatuses.set(asset.id, 'ready');
  } catch {
    if (assetPreviewRequestKeys.get(asset.id) !== requestKey) return;
    assetPreviewUrls.delete(asset.id);
    assetPreviewStatuses.set(asset.id, 'error');
  }
}

function handleAssetPreviewError(assetId: string) {
  assetPreviewUrls.delete(assetId);
  assetPreviewStatuses.set(assetId, 'error');
}

function resetDetailPreview(assetId = '') {
  detailPreviewRequest += 1;
  detailPreview.assetId = assetId;
  detailPreview.loading = false;
  detailPreview.text = '';
  detailPreview.unsupported = false;
  detailPreview.url = '';
}

function applyCachedDetailPreview(asset: PlatformAsset) {
  const assetId = asset.id;
  const cached = detailPreviewCache.get(`${asset.id}:${asset.version}`);
  if (!cached) return false;
  detailPreview.assetId = assetId;
  detailPreview.loading = false;
  detailPreview.text = cached.text;
  detailPreview.unsupported = cached.unsupported;
  detailPreview.url = cached.url;
  return true;
}

async function loadDetailPreview(asset: PlatformAsset) {
  resetDetailPreview(asset.id);
  const mode = assetDetailMode(asset);
  if (mode === 'component') return;
  if (mode === 'download') {
    detailPreview.unsupported = true;
    return;
  }
  const request = detailPreviewRequest;
  detailPreview.loading = true;
  try {
    const preview = await getAssetPreviewApi(asset.id);
    if (
      request !== detailPreviewRequest ||
      selectedAsset.value?.id !== asset.id
    ) {
      return;
    }
    if (preview.mode === 'inline') {
      detailPreview.text = preview.content;
    } else if (
      preview.mimeType.startsWith('text/') ||
      preview.mimeType === 'application/json'
    ) {
      const response = await fetch(preview.url);
      if (!response.ok) throw new Error('读取文本预览失败');
      const content = await response.text();
      if (
        request === detailPreviewRequest &&
        selectedAsset.value?.id === asset.id
      ) {
        detailPreview.text = content;
      }
    } else {
      detailPreview.url = preview.url;
    }
    if (preview.mode === 'inline')
      detailPreviewCache.set(`${asset.id}:${asset.version}`, {
        text: detailPreview.text,
        unsupported: false,
        url: detailPreview.url,
      });
  } catch {
    if (
      request === detailPreviewRequest &&
      selectedAsset.value?.id === asset.id
    ) {
      detailPreview.unsupported = true;
    }
  } finally {
    if (
      request === detailPreviewRequest &&
      selectedAsset.value?.id === asset.id
    ) {
      detailPreview.loading = false;
    }
  }
}

watch(
  () =>
    selectedAsset.value
      ? `${selectedAsset.value.id}:${selectedAsset.value.version}`
      : '',
  async () => {
    const asset = selectedAsset.value;
    if (!asset) {
      resetDetailPreview();
      return;
    }
    if (canPreviewAsset(asset)) {
      const requestKey = `${asset.id}:${asset.version}`;
      if (assetPreviewRequestKeys.get(asset.id) !== requestKey) {
        assetPreviewRequestKeys.set(asset.id, requestKey);
        void loadAssetPreview(asset, requestKey);
      }
    }
    if (!applyCachedDetailPreview(asset)) {
      await loadDetailPreview(asset);
    }
  },
);

onBeforeRouteLeave(() => {
  ++assetLoadGeneration;
});

async function refreshScope() {
  const scope = projectFilter.value;
  const ids =
    scope === 'all'
      ? platformStore.projects.map((project) => project.id)
      : [scope];
  const results = await Promise.all(ids.map((id) => getAssetsApi(id)));
  if (scope === projectFilter.value) scopeAssets.value = results.flat();
}

async function refreshFilteredAssets() {
  const generation = ++assetLoadGeneration;
  assetsLoading.value = true;
  loadError.value = '';
  selectedAssetIds.value = [];
  const [sortBy, sortOrder] = sortValue.value.split('-') as [
    NonNullable<AssetListOptions['sortBy']>,
    'asc' | 'desc',
  ];
  const options: AssetListOptions = {
    folderId: currentFolderId.value ?? undefined,
    ownerId: ownerFilter.value === 'all' ? undefined : ownerFilter.value,
    generationCategory:
      selectedGenerationCategory.value ??
      (moduleKey.value === 'unclassified' ? 'unclassified' : undefined),
    favoriteOnly: moduleKey.value === 'favorites' ? 'true' : undefined,
    kind: typeFilter.value === 'all' ? undefined : typeFilter.value,
    keyword: keyword.value || undefined,
    matchMode: matchMode.value,
    sourceJobId:
      sourceJobFilter.value === 'all' ? undefined : sourceJobFilter.value,
    createdFrom: assetDateBoundary(createdFrom.value),
    createdTo: assetDateBoundary(createdTo.value, true),
    sortBy,
    sortOrder,
  };
  try {
    if (
      createdFrom.value &&
      createdTo.value &&
      createdFrom.value > createdTo.value
    )
      throw new Error('开始日期不能晚于结束日期');
    const ids =
      projectFilter.value === 'all'
        ? platformStore.projects.map((project) => project.id)
        : [projectFilter.value];
    const results = await Promise.all(
      ids.map((id) => getAssetsApi(id, options)),
    );
    if (generation !== assetLoadGeneration) return;
    allProjectAssets.value = sortBrowserAssets(
      results.flat(),
      sortBy,
      sortOrder,
    );
  } catch (error) {
    if (generation !== assetLoadGeneration) return;
    allProjectAssets.value = [];
    loadError.value =
      error instanceof Error ? error.message : '资产加载失败，请重试';
  } finally {
    if (generation === assetLoadGeneration) assetsLoading.value = false;
  }
}

async function reloadAssets() {
  await Promise.all([
    refreshFilteredAssets(),
    refreshScope(),
    platformStore.refreshAssetFolders(),
  ]);
}

async function selectProject(projectId: string, keepLinkedDetail = false) {
  if (projectId === projectFilter.value || projectSwitching.value) return;
  projectSwitching.value = true;
  try {
    // A direct link opens the target asset while its project loads.
    if (!keepLinkedDetail) await closeAssetDetail();
    lightboxAsset.value = null;
    uploadOpen.value = false;
    folderModalOpen.value = false;
    batchModalOpen.value = false;
    currentFolderId.value = null;
    resetFilters();
    selectedAssetIds.value = [];
    projectMembers.value = [];
    allProjectAssets.value = [];
    ++assetLoadGeneration;
    if (projectId !== 'all') await platformStore.switchProject(projectId);
    projectFilter.value = projectId;
    if (projectId !== 'all') {
      const result = await getProjectMembersApi(projectId);
      projectMembers.value = result.items;
    }
    await Promise.all([refreshFilteredAssets(), refreshScope()]);
  } finally {
    projectSwitching.value = false;
  }
}

watch(
  [
    sortValue,
    ownerFilter,
    currentFolderId,
    moduleKey,
    typeFilter,
    sourceJobFilter,
    createdFrom,
    createdTo,
    keyword,
    matchMode,
  ],
  async () => {
    page.value = 1;
    if (!projectSwitching.value) await refreshFilteredAssets();
  },
);
watch(
  () => platformStore.projects.map((project) => project.id).join(','),
  async () => {
    if (!projectSwitching.value)
      await Promise.all([refreshFilteredAssets(), refreshScope()]);
  },
  { immediate: true },
);
watch(
  () => platformStore.currentProjectId,
  async (id) => {
    if (
      !projectSwitching.value &&
      projectFilter.value !== 'all' &&
      id !== projectFilter.value
    )
      await selectProject(id);
  },
);

watch(
  () => selectedAsset.value?.id,
  () => {
    detailName.value = selectedAsset.value?.name ?? '';
  },
);

watch(
  () =>
    pagedAssets.value
      .map(
        (asset) =>
          `${asset.id}:${asset.version}:${asset.mimeType ?? ''}:${asset.status ?? ''}`,
      )
      .join('|'),
  () => {
    const previewableAssets = pagedAssets.value.filter(canPreviewAsset);
    const detailAsset = selectedAsset.value;
    if (
      detailAsset &&
      canPreviewAsset(detailAsset) &&
      !previewableAssets.some((asset) => asset.id === detailAsset.id)
    ) {
      previewableAssets.push(detailAsset);
    }
    const activeIds = new Set(previewableAssets.map((asset) => asset.id));

    for (const assetId of assetPreviewStatuses.keys()) {
      if (activeIds.has(assetId)) continue;
      assetPreviewStatuses.delete(assetId);
      assetPreviewUrls.delete(assetId);
      assetPreviewRequestKeys.delete(assetId);
    }

    for (const asset of previewableAssets) {
      const requestKey = `${asset.id}:${asset.version}`;
      if (assetPreviewRequestKeys.get(asset.id) === requestKey) continue;
      assetPreviewRequestKeys.set(asset.id, requestKey);
      void loadAssetPreview(asset, requestKey);
    }
  },
  { immediate: true },
);

function handleFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  uploadFile.value = input.files?.[0];
  if (uploadFile.value && !uploadName.value.trim()) {
    uploadName.value = uploadFile.value.name.replace(/\.[^.]+$/, '');
  }
}

function clearSelectedFile() {
  uploadFile.value = undefined;
  if (uploadFileInput.value) {
    uploadFileInput.value.value = '';
  }
}

function formatFileSize(bytes: number) {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

watch(uploadType, clearSelectedFile);

function resetUploadForm() {
  uploadOpen.value = false;
  uploadName.value = '';
  uploadType.value =
    selectedGenerationCategory.value === 'lora' ? 'model' : 'image';
  clearSelectedFile();
  uploadText.value = '';
}

async function registerAsset() {
  if (!uploadName.value.trim()) {
    message.warning('请输入资产名称');
    return;
  }
  if (uploadType.value === 'text' && !uploadText.value.trim()) {
    message.warning('请输入文本内容');
    return;
  }
  if (uploadType.value !== 'text' && !uploadFile.value) {
    message.warning('请选择需要上传的文件');
    return;
  }

  uploadSubmitting.value = true;
  try {
    if (uploadType.value === 'text') {
      await platformStore.createTextAsset({
        content: uploadText.value,
        folderId: currentFolderId.value ?? undefined,
        generationCategory: selectedGenerationCategory.value,
        name: uploadName.value.trim(),
        tags: ['文本'],
      });
    } else if (uploadFile.value) {
      await platformStore.uploadAsset({
        file: uploadFile.value,
        folderId: currentFolderId.value ?? undefined,
        generationCategory: selectedGenerationCategory.value,
        name: uploadName.value.trim(),
        tags: ['用户上传'],
        type: uploadType.value,
      });
    }
    await reloadAssets();
    resetUploadForm();
    message.success('资产已保存到当前项目');
  } finally {
    uploadSubmitting.value = false;
  }
}

function enterFolder(folderId: null | string) {
  currentFolderId.value = folderId;
  const folder = platformStore.assetFolders.find(
    (item) => item.id === folderId,
  );
  if (folder && moduleKey.value === 'all')
    moduleKey.value = folder.generationCategory ?? 'unclassified';
}

// Workbench links carry their project and directory explicitly across tabs.
watch(
  () => [route.query.projectId, route.query.folderId, route.query.module],
  async ([projectId, folderId, module]) => {
    if (typeof projectId !== 'string') return;
    try {
      await platformStore.initialize();
      const assetId = route.query.assetId;
      await selectProject(
        projectId,
        typeof assetId === 'string' && assetId.length > 0,
      );
      if (route.query.projectId !== projectId) return;
      moduleKey.value = assetGenerationModules.some(
        (entry) => entry.key === module,
      )
        ? (module as AssetModuleKey)
        : 'all';
      if (typeof folderId === 'string' && folderId !== 'root') {
        if (
          !platformStore.assetFolders.some((folder) => folder.id === folderId)
        ) {
          message.warning('目录不存在或已被删除');
          return;
        }
        enterFolder(folderId);
      } else enterFolder(null);
      await refreshFilteredAssets();
    } catch {
      message.error('无法打开目标项目目录，请重试');
    }
  },
  { immediate: true },
);

async function openAssetDetail(asset: PlatformAsset) {
  selectedAsset.value = asset;
  if (route.query.assetId !== asset.id) {
    await router.replace({
      query: { ...route.query, assetId: asset.id },
    });
  }
}

async function closeAssetDetail() {
  selectedAsset.value = null;
  if (!route.query.assetId) return;
  const query = { ...route.query };
  delete query.assetId;
  await router.replace({ query });
}

function openCreateFolder() {
  if (directoryHint.value) return;
  folderEditingId.value = '';
  folderName.value = '';
  folderModalOpen.value = true;
}

function openRenameFolder(folderId: string, name: string) {
  folderEditingId.value = folderId;
  folderName.value = name;
  folderModalOpen.value = true;
}

async function saveFolder() {
  const name = folderName.value.trim();
  if (!name) return;
  if (folderEditingId.value) {
    await platformStore.renameAssetFolder(folderEditingId.value, name);
    message.success('文件夹名称已更新');
  } else {
    await platformStore.createAssetFolder(
      name,
      currentFolderId.value,
      selectedGenerationCategory.value,
    );
    message.success('文件夹已创建');
  }
  folderModalOpen.value = false;
}

function confirmDeleteFolder(folderId: string, name: string) {
  Modal.confirm({
    cancelText: '取消',
    content:
      '该文件夹、所有子文件夹及其中资产会从资产中心软删除；任务和审计记录仍保留。',
    okButtonProps: { danger: true },
    okText: '递归删除',
    async onOk() {
      const result = await platformStore.deleteAssetFolder(folderId);
      if (currentFolderId.value === folderId) currentFolderId.value = null;
      await reloadAssets();
      message.success(
        `已删除 ${result.folderCount} 个文件夹和 ${result.assetCount} 项资产`,
      );
    },
    title: `删除“${name}”？`,
  });
}

function toggleAssetSelection(assetId: string, checked: boolean) {
  if (checked && selectedAssetIds.value.length >= 200) {
    message.info('单次最多选择 200 项资产');
    return;
  }
  selectedAssetIds.value = checked
    ? [...new Set([...selectedAssetIds.value, assetId])]
    : selectedAssetIds.value.filter((id) => id !== assetId);
}

async function toggleAssetFavorite(asset: PlatformAsset) {
  const updating = new Set(favoriteUpdatingIds.value);
  updating.add(asset.id);
  favoriteUpdatingIds.value = updating;
  try {
    await setAssetFavoriteApi(asset.id, !asset.favorite);
    await reloadAssets();
    message.success(asset.favorite ? '已取消收藏' : '已添加到“收藏”文件夹');
  } finally {
    const nextUpdating = new Set(favoriteUpdatingIds.value);
    nextUpdating.delete(asset.id);
    favoriteUpdatingIds.value = nextUpdating;
  }
}

function toggleSelectAll() {
  selectedAssetIds.value =
    selectedAssetIds.value.length === Math.min(filteredAssets.value.length, 200)
      ? []
      : filteredAssets.value.slice(0, 200).map((asset) => asset.id);
}

function clearAssetSelection() {
  selectedAssetIds.value = [];
}

function openBatch(operation: 'copy' | 'move') {
  if (batchHint.value) return;
  batchOperation.value = operation;
  batchTargetFolderId.value = null;
  batchModalOpen.value = true;
}

async function submitBatch() {
  batchSubmitting.value = true;
  try {
    await platformStore.batchAssets(
      selectedAssetIds.value,
      batchOperation.value,
      batchTargetFolderId.value,
      currentFolderId.value,
    );
    await reloadAssets();
    selectedAssetIds.value = [];
    batchModalOpen.value = false;
    message.success(
      batchOperation.value === 'move' ? '资产已移动' : '资产已复制',
    );
  } finally {
    batchSubmitting.value = false;
  }
}

function confirmBatchDelete() {
  Modal.confirm({
    cancelText: '取消',
    content: `确定软删除已选择的 ${selectedAssetIds.value.length} 项资产吗？任务血缘与审计记录仍会保留。`,
    okButtonProps: { danger: true },
    okText: '批量删除',
    async onOk() {
      if (projectFilter.value === 'all') {
        const groups = new Map<string, string[]>();
        for (const asset of visibleAssets.value) {
          if (!selectedAssetIds.value.includes(asset.id)) continue;
          groups.set(asset.projectId, [
            ...(groups.get(asset.projectId) ?? []),
            asset.id,
          ]);
        }
        try {
          for (const [projectId, assetIds] of groups) {
            await batchAssetsApi({ projectId, assetIds, operation: 'delete' });
          }
        } finally {
          selectedAssetIds.value = [];
          await refreshFilteredAssets();
        }
      } else
        await platformStore.batchAssets(
          selectedAssetIds.value,
          'delete',
          null,
          currentFolderId.value,
        );
      selectedAssetIds.value = [];
      await reloadAssets();
      message.success('所选资产已删除');
    },
    title: '批量删除资产',
  });
}

const importing = ref(false);
function confirmImport(asset: PlatformAsset) {
  if (
    importing.value ||
    !isTrainedLora(asset) ||
    !userStore.userRoles.includes('admin')
  )
    return;
  Modal.confirm({
    title: '将训练产物导入共享模型库？',
    content: `${asset.name}（${asset.publicId}）将由浏览器传入管理员模型库。通过后台校验后，其他用户也可能在兼容工作流中选用。不会替换默认模型。`,
    okText: '确认导入',
    cancelText: '取消',
    async onOk() {
      if (importing.value) return;
      importing.value = true;
      try {
        const created = await importTrainingModel(asset);
        message.success(
          created
            ? '已提交校验，请到模型管理的上传任务查看进度'
            : '模型库已有相同文件或正在校验，请到模型管理查看',
        );
      } catch (error) {
        message.error(
          error instanceof Error
            ? error.message
            : '导入失败，请到模型管理检查上传任务',
        );
      } finally {
        importing.value = false;
      }
    },
  });
}
async function openAssetContent(asset: PlatformAsset) {
  const result = await getAssetDownloadApi(asset.id);
  if (result.mode === 'url') {
    window.open(result.url, '_blank', 'noopener,noreferrer');
    return;
  }
  Modal.info({
    content: result.content,
    okText: '关闭',
    title: asset.name,
    width: 640,
  });
}

const openingImageAction = ref(false);
function imageActionUnavailable(key: string) {
  return lightboxAsset.value
    ? assetImageActionUnavailable(
        lightboxAsset.value,
        key,
        platformStore.applications
          .filter((app) => app.visible)
          .map((app) => app.key),
      )
    : '图片不可用';
}
async function useImageAction(key: string) {
  const asset = lightboxAsset.value;
  if (!asset || openingImageAction.value || imageActionUnavailable(key)) return;
  openingImageAction.value = true;
  try {
    const conversation = await createDesignConversationApi({
      projectId: asset.projectId,
    });
    await router.push({
      path: '/design',
      query: {
        conversationId: conversation.id,
        sourceAssetId: asset.id,
        assetAction: key,
      },
    });
    lightboxAsset.value = null;
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法进入图片编辑');
  } finally {
    openingImageAction.value = false;
  }
}

function openImagePreview(asset: PlatformAsset) {
  if (!canPreviewAsset(asset) || !assetPreviewUrls.get(asset.id)) return;
  lightboxAsset.value = asset;
}

function confirmDeleteAsset(asset: PlatformAsset) {
  Modal.confirm({
    cancelText: '取消',
    content: '删除后将从资产中心移除，相关历史任务血缘仍会保留。',
    okButtonProps: { danger: true },
    okText: '确认删除',
    onOk: async () => {
      deletingAssetId.value = asset.id;
      try {
        if (projectFilter.value === 'all') {
          await deleteAssetApi(asset.id);
          await refreshFilteredAssets();
        } else await platformStore.deleteAsset(asset.id);
        await closeAssetDetail();
        lightboxAsset.value = null;
        message.success('资产已删除');
      } finally {
        deletingAssetId.value = '';
      }
    },
    title: `删除“${asset.name}”？`,
  });
}

async function saveAssetName() {
  const asset = selectedAsset.value;
  const name = detailName.value.trim();
  if (!asset || !name) {
    message.warning('资产名称不能为空');
    return;
  }
  if (name === asset.name) return;
  detailNameSaving.value = true;
  try {
    selectedAsset.value = await platformStore.renameAsset(asset.id, name);
    await reloadAssets();
    message.success('资产名称已更新');
  } finally {
    detailNameSaving.value = false;
  }
}
</script>

<template>
  <main class="platform-page assets-page">
    <header class="asset-page-header platform-page-heading">
      <h1>资产中心</h1>
      <div class="asset-page-header__actions">
        <Select
          :value="projectFilter"
          :options="projectOptions"
          :loading="projectSwitching"
          :disabled="projectSwitching"
          aria-label="按项目筛选资产"
          class="asset-project-filter"
          show-search
          option-filter-prop="label"
          @change="(value) => selectProject(String(value))"
        />
        <Button
          :disabled="
            projectFilter === 'all' ||
            !platformStore.currentProjectId ||
            isFavoritesFolder
          "
          :title="projectFilter === 'all' ? '请先选择目标项目' : undefined"
          type="primary"
          @click="uploadOpen = true"
        >
          <IconifyIcon :icon="platformUiIcons.upload" />
          登记资产
        </Button>
      </div>
    </header>

    <div class="platform-content asset-browser">
      <nav class="asset-module-rail" aria-label="资产生成分类">
        <button
          v-for="item in assetGenerationModules"
          :key="item.key"
          type="button"
          :class="{
            active: moduleKey === item.key,
            'asset-module-rail__secondary': item.key === 'all',
          }"
          :aria-pressed="moduleKey === item.key"
          :data-asset-module="item.key"
          @click="selectModule(item.key)"
        >
          <IconifyIcon :icon="item.icon" />
          <span>{{ item.label }}</span>
        </button>
      </nav>
      <section
        class="asset-browser__content"
        aria-label="资产文件浏览器"
        :aria-busy="assetsLoading"
      >
        <div class="asset-command-bar">
          <div class="asset-search-group">
            <Select
              v-model:value="matchMode"
              aria-label="搜索匹配方式"
              :options="[
                { label: '模糊', value: 'fuzzy' },
                { label: '精准', value: 'exact' },
              ]"
            />
            <Input
              v-model:value="searchInput"
              allow-clear
              :maxlength="200"
              aria-label="搜索资产"
              placeholder="搜索名称、编号或标签"
              @press-enter="submitSearch"
            >
              <template #suffix>
                <button
                  class="asset-search-submit"
                  type="button"
                  aria-label="执行搜索"
                  @click="submitSearch"
                >
                  <IconifyIcon :icon="platformUiIcons.search" />
                </button>
              </template>
            </Input>
          </div>
          <Button
            :class="{ 'has-filters': activeFilterCount }"
            @click="filterOpen = true"
          >
            <IconifyIcon :icon="platformUiIcons.slidersHorizontal" />
            筛选
            <span v-if="activeFilterCount">{{ activeFilterCount }}</span>
          </Button>
          <Select
            v-model:value="sortValue"
            aria-label="资产排序"
            :options="sortOptions"
            class="asset-sort-filter"
          />
          <div class="asset-view-switch" aria-label="视图方式">
            <button
              :class="{ active: viewMode === 'grid' }"
              :aria-pressed="viewMode === 'grid'"
              aria-label="网格视图"
              type="button"
              @click="viewMode = 'grid'"
            >
              <IconifyIcon :icon="platformUiIcons.grid2x2" />
            </button>
            <button
              :class="{ active: viewMode === 'list' }"
              :aria-pressed="viewMode === 'list'"
              aria-label="列表视图"
              type="button"
              @click="viewMode = 'list'"
            >
              <IconifyIcon :icon="platformUiIcons.list" />
            </button>
          </div>
        </div>
        <div v-if="activeFilterCount || keyword" class="asset-active-filters">
          <span v-if="keyword">
            {{ matchMode === 'exact' ? '精准' : '模糊' }}：{{ keyword }}
          </span>
          <span v-if="typeFilter !== 'all'">
            {{ assetTypeLabels[typeFilter] }}
          </span>
          <span v-if="ownerFilter !== 'all'">
            {{
              memberOptions.find((item) => item.value === ownerFilter)?.label
            }}
          </span>
          <span v-if="sourceJobFilter !== 'all'">
            {{
              taskOptions.find((item) => item.value === sourceJobFilter)?.label
            }}
          </span>
          <span v-if="createdFrom || createdTo">
            {{ createdFrom || '不限' }} — {{ createdTo || '不限' }}
          </span>
          <button
            type="button"
            @click="
              resetFilters();
              searchInput = '';
              submitSearch();
            "
          >
            清除筛选
          </button>
        </div>
        <div class="asset-file-toolbar">
          <nav aria-label="资产文件夹路径" class="asset-breadcrumbs">
            <template
              v-for="(item, index) in breadcrumbs"
              :key="item.id ?? 'root'"
            >
              <IconifyIcon v-if="index" :icon="platformUiIcons.chevronRight" />
              <button type="button" @click="enterFolder(item.id)">
                {{ item.name }}
              </button>
            </template>
          </nav>
          <Button
            :disabled="Boolean(directoryHint)"
            :title="directoryHint || undefined"
            @click="openCreateFolder"
          >
            <IconifyIcon :icon="platformUiIcons.folderPlus" />
            新建文件夹
          </Button>
        </div>
        <p v-if="directoryHint" class="asset-scope-hint">
          {{ directoryHint }}。
        </p>
        <p v-if="assetsLoading" class="asset-scope-hint" role="status">
          正在加载资产…
        </p>
        <div v-if="loadError" class="asset-load-error" role="alert">
          {{ loadError }}
          <Button size="small" @click="refreshFilteredAssets">重试</Button>
        </div>

        <div v-if="currentFolders.length" class="asset-folder-grid">
          <article
            v-for="folder in currentFolders"
            :key="folder.id"
            :data-folder-id="folder.id"
            class="asset-folder-card"
            role="button"
            tabindex="0"
            @click="enterFolder(folder.id)"
            @keydown.enter="enterFolder(folder.id)"
          >
            <IconifyIcon
              :icon="
                folder.kind === 'favorites'
                  ? platformUiIcons.star
                  : platformUiIcons.folder
              "
            />
            <span>
              <strong>{{ folder.name }}</strong>
              <small>
                {{
                  moduleKey === 'all'
                    ? `${assetCategoryLabel(folder.generationCategory)} · `
                    : ''
                }}{{ folder.assetCount }} 项资产
              </small>
            </span>
            <div v-if="folder.kind === 'normal'">
              <button
                :aria-label="`重命名文件夹${folder.name}`"
                type="button"
                @click.stop="openRenameFolder(folder.id, folder.name)"
              >
                <IconifyIcon :icon="platformUiIcons.pencil" />
              </button>
              <button
                :aria-label="`删除文件夹${folder.name}`"
                type="button"
                @click.stop="confirmDeleteFolder(folder.id, folder.name)"
              >
                <IconifyIcon :icon="platformUiIcons.trash2" />
              </button>
            </div>
          </article>
        </div>

        <div class="asset-results-heading">
          <span>
            {{ currentFolder?.name ?? moduleLabel }} ·
            <template v-if="archivedSampleCount">
              共 {{ allProjectAssets.length }} 项资产，显示
              {{ filteredAssets.length }} 项（已隐藏
              {{ archivedSampleCount }} 项部署验收样本）
            </template>
            <template v-else>{{ filteredAssets.length }} 项资产</template>
          </span>
          <Button
            size="small"
            type="text"
            :disabled="!filteredAssets.length || assetsLoading"
            @click="toggleSelectAll"
          >
            {{
              selectedAssetIds.length ===
                Math.min(filteredAssets.length, 200) && filteredAssets.length
                ? '取消全选'
                : '全选'
            }}
          </Button>
        </div>
        <div v-if="selectedAssetIds.length" class="asset-batch-bar">
          <strong>已选择 {{ selectedAssetIds.length }} 项</strong>
          <Button @click="clearAssetSelection">
            <IconifyIcon :icon="platformUiIcons.close" />
            取消选择
          </Button>
          <Button
            :disabled="Boolean(batchHint)"
            :title="batchHint || undefined"
            @click="openBatch('move')"
          >
            <IconifyIcon :icon="platformUiIcons.folderInput" />
            移动到
          </Button>
          <Button
            :disabled="Boolean(batchHint)"
            :title="batchHint || undefined"
            @click="openBatch('copy')"
          >
            <IconifyIcon :icon="platformUiIcons.copy" />
            复制到
          </Button>
          <span v-if="batchHint" class="asset-scope-hint">{{ batchHint }}</span>
          <Button danger @click="confirmBatchDelete">
            <IconifyIcon :icon="platformUiIcons.trash2" />
            删除
          </Button>
        </div>

        <div
          v-if="filteredAssets.length"
          :class="viewMode === 'list' ? 'asset-list' : 'asset-grid'"
        >
          <article
            v-for="asset in pagedAssets"
            :key="asset.id"
            :data-asset-id="asset.id"
            class="asset-card"
            tabindex="0"
            @click="openAssetDetail(asset)"
            @keydown.enter="openAssetDetail(asset)"
          >
            <Checkbox
              :checked="selectedAssetIds.includes(asset.id)"
              :class="{
                'is-selected': selectedAssetIds.includes(asset.id),
              }"
              :aria-label="`选择资产${asset.name}`"
              class="asset-card__select asset-card__corner-action"
              @click.stop
              @change="
                toggleAssetSelection(asset.id, Boolean($event.target.checked))
              "
            />
            <div
              :class="{ 'has-image-preview': canPreviewAsset(asset) }"
              class="asset-card__preview"
              :style="{ '--asset-accent': asset.accent }"
            >
              <img
                v-if="
                  assetPreviewStatuses.get(asset.id) === 'ready' &&
                  assetPreviewUrls.get(asset.id)
                "
                :alt="`${asset.name} 缩略图`"
                :src="assetPreviewUrls.get(asset.id)"
                class="asset-card__image"
                title="点击查看完整图片"
                decoding="async"
                loading="lazy"
                @error="handleAssetPreviewError(asset.id)"
                @click.stop="openImagePreview(asset)"
              />
              <div
                v-else-if="canPreviewAsset(asset)"
                class="asset-preview-state"
              >
                <IconifyIcon
                  :class="{
                    'is-loading':
                      assetPreviewStatuses.get(asset.id) !== 'error',
                  }"
                  :icon="
                    assetPreviewStatuses.get(asset.id) === 'error'
                      ? platformUiIcons.imageOff
                      : platformUiIcons.loaderCircle
                  "
                />
                <small>
                  {{
                    assetPreviewStatuses.get(asset.id) === 'error'
                      ? '图片预览暂不可用'
                      : '正在加载图片'
                  }}
                </small>
              </div>
              <IconifyIcon v-else :icon="assetTypeIcons[asset.type]" />
              <button
                :aria-label="asset.favorite ? '取消收藏' : '收藏资产'"
                :class="{
                  'is-favorite': asset.favorite,
                  'is-updating': favoriteUpdatingIds.has(asset.id),
                }"
                :disabled="favoriteUpdatingIds.has(asset.id)"
                :title="asset.favorite ? '取消收藏' : '收藏资产'"
                class="asset-card__favorite asset-card__corner-action"
                type="button"
                @click.stop="toggleAssetFavorite(asset)"
              >
                <IconifyIcon :icon="platformUiIcons.star" />
              </button>
            </div>
            <div class="asset-card__body">
              <h2 :title="asset.name">{{ asset.name }}</h2>
              <div
                class="asset-card__summary"
                :title="`${asset.publicId} · ${asset.sourceJobPublicId ?? '用户上传'} · ${asset.owner}`"
              >
                <span>{{ assetCategoryLabel(asset.generationCategory) }}</span>
                <span>
                  {{ asset.sourceJobPublicId ?? assetTypeLabels[asset.type] }}
                </span>
                <time :datetime="asset.createdAt">
                  {{ new Date(asset.createdAt).toLocaleDateString('zh-CN') }}
                </time>
              </div>
              <small v-if="projectFilter === 'all'" class="asset-project-name">
                {{
                  platformStore.projects.find(
                    (project) => project.id === asset.projectId,
                  )?.name
                }}
              </small>
              <div v-if="viewMode === 'list'" class="asset-list-extra">
                <code>{{ asset.publicId }}</code>
                <span>{{ asset.owner }}</span>
                <span>{{ asset.size }}</span>
              </div>
            </div>
          </article>
        </div>
        <div v-else-if="!assetsLoading && !loadError" class="rail-empty">
          <div>
            <IconifyIcon
              class="empty-icon"
              :icon="platformUiIcons.packageOpen"
            />
            <p>没有符合条件的资产</p>
            <small>调整筛选条件，或者登记一项新资产。</small>
          </div>
        </div>
        <footer v-if="filteredAssets.length" class="asset-pagination">
          <Pagination
            v-model:current="page"
            v-model:page-size="pageSize"
            :total="filteredAssets.length"
            :page-size-options="['12', '24', '48']"
            show-size-changer
            :show-total="(total) => `共 ${total} 项`"
          />
        </footer>
      </section>
    </div>

    <Drawer
      v-model:open="filterOpen"
      title="筛选资产"
      :width="360"
      class="asset-filter-drawer"
    >
      <div class="asset-filter-fields">
        <label>
          <span>文件类型</span>
          <Select
            v-model:value="typeFilter"
            aria-label="按文件类型筛选"
            :options="typeOptions"
          />
        </label>
        <label>
          <span>来源任务</span>
          <Select
            v-model:value="sourceJobFilter"
            aria-label="按来源任务筛选"
            :options="taskOptions"
            show-search
            option-filter-prop="label"
          />
        </label>
        <label>
          <span>创建人</span>
          <Select
            v-model:value="ownerFilter"
            aria-label="按创建人筛选"
            :options="memberOptions"
            show-search
            option-filter-prop="label"
          />
        </label>
        <label>
          <span>开始日期</span>
          <Input
            v-model:value="createdFrom"
            type="date"
            aria-label="开始日期"
            :max="createdTo || undefined"
          />
        </label>
        <label>
          <span>结束日期</span>
          <Input
            v-model:value="createdTo"
            type="date"
            aria-label="结束日期"
            :min="createdFrom || undefined"
          />
        </label>
        <p>
          时间范围包含开始及结束日期。精准搜索按完整名称、编号、创建人或单个标签匹配，不区分英文大小写。
        </p>
      </div>
      <template #footer>
        <div class="asset-filter-footer">
          <Button @click="resetFilters">重置</Button>
          <Button type="primary" @click="filterOpen = false">完成</Button>
        </div>
      </template>
    </Drawer>

    <Modal
      v-model:open="folderModalOpen"
      :title="folderEditingId ? '重命名文件夹' : '新建文件夹'"
      :ok-button-props="{ disabled: !folderName.trim() }"
      :ok-text="folderEditingId ? '保存' : '创建'"
      @ok="saveFolder"
    >
      <p v-if="!folderEditingId">
        创建位置：{{ platformStore.currentProject?.name }} /
        {{
          currentFolder
            ? folderPathLabel(currentFolder.id)
            : `${assetCategoryLabel(selectedGenerationCategory)}根目录`
        }}
      </p>
      <Input
        v-model:value="folderName"
        :maxlength="120"
        placeholder="输入文件夹名称"
        @press-enter="saveFolder"
      />
    </Modal>

    <Modal
      v-model:open="batchModalOpen"
      :confirm-loading="batchSubmitting"
      :ok-text="batchOperation === 'move' ? '移动' : '复制'"
      :title="batchOperation === 'move' ? '移动所选资产' : '复制所选资产'"
      @ok="submitBatch"
    >
      <p>
        仅在{{
          assetCategoryLabel(batchCategory.category)
        }}大类内整理。复制会创建独立资产。
      </p>
      <Select
        :options="folderOptions"
        :value="batchTargetFolderId ?? ''"
        class="w-full"
        @change="
          (value) => (batchTargetFolderId = value === '' ? null : String(value))
        "
      />
    </Modal>

    <Drawer
      :open="Boolean(selectedAsset)"
      :title="selectedAsset?.name"
      :width="selectedAsset?.type === 'model3d' ? 980 : 420"
      @close="closeAssetDetail"
    >
      <template v-if="selectedAsset">
        <div class="asset-detail-name-editor">
          <label for="asset-detail-name">资产名称</label>
          <div>
            <Input
              id="asset-detail-name"
              v-model:value="detailName"
              :maxlength="200"
              @keydown.enter="saveAssetName"
            />
            <Button
              :disabled="
                !detailName.trim() || detailName.trim() === selectedAsset.name
              "
              :loading="detailNameSaving"
              type="primary"
              @click="saveAssetName"
            >
              保存名称
            </Button>
          </div>
        </div>
        <div
          :class="{
            'has-image-preview': canPreviewAsset(selectedAsset),
          }"
          class="asset-detail-preview"
          :style="{ '--asset-accent': selectedAsset.accent }"
        >
          <img
            v-if="
              assetPreviewStatuses.get(selectedAsset.id) === 'ready' &&
              assetPreviewUrls.get(selectedAsset.id)
            "
            :alt="`${selectedAsset.name} 预览图`"
            :src="assetPreviewUrls.get(selectedAsset.id)"
            class="asset-detail-preview__image"
            @error="handleAssetPreviewError(selectedAsset.id)"
            @click="openImagePreview(selectedAsset)"
          />
          <AssetTextPreview
            v-else-if="selectedAsset.type === 'text'"
            :asset-id="selectedAsset.id"
          />
          <pre
            v-else-if="detailPreviewText"
            class="asset-detail-preview__text"
            >{{ detailPreviewText }}</pre>
          <video
            v-else-if="selectedAsset.type === 'video' && detailPreviewUrl"
            :src="detailPreviewUrl"
            class="asset-detail-preview__media"
            controls
            preload="metadata"
          ></video>
          <audio
            v-else-if="selectedAsset.type === 'audio' && detailPreviewUrl"
            :src="detailPreviewUrl"
            class="asset-detail-preview__audio"
            controls
            preload="metadata"
          ></audio>
          <iframe
            v-else-if="
              selectedAsset.mimeType === 'application/pdf' && detailPreviewUrl
            "
            :src="detailPreviewUrl"
            class="asset-detail-preview__document"
            title="资产文档预览"
          ></iframe>
          <AssetModelPreview
            v-else-if="selectedAsset.type === 'model3d'"
            :asset-id="selectedAsset.id"
            :format="selectedAsset.format"
            :name="selectedAsset.name"
          />
          <div
            v-else-if="detailPreviewLoading"
            class="asset-preview-state asset-detail-preview__state"
          >
            <IconifyIcon
              class="is-loading"
              :icon="platformUiIcons.loaderCircle"
            />
            <small>正在读取资产内容</small>
          </div>
          <div
            v-else-if="canPreviewAsset(selectedAsset)"
            class="asset-preview-state asset-detail-preview__state"
          >
            <IconifyIcon
              :class="{
                'is-loading':
                  assetPreviewStatuses.get(selectedAsset.id) !== 'error',
              }"
              :icon="
                assetPreviewStatuses.get(selectedAsset.id) === 'error'
                  ? platformUiIcons.imageOff
                  : platformUiIcons.loaderCircle
              "
            />
            <small>
              {{
                assetPreviewStatuses.get(selectedAsset.id) === 'error'
                  ? '图片预览暂不可用'
                  : '正在加载图片'
              }}
            </small>
          </div>
          <div v-else class="asset-preview-state asset-detail-preview__state">
            <IconifyIcon :icon="assetTypeIcons[selectedAsset.type]" />
            <small v-if="detailPreviewUnsupported">当前格式请下载后查看</small>
          </div>
          <span class="asset-detail-preview__format">
            {{ selectedAsset.format }}
          </span>
        </div>
        <div class="asset-detail-grid">
          <div>
            <span>资产 ID</span>
            <strong>{{ selectedAsset.publicId }}</strong>
          </div>
          <div>
            <span>文件类型</span>
            <strong>{{ assetTypeLabels[selectedAsset.type] }}</strong>
          </div>
          <div>
            <span>文件大小</span>
            <strong>{{ selectedAsset.size }}</strong>
          </div>
          <div>
            <span>版本</span>
            <strong>V{{ selectedAsset.version }}</strong>
          </div>
          <div>
            <span>创建人</span>
            <strong>
              {{ selectedAsset.owner }} · {{ selectedAsset.ownerPublicId }}
            </strong>
          </div>
          <div>
            <span>来源</span>
            <strong>
              {{ selectedAsset.source === 'upload' ? '用户上传' : '应用输出' }}
            </strong>
          </div>
          <div>
            <span>创建时间</span>
            <time :datetime="selectedAsset.createdAt">
              {{ new Date(selectedAsset.createdAt).toLocaleString('zh-CN') }}
            </time>
          </div>
        </div>
        <div class="asset-lineage">
          <div class="rail-section-label">来源追踪</div>
          <p>
            {{
              selectedAsset.sourceAppKey
                ? `由应用 ${selectedAsset.sourceAppKey} 生成`
                : '用户直接上传到当前项目'
            }}
          </p>
          <small v-if="selectedAsset.sourceJobId">
            来源任务：{{
              selectedAsset.sourceJobPublicId ?? selectedAsset.sourceJobId
            }}
          </small>
        </div>
        <section v-if="isTrainedLora(selectedAsset)" class="training-import">
          <p>
            训练产物已保存到项目。管理员导入共享模型库并通过校验后，可在兼容工作流的
            LoRA 菜单中选择。
          </p>
          <template v-if="userStore.userRoles.includes('admin')">
            <Button
              :loading="importing"
              block
              @click="confirmImport(selectedAsset)"
            >
              导入共享模型库
            </Button>
            <Button
              block
              type="link"
              @click="router.push('/administration/models')"
            >
              查看模型管理
            </Button>
          </template>
        </section>
        <Button
          block
          class="mt-4"
          type="primary"
          @click="openAssetContent(selectedAsset)"
        >
          {{ selectedAsset.type === 'text' ? '查看文本' : '下载文件' }}
        </Button>
        <Button
          block
          class="mt-2"
          danger
          :loading="deletingAssetId === selectedAsset.id"
          @click="confirmDeleteAsset(selectedAsset)"
        >
          <IconifyIcon :icon="platformUiIcons.trash2" />
          删除资产
        </Button>
      </template>
    </Drawer>

    <ImageLightbox
      :open="Boolean(lightboxAsset)"
      :title="lightboxAsset?.name"
      :url="lightboxAsset ? assetPreviewUrls.get(lightboxAsset.id) : undefined"
      @update:open="lightboxAsset = null"
    >
      <template #actions>
        <div class="asset-image-actions" aria-label="图片操作">
          <Tooltip
            v-for="action in assetImageActions"
            :key="action.key"
            :title="imageActionUnavailable(action.key) || action.label"
          >
            <span>
              <button
                type="button"
                :aria-label="action.label"
                :disabled="
                  openingImageAction ||
                  Boolean(imageActionUnavailable(action.key))
                "
                @click="useImageAction(action.key)"
              >
                <ComfyMaskIcon v-if="action.key === 'mask'" :size="16" />
                <IconifyIcon v-else :icon="action.icon" />
              </button>
            </span>
          </Tooltip>
        </div>
      </template>
    </ImageLightbox>

    <Modal
      v-model:open="uploadOpen"
      :confirm-loading="uploadSubmitting"
      ok-text="登记资产"
      title="登记项目资产"
      @cancel="resetUploadForm"
      @ok="registerAsset"
    >
      <div class="asset-upload-form">
        <p>
          保存至：{{
            currentFolder
              ? folderPathLabel(currentFolder.id)
              : assetCategoryLabel(selectedGenerationCategory)
          }}
          · {{ platformStore.currentProject?.name }}
        </p>
        <label>
          <span class="form-field-label">资产名称</span>
          <Input
            v-model:value="uploadName"
            placeholder="输入清晰、可检索的名称"
          />
        </label>
        <label>
          <span class="form-field-label">文件类型</span>
          <Select
            v-model:value="uploadType"
            :options="uploadTypeOptions"
            class="w-full"
          />
        </label>
        <label v-if="uploadType === 'text'">
          <span class="form-field-label">文本内容</span>
          <Textarea
            v-model:value="uploadText"
            :rows="7"
            placeholder="输入设计说明、提示词、规范或其他项目文本"
          />
        </label>
        <label v-else class="upload-file-field">
          <span class="form-field-label">
            项目文件
            <em>必填</em>
          </span>
          <input
            ref="uploadFileInput"
            :accept="uploadFileAccept"
            class="upload-file-input"
            type="file"
            @change="handleFileChange"
          />
          <span
            :class="{ 'is-selected': uploadFile }"
            class="upload-file-picker"
          >
            <span class="upload-file-icon">
              <IconifyIcon
                :icon="
                  uploadFile
                    ? platformUiIcons.fileCheck2
                    : platformUiIcons.upload
                "
              />
            </span>
            <span class="upload-file-copy">
              <strong>{{ uploadFile ? '文件已选择' : '上传项目文件' }}</strong>
              <small v-if="uploadFile" class="upload-file-meta">
                <b>{{ uploadFile.name }}</b>
                <span>{{ formatFileSize(uploadFile.size) }}</span>
              </small>
              <small v-else>
                选择与文件类型匹配的图片、视频、文档、模型或压缩包
              </small>
            </span>
            <span class="upload-file-action">
              {{ uploadFile ? '重新选择' : '点击选择文件' }}
            </span>
          </span>
        </label>
        <div class="upload-placeholder">
          <IconifyIcon :icon="platformUiIcons.upload" />
          <div>
            <strong>文件将保存到平台对象存储</strong>
            <p>
              数据库记录版本、来源、大小和权限；二进制内容不写入浏览器缓存。
            </p>
          </div>
        </div>
      </div>
    </Modal>
  </main>
</template>

<style scoped>
.asset-file-toolbar,
.asset-file-actions,
.asset-breadcrumbs,
.asset-batch-bar,
.asset-folder-card,
.asset-folder-card > div,
.asset-view-switch {
  display: flex;
  align-items: center;
}

.asset-file-actions,
.asset-batch-bar {
  gap: 8px;
}

.asset-breadcrumbs button,
.asset-view-switch button,
.asset-folder-card button {
  padding: 5px;
  color: inherit;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 6px;
}

.asset-breadcrumbs button:last-child {
  font-weight: 700;
  color: var(--rail-theme-text, #273139);
}

.asset-view-switch {
  padding: 3px;
  background: var(--rail-theme-surface, #f3f5f6);
  border-radius: 8px;
}

.asset-view-switch button.active {
  color: var(--rail-red);
  background: var(--rail-theme-surface, #fff);
  box-shadow: 0 1px 4px rgb(31 42 49 / 12%);
}

.asset-folder-card:hover {
  border-color: #d69ba5;
  box-shadow: 0 5px 16px rgb(31 42 49 / 7%);
}

.asset-folder-card strong,
.asset-folder-card small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.asset-folder-card small {
  color: var(--rail-theme-secondary, #8a939c);
}

.asset-folder-card > div {
  gap: 2px;
  opacity: 0;
}

.asset-folder-card:hover > div,
.asset-folder-card:focus-within > div {
  opacity: 1;
}

.asset-batch-bar strong {
  margin-right: auto;
}

.asset-card__corner-action {
  position: absolute;
  z-index: 3;
  display: grid;
  width: 30px;
  height: 30px;
  padding: 0;
  color: var(--rail-ink);
  cursor: pointer;
  background: rgb(255 255 255 / 88%);
  border: 1px solid rgb(255 255 255 / 70%);
  border-radius: 7px;
  opacity: 0;
  transition:
    color 150ms ease,
    background-color 150ms ease,
    opacity 150ms ease,
    transform 150ms ease;
}

.asset-card__select {
  top: 10px;
  left: 10px;
  place-items: center;
  margin: 0;
}

.asset-card:hover .asset-card__corner-action,
.asset-card:focus-within .asset-card__corner-action,
.asset-card__corner-action.is-selected,
.asset-card__corner-action.is-favorite {
  opacity: 1;
}

.asset-card__corner-action:hover,
.asset-card__corner-action:focus-visible {
  color: var(--rail-red);
  outline: none;
  background: var(--rail-theme-surface, #fff);
  transform: translateY(-1px);
}

.asset-card__select :deep(.ant-checkbox-inner) {
  width: 16px;
  height: 16px;
  background: var(--rail-theme-surface, #fff);
  border: 1.5px solid var(--rail-theme-border, #20262c);
  border-radius: 50%;
}

.asset-card__select :deep(.ant-checkbox) {
  position: absolute;
  top: 50%;
  left: 50%;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  line-height: 1;
  transform: translate(-50%, -50%);
}

.asset-card__select:hover :deep(.ant-checkbox-inner),
.asset-card__select :deep(.ant-checkbox:hover .ant-checkbox-inner) {
  border-color: var(--rail-theme-border, #20262c);
}

.asset-card__select :deep(.ant-checkbox-checked .ant-checkbox-inner) {
  background: var(--rail-theme-solid-accent, var(--rail-red));
  border-color: var(--rail-theme-border, #20262c);
}

.asset-card__select :deep(.ant-checkbox + span) {
  display: none;
}

.asset-list .asset-card__type,
.asset-list .asset-card h2,
.asset-list .asset-card p,
.asset-list .asset-card__tags,
.asset-list .asset-card__meta {
  margin: 0;
}

.asset-filters {
  display: grid;
  flex: 1;
  grid-template-columns:
    minmax(180px, 1.2fr) minmax(200px, 1.4fr) minmax(120px, 0.8fr)
    minmax(150px, 1fr) minmax(170px, 1fr);
  gap: 10px;
  min-width: 0;
}

.asset-filters > * {
  width: 100%;
  min-width: 0;
}

.asset-total {
  font-size: 12px;
  color: var(--rail-steel);
}

.asset-card:hover,
.asset-card:focus-visible {
  outline: none;
  border-color: var(--rail-theme-border, #cc9da5);
  box-shadow: var(--rail-shadow);
  transform: translateY(-2px);
}

.asset-card__preview::after {
  position: absolute;
  right: -28px;
  bottom: -36px;
  width: 120px;
  height: 120px;
  content: '';
  border: 18px solid rgb(255 255 255 / 18%);
  border-radius: 50%;
}

.asset-card__preview.has-image-preview {
  color: var(--rail-steel);
  background: var(--rail-theme-surface, #fff);
}

.asset-card__preview.has-image-preview::after {
  display: none;
}

.asset-card__image {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.asset-preview-state {
  position: relative;
  z-index: 1;
  display: grid;
  gap: 8px;
  place-items: center;
  font-size: 24px;
  color: var(--rail-steel);
}

.asset-preview-state small {
  font-size: var(--rail-font-caption);
  font-weight: 600;
}

.asset-preview-state .is-loading {
  animation: asset-preview-spin 900ms linear infinite;
}

.asset-card__favorite {
  top: 10px;
  right: 10px;
  place-items: center;
}

.asset-card__favorite svg {
  width: var(--rail-icon-sm);
  height: var(--rail-icon-sm);
}

.asset-card__favorite.is-favorite {
  color: #fff;
  background: var(--rail-theme-solid-accent, var(--rail-red));
  border-color: var(--rail-red);
}

.asset-card__favorite.is-favorite svg {
  fill: currentcolor;
}

.asset-card__favorite.is-updating {
  cursor: wait;
  opacity: 0.62;
}

.asset-card__type {
  font-size: var(--rail-font-caption);
  font-weight: 700;
  color: var(--rail-red);
  letter-spacing: 0.08em;
}

.asset-card__body > code {
  display: block;
  margin-bottom: 4px;
  font-size: var(--rail-font-caption);
  color: var(--rail-steel);
}

.asset-card p {
  display: -webkit-box;
  min-height: 16px;
  margin: 0;
  overflow: hidden;
  -webkit-line-clamp: 1;
  font-size: var(--rail-font-caption);
  line-height: 1.5;
  color: var(--rail-steel);
  -webkit-box-orient: vertical;
}

.asset-card__tags {
  display: flex;
  gap: 4px;
  height: 22px;
  margin-top: 6px;
  overflow: hidden;
}

.asset-card__tags :deep(.ant-tag) {
  margin: 0;
  font-size: var(--rail-font-caption);
  line-height: 20px;
}

.asset-card__meta {
  display: flex;
  gap: 6px;
  justify-content: space-between;
  padding-top: 7px;
  margin-top: 8px;
  overflow: hidden;
  font-size: var(--rail-font-caption);
  color: var(--rail-theme-secondary, #87909a);
  border-top: 1px solid var(--rail-line);
}

.asset-card__meta span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.asset-grid .asset-card__body {
  display: block;
  padding: 12px 14px;
}

.asset-grid .asset-card__type,
.asset-grid .asset-card__body > code {
  align-self: center;
}

.asset-grid .asset-card__body > code {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: right;
  white-space: nowrap;
}

.asset-grid .asset-card h2,
.asset-grid .asset-card__tags {
  grid-column: 1 / -1;
}

.asset-grid .asset-card h2 {
  margin: 0;
}

.asset-grid .asset-card p,
.asset-grid .asset-card__meta {
  display: none;
}

.asset-grid .asset-card__tags {
  margin-top: 1px;
}

.empty-icon {
  margin-bottom: 10px;
  font-size: 34px;
}

.asset-detail-preview {
  position: relative;
  display: grid;
  place-items: center;
  height: 220px;
  margin-bottom: 22px;
  font-size: 64px;
  color: #fff;
  background:
    linear-gradient(145deg, rgb(255 255 255 / 38%), transparent 48%),
    var(--asset-accent);
  border-radius: 12px;
}

.asset-detail-preview:has(.model3d-viewer) {
  display: block;
  height: auto;
  max-height: none;
  padding: 0;
  overflow: visible;
  background: transparent;
  border: 0;
}

.asset-detail-name-editor {
  display: grid;
  gap: 7px;
  margin-bottom: 14px;
}

.asset-detail-name-editor > label {
  font-size: 12px;
  font-weight: 650;
  color: var(--rail-steel);
}

.asset-detail-name-editor > div {
  display: flex;
  gap: 8px;
}

.asset-detail-name-editor :deep(.ant-input) {
  flex: 1;
}

.asset-detail-preview:has(.asset-detail-preview__text),
.asset-detail-preview:has(.asset-detail-preview__media),
.asset-detail-preview:has(.asset-detail-preview__document) {
  height: min(56vh, 520px);
  overflow: hidden;
  color: var(--rail-ink);
  background: var(--rail-theme-surface, #f4f6f7);
  border: 1px solid var(--rail-line);
}

.asset-detail-preview__text {
  width: 100%;
  height: 100%;
  padding: 22px;
  margin: 0;
  overflow: auto;
  font-family: 'Noto Sans SC', 'Microsoft YaHei', sans-serif;
  font-size: 13px;
  line-height: 1.8;
  color: var(--rail-ink);
  white-space: pre-wrap;
}

.asset-detail-preview__media,
.asset-detail-preview__document {
  width: 100%;
  height: 100%;
  border: 0;
}

.asset-detail-preview__media {
  object-fit: contain;
  background: var(--rail-theme-surface, #11171b);
}

.asset-detail-preview__audio {
  width: calc(100% - 32px);
}

.asset-detail-preview.has-image-preview {
  overflow: hidden;
  color: var(--rail-steel);
  background: var(--rail-theme-surface, #fff);
}

.asset-detail-preview__image {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.asset-detail-preview__state {
  font-size: 34px;
}

.asset-detail-preview__format {
  position: absolute;
  right: 14px;
  bottom: 12px;
  z-index: 2;
  padding: 4px 7px;
  font-size: 11px;
  font-weight: 700;
  color: #fff;
  background: rgb(24 28 32 / 55%);
  border-radius: 5px;
}

@keyframes asset-preview-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .asset-card__image {
    transition: none;
  }

  .asset-preview-state .is-loading {
    animation: none;
  }
}

.asset-detail-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}

.asset-detail-grid div {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.asset-detail-grid span {
  font-size: var(--rail-font-caption);
  color: var(--rail-steel);
}

.asset-detail-grid strong {
  font-size: 12px;
}

.asset-lineage {
  padding: 16px;
  margin-top: 24px;
  background: var(--rail-mist);
  border-radius: 10px;
}

.asset-lineage p {
  margin: 8px 0 4px;
  font-size: 12px;
}

.asset-lineage small {
  font-size: var(--rail-font-caption);
  line-height: 1.5;
  color: var(--rail-steel);
}

.asset-upload-form {
  display: grid;
  gap: 18px;
  padding-top: 8px;
}

.asset-upload-form label {
  display: grid;
  gap: 7px;
}

.form-field-label {
  font-size: 12px;
  font-weight: 650;
}

.form-field-label em {
  margin-left: 5px;
  font-size: var(--rail-font-caption);
  font-style: normal;
  font-weight: 600;
  color: var(--rail-red);
}

.upload-file-field {
  position: relative;
}

.upload-file-input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  opacity: 0;
}

.upload-file-picker {
  display: grid;
  grid-template-columns: 48px minmax(0, 1fr) auto;
  gap: 14px;
  align-items: center;
  min-height: 108px;
  padding: 18px;
  cursor: pointer;
  background: linear-gradient(
    110deg,
    var(--rail-red-soft),
    var(--rail-theme-surface, #fff) 58%
  );
  border: 2px dashed var(--rail-theme-border, #c9ced4);
  border-radius: 12px;
  box-shadow: inset 3px 0 var(--rail-red);
  transition:
    border-color 160ms ease,
    box-shadow 160ms ease,
    transform 160ms ease;
}

.upload-file-picker:hover {
  border-color: var(--rail-red);
  box-shadow:
    inset 3px 0 var(--rail-red),
    0 8px 24px rgb(185 28 50 / 10%);
  transform: translateY(-1px);
}

.upload-file-field:focus-within .upload-file-picker {
  outline: 3px solid rgb(185 28 50 / 18%);
  outline-offset: 2px;
  border-color: var(--rail-red);
}

.upload-file-picker.is-selected {
  background: var(--rail-theme-surface, #fff);
  border-color: var(--rail-red);
  border-style: solid;
}

.upload-file-icon {
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  font-size: 23px;
  color: var(--rail-red);
  background: var(--rail-red-soft);
  border-radius: 12px;
}

.upload-file-copy {
  display: grid;
  gap: 5px;
  min-width: 0;
}

.upload-file-copy strong {
  font-size: 14px;
  color: var(--rail-ink);
}

.upload-file-copy small {
  font-size: 11px;
  line-height: 1.45;
  color: var(--rail-steel);
}

.upload-file-meta {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
}

.upload-file-meta b {
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
  color: var(--rail-ink);
  white-space: nowrap;
}

.upload-file-meta span {
  flex: 0 0 auto;
}

.upload-file-action {
  padding: 8px 13px;
  font-size: 11px;
  font-weight: 650;
  color: #fff;
  white-space: nowrap;
  background: var(--rail-theme-solid-accent, var(--rail-red));
  border: 1px solid var(--rail-red);
  border-radius: 8px;
}

.is-selected .upload-file-action {
  color: var(--rail-red);
  background: var(--rail-theme-surface, #fff);
}

.upload-placeholder {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 16px;
  color: var(--rail-steel);
  background: var(--rail-mist);
  border: 1px dashed var(--rail-theme-border, #c9ced4);
  border-radius: 10px;
}

.upload-placeholder > svg {
  font-size: 24px;
}

.upload-placeholder strong {
  font-size: 12px;
  color: var(--rail-ink);
}

.upload-placeholder p {
  margin: 3px 0 0;
  font-size: var(--rail-font-caption);
}

@media (max-width: 1240px) {
  .asset-filters {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .asset-grid {
    grid-template-columns: repeat(3, 1fr);
  }
}

@media (max-width: 900px) {
  .asset-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}

@media (max-width: 640px) {
  .asset-grid {
    grid-template-columns: 1fr;
  }

  .asset-filters {
    flex-basis: 100%;
    grid-template-columns: 1fr;
    width: 100%;
  }

  .upload-file-picker {
    grid-template-columns: 40px minmax(0, 1fr);
    padding: 15px;
  }

  .upload-file-icon {
    width: 40px;
    height: 40px;
  }

  .upload-file-action {
    grid-column: 1 / -1;
    text-align: center;
  }
}

/* C 版：固定模块栏、单行工具条、轻量文件卡。 */
.training-import {
  padding: 12px;
  margin-top: 16px;
  font-size: 14px;
  line-height: 1.6;
  color: var(--rail-steel);
  background: var(--rail-mist);
  border: 1px solid var(--rail-line);
  border-radius: 8px;
}

.training-import p {
  margin: 0 0 10px;
}

.assets-page {
  padding: 24px;
  background: var(--rail-mist);
}

.asset-page-header {
  display: flex;
  gap: 20px;
  align-items: center;
  justify-content: space-between;
  max-width: 1680px;
  margin: 0 auto 22px;
}

.asset-page-header__actions {
  display: flex;
  gap: 12px;
  align-items: center;
  min-width: 0;
}

.asset-page-header .asset-project-filter {
  width: 280px;
}

.asset-browser {
  display: grid;
  grid-template-columns: 88px minmax(0, 1fr);
  max-width: 1680px;
  min-height: calc(100vh - 220px);
  background: var(--rail-theme-surface, #fff);
  border: 1px solid var(--rail-line);
  border-radius: 10px;
}

.asset-module-rail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 10px;
  border-right: 1px solid var(--rail-theme-border, #edf0f2);
}

.asset-module-rail button {
  display: flex;
  flex-direction: column;
  gap: 9px;
  align-items: center;
  justify-content: center;
  min-height: 76px;
  padding: 10px 4px;
  font-size: 13px;
  color: var(--rail-steel);
  cursor: pointer;
  border-radius: 8px;
}

.asset-module-rail button svg {
  width: 23px;
  height: 23px;
}

.asset-module-rail button:hover {
  background: var(--rail-theme-surface, #f6f7f8);
}

.asset-module-rail button.active {
  font-weight: 600;
  color: var(--rail-red);
  background: var(--rail-red-soft);
}

.asset-module-rail button.asset-module-rail__secondary {
  margin-top: 28px;
}

.asset-module-rail button:focus-visible,
.asset-search-submit:focus-visible {
  outline: 2px solid var(--rail-red);
  outline-offset: 2px;
}

.asset-browser__content {
  min-width: 0;
  padding: 20px 24px;
}

.asset-command-bar {
  display: flex;
  gap: 12px;
  align-items: center;
}

.asset-search-group {
  display: flex;
  flex: 1;
  min-width: 180px;
}

.asset-search-group > .ant-select {
  flex: 0 0 82px;
}

.asset-search-group > .ant-input-affix-wrapper {
  min-width: 0;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.asset-search-group :deep(.ant-select-selector) {
  border-right: 0;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.asset-search-submit {
  display: grid;
  place-items: center;
  color: var(--rail-steel);
  cursor: pointer;
}

.asset-command-bar .asset-sort-filter {
  flex-shrink: 0;
  width: 185px;
}

.asset-command-bar .has-filters {
  color: var(--rail-red);
  border-color: var(--rail-red);
}

.asset-file-toolbar {
  justify-content: space-between;
  min-height: 58px;
  padding: 20px 0 12px;
  border: 0;
  border-bottom: 1px solid var(--rail-line);
}

.asset-breadcrumbs {
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
  color: var(--rail-theme-secondary, #7a858c);
}

.asset-breadcrumbs button {
  max-width: 230px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.asset-active-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
  font-size: 12px;
}

.asset-active-filters span {
  max-width: 240px;
  padding: 3px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: var(--rail-theme-surface, #f4f5f6);
  border-radius: 4px;
}

.asset-active-filters button {
  color: var(--rail-red);
  cursor: pointer;
}

.asset-folder-grid {
  display: flex;
  flex-wrap: wrap;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  padding: 0 0 16px;
  border: 0;
}

.asset-folder-card {
  flex: 0 1 230px;
  gap: 10px;
  min-width: 170px;
  padding: 12px;
  cursor: pointer;
  border: 1px solid var(--rail-line);
  border-radius: 10px;
  box-shadow: none;
}

.asset-folder-card > span {
  display: grid;
  flex: 1;
  min-width: 0;
  margin-right: auto;
}

.asset-folder-card strong {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.asset-folder-card > svg {
  flex: none;
  font-size: 24px;
  color: var(--rail-steel);
}

.asset-results-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 40px;
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--rail-steel);
}

.asset-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 20px;
  padding: 0;
}

.asset-card {
  position: relative;
  overflow: hidden;
  cursor: pointer;
  background: var(--rail-theme-surface, #fff);
  border: 1px solid var(--rail-line);
  border-radius: 8px;
  box-shadow: none;
  transition:
    border-color 160ms ease,
    box-shadow 160ms ease,
    transform 160ms ease;
}

.asset-card:hover {
  box-shadow: 0 3px 12px rgb(28 35 43 / 6%);
  transform: none;
}

.asset-card__preview {
  position: relative;
  display: grid;
  place-items: center;
  min-height: 0;
  aspect-ratio: 16 / 10;
  overflow: hidden;
  font-size: 42px;
  color: var(--rail-theme-secondary, #8d97a2);
  background: var(--rail-theme-surface, #f3f5f7);
}

.asset-card__body {
  padding: 12px 14px;
}

.asset-card h2 {
  margin: 0 0 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
}

.asset-card__summary {
  display: flex;
  gap: 8px;
  align-items: center;
  overflow: hidden;
  font-size: 11px;
  color: var(--rail-theme-secondary, #858e99);
  white-space: nowrap;
}

.asset-card__summary span + span::before,
.asset-card__summary time::before {
  margin-right: 8px;
  content: '·';
}

.asset-card__summary span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.asset-project-name {
  display: block;
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 11px;
  color: var(--rail-steel);
  white-space: nowrap;
}

.asset-list {
  display: grid;
  gap: 10px;
  padding: 0;
  background: transparent;
}

.asset-list .asset-card {
  display: grid;
  grid-template-columns: 110px minmax(0, 1fr);
  min-height: 92px;
  border-radius: 8px;
}

.asset-list .asset-card__preview {
  height: auto;
  min-height: 92px;
  aspect-ratio: auto;
  border-radius: 0;
}

.asset-list .asset-card__body {
  display: block;
  grid-template-columns: minmax(180px, 1fr) minmax(200px, 1fr) auto;
  gap: 14px;
  align-items: center;
  min-width: 0;
}

.asset-list-extra {
  display: flex;
  gap: 18px;
  margin-top: 8px;
  font-size: 11px;
  color: var(--rail-steel);
}

.asset-list-extra code {
  margin: 0;
}

.asset-batch-bar {
  position: sticky;
  top: 0;
  z-index: 4;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 16px;
  margin-bottom: 14px;
  color: var(--rail-ink);
  background: var(--rail-theme-surface, #f8f1f2);
  border: 1px solid var(--rail-theme-border, #efd9dd);
  border-radius: 6px;
}

.asset-pagination {
  display: flex;
  justify-content: flex-end;
  margin-top: 24px;
}

.asset-scope-hint {
  padding: 4px 0 12px;
  margin: 0;
  font-size: 12px;
  color: var(--rail-steel);
}

.asset-load-error {
  padding: 16px 0;
  color: var(--rail-red);
}

.asset-filter-fields {
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.asset-filter-fields label {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.asset-filter-fields label > span {
  font-size: 13px;
}

.asset-filter-fields p {
  font-size: 12px;
  line-height: 1.8;
  color: var(--rail-steel);
}

.asset-filter-footer {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
}

@media (max-width: 1200px) {
  .asset-command-bar {
    flex-wrap: wrap;
  }

  .asset-search-group {
    flex-basis: calc(100% - 100px);
  }

  .asset-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
  }

  .asset-browser__content {
    padding: 16px;
  }
}

@media (max-width: 768px) {
  .assets-page {
    padding: 12px;
  }

  .asset-page-header {
    flex-wrap: wrap;
    gap: 12px;
    margin-bottom: 16px;
  }

  .asset-page-header__actions {
    width: 100%;
  }

  .asset-page-header .asset-project-filter {
    flex: 1;
    width: auto;
    min-width: 0;
  }

  .asset-browser {
    display: block;
  }

  .asset-module-rail {
    flex-direction: row;
    gap: 2px;
    padding: 6px;
    overflow-x: auto;
    border-right: 0;
    border-bottom: 1px solid var(--rail-line);
  }

  .asset-module-rail button {
    flex: 0 0 54px;
    gap: 5px;
    min-height: 60px;
    padding: 6px 2px;
    font-size: 12px;
  }

  .asset-module-rail button.asset-module-rail__secondary {
    margin-top: 0;
  }

  .asset-module-rail button svg {
    width: 19px;
    height: 19px;
  }

  .asset-browser__content {
    padding: 12px;
  }

  .asset-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }

  .asset-card__body {
    padding: 8px;
  }

  .asset-card h2 {
    font-size: 12px;
  }

  .asset-card__summary {
    flex-wrap: wrap;
    gap: 4px;
    font-size: 10px;
    white-space: normal;
  }

  .asset-card__summary time {
    display: none;
  }

  .asset-file-toolbar {
    flex-wrap: wrap;
    gap: 10px;
  }

  .asset-folder-card {
    flex-basis: 100%;
  }

  .asset-pagination {
    justify-content: center;
  }

  .asset-pagination :deep(.ant-pagination) {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    justify-content: center;
  }

  .asset-list-extra {
    flex-wrap: wrap;
    gap: 8px;
  }

  .asset-card__corner-action {
    opacity: 1;
  }
}
</style>

<style scoped>
.asset-image-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  justify-content: flex-end;
}

.asset-image-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  color: var(--rail-theme-secondary, #78838e);
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 6px;
}

.asset-image-actions button:hover {
  color: var(--rail-theme-accent, #bd1934);
  background: var(--rail-theme-surface, #fff1f3);
}

.asset-image-actions button:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}
</style>
