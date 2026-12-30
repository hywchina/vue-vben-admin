import type { ReportTemplateView } from '../utils/domain/capabilities/report/templates/schema';

import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';

import { SignJWT } from 'jose';

import { getConfig } from '../utils/config';
import { closeDatabase, useDatabase } from '../utils/database';
import { getStarterTemplate } from '../utils/domain/capabilities/report/templates/starters';
import { WORKFLOW_CATALOG } from '../utils/domain/workflows/catalog';
import { seedWorkflowCatalogEntry } from '../utils/domain/workflows/repository';
import { hashPassword } from '../utils/password';
import { deleteObject } from '../utils/storage';

interface ApiEnvelope<T> {
  code: number | string;
  data: T;
  message: string;
  requestId: string;
}

interface Session {
  cookie: string;
  id: string;
  token: string;
  username: string;
}

const apiUrl = (
  process.env.RAIL_API_URL ?? 'http://localhost:5320/api/v1'
).replace(/\/$/, '');
const runId = `integration-${randomUUID()}`;
const runStartedAt = new Date();
const requestIds: string[] = [];
const sessions: Session[] = [];
const heartbeatIds = ['comfy-', 'report-', 'lora-'].map(
  (prefix) => prefix + runId,
);
let requestSequence = 0;
let projectId: null | string = null;
const disposableProjectIds: string[] = [];
let conversationId: null | string = null;
let visibilityTestApplication: null | { key: string; visible: boolean } = null;
let promptTemplateCatalogBackup: null | {
  categories: unknown;
  revision: number;
  updatedAt: Date;
  updatedBy: null | string;
} = null;
const notificationIds: string[] = [];
const testUserIds: string[] = [];
let metadataWorkflowId: null | string = null;
const metadataWorkflowCode = `it-workflow-meta-${randomUUID()}`;

const avatarPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function apiRequest<T>(
  path: string,
  options: {
    body?: unknown;
    expectedStatus?: number;
    method?: string;
    session?: Session;
  } = {},
) {
  const requestId = `${runId}-${++requestSequence}`;
  requestIds.push(requestId);
  const headers = new Headers({
    Accept: 'application/json',
    'X-Request-ID': requestId,
  });
  if (options.body !== undefined)
    headers.set('Content-Type', 'application/json');
  if (options.session) {
    headers.set('Authorization', `Bearer ${options.session.token}`);
    if (options.session.cookie) headers.set('Cookie', options.session.cookie);
  }
  const response = await fetch(`${apiUrl}${path}`, {
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    headers,
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
  });
  const envelope = (await response.json()) as ApiEnvelope<T>;
  const expectedStatus = options.expectedStatus ?? 200;
  assert(
    response.status === expectedStatus,
    `${options.method ?? 'GET'} ${path} 预期 ${expectedStatus}，实际 ${response.status}：${envelope.message}`,
  );
  return { envelope, response };
}

async function apiMultipartRequest<T>(
  path: string,
  file: { bytes: Uint8Array; filename: string; mimeType: string },
  session: Session,
  expectedStatus = 200,
) {
  const requestId = `${runId}-${++requestSequence}`;
  requestIds.push(requestId);
  const headers = new Headers({
    Accept: 'application/json',
    Authorization: `Bearer ${session.token}`,
    'X-Request-ID': requestId,
  });
  if (session.cookie) headers.set('Cookie', session.cookie);
  const formData = new FormData();
  const blobBytes = new Uint8Array(file.bytes.byteLength);
  blobBytes.set(file.bytes);
  formData.append(
    'file',
    new Blob([blobBytes.buffer], { type: file.mimeType }),
    file.filename,
  );
  const response = await fetch(`${apiUrl}${path}`, {
    body: formData,
    headers,
    method: 'POST',
  });
  const envelope = (await response.json()) as ApiEnvelope<T>;
  assert(
    response.status === expectedStatus,
    `POST ${path} 预期 ${expectedStatus}，实际 ${response.status}：${envelope.message}`,
  );
  return { envelope, response };
}

async function login(username: string, password: string) {
  const { envelope, response } = await apiRequest<{ accessToken: string }>(
    '/auth/login',
    { body: { password, username } },
  );
  const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
  const temporary = {
    cookie,
    id: '',
    token: envelope.data.accessToken,
    username,
  };
  const { envelope: identity } = await apiRequest<{ id: string }>(
    '/user/info',
    { session: temporary },
  );
  const session = { ...temporary, id: identity.data.id };
  sessions.push(session);
  return session;
}

async function verifySessionRenewal(session: Session) {
  const expiredToken = await new SignJWT({
    roles: ['user'],
    username: session.username,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(session.id)
    .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
    .setExpirationTime(Math.floor(Date.now() / 1000) - 1)
    .sign(new TextEncoder().encode(getConfig().jwtSecret));
  await apiRequest('/user/info', {
    expectedStatus: 401,
    session: { ...session, token: expiredToken },
  });
  const previousCookie = session.cookie;
  const { envelope, response } = await apiRequest<string>('/auth/refresh', {
    method: 'POST',
    session: { ...session, token: expiredToken },
  });
  assert(
    typeof envelope.data === 'string' && envelope.data.length > 0,
    '续期必须返回访问令牌',
  );
  session.token = envelope.data;
  session.cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert(
    session.cookie && session.cookie !== previousCookie,
    '续期必须轮换刷新 Cookie',
  );
  await apiRequest('/user/info', { session });
  await apiRequest('/auth/refresh', {
    expectedStatus: 401,
    method: 'POST',
    session: { ...session, cookie: previousCookie },
  });
}

async function createTestAccount(roleCode: 'admin' | 'user', index: number) {
  const suffix = runId.replaceAll('-', '').slice(-16);
  const username = `rail_it_${suffix}_${index}`;
  const password = `RailIntegration${index}!2026`;
  const sql = useDatabase();
  const passwordHash = await hashPassword(password);
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (
      username, password_hash, real_name, department, email
    ) VALUES (
      ${username}, ${passwordHash}, ${`集成验收账号 ${index}`},
      '自动化验收', ${`${username}@rail.local`}
    )
    RETURNING id
  `;
  if (!user) throw new Error('创建集成验收账号失败');
  testUserIds.push(user.id);
  await sql`
    INSERT INTO user_roles (user_id, role_id)
    SELECT ${user.id}, id FROM roles WHERE code = ${roleCode}
  `;
  await sql`
    INSERT INTO user_preferences (user_id) VALUES (${user.id})
  `;
  return { password, username };
}

async function cleanup() {
  for (const session of sessions) {
    try {
      await apiRequest('/auth/logout', {
        method: 'POST',
        session,
      });
    } catch (error) {
      console.warn(`清理 ${session.username} 会话失败`, error);
    }
  }

  const sql = useDatabase();
  await sql`DELETE FROM worker_heartbeats WHERE instance_id IN ${sql(heartbeatIds)}`;
  if (metadataWorkflowId) {
    await sql`DELETE FROM capability_workflows WHERE capability_code = ${metadataWorkflowCode}`;
    await sql`DELETE FROM workflow_definitions WHERE id = ${metadataWorkflowId}`;
  }
  await sql`DELETE FROM applications WHERE key = ${metadataWorkflowCode}`;
  if (visibilityTestApplication) {
    await sql`
      UPDATE applications
      SET visible = ${visibilityTestApplication.visible}, updated_at = now()
      WHERE key = ${visibilityTestApplication.key}
    `;
  }
  if (promptTemplateCatalogBackup) {
    await sql`DELETE FROM design_prompt_template_versions WHERE design_mode = 'cmf' AND revision > ${promptTemplateCatalogBackup.revision}`;
    await sql`
      UPDATE design_prompt_template_catalogs
      SET
        categories = ${sql.json(
          JSON.parse(JSON.stringify(promptTemplateCatalogBackup.categories)),
        )},
        updated_by = ${promptTemplateCatalogBackup.updatedBy},
        revision = ${promptTemplateCatalogBackup.revision},
        updated_at = ${promptTemplateCatalogBackup.updatedAt}
      WHERE design_mode = 'cmf'
    `;
  }
  if (projectId) {
    const objects = await sql<{ objectKey: string }[]>`
      SELECT version.object_key AS "objectKey"
      FROM asset_versions version
      JOIN assets asset ON asset.id = version.asset_id
      WHERE asset.project_id = ANY(${[projectId, ...disposableProjectIds]})
        AND version.object_key IS NOT NULL
      UNION SELECT object_key FROM report_templates WHERE project_id = ANY(${[projectId, ...disposableProjectIds]})
      UNION SELECT template_snapshot->>'objectKey' FROM report_generation_executions execution JOIN jobs job ON job.id = execution.job_id WHERE job.project_id = ANY(${[projectId, ...disposableProjectIds]}) AND template_snapshot IS NOT NULL
    `;
    for (const object of objects) {
      await deleteObject(object.objectKey).catch((error) => {
        console.warn(`清理测试对象 ${object.objectKey} 失败`, error);
      });
    }
  }
  if (conversationId) {
    await sql`DELETE FROM ai_conversations WHERE id = ${conversationId}`;
  }
  const allProjectIds = [
    ...(projectId ? [projectId] : []),
    ...disposableProjectIds,
  ];
  if (allProjectIds.length > 0) {
    await sql`DELETE FROM jobs WHERE project_id = ANY(${allProjectIds})`;
    await sql`DELETE FROM report_templates WHERE project_id = ANY(${allProjectIds})`;
    await sql`DELETE FROM projects WHERE id = ANY(${allProjectIds})`;
  }
  if (notificationIds.length > 0) {
    await sql`DELETE FROM notifications WHERE id = ANY(${notificationIds})`;
  }
  if (requestIds.length > 0) {
    await sql`DELETE FROM audit_events WHERE request_id = ANY(${requestIds})`;
  }
  if (testUserIds.length > 0) {
    await sql`DELETE FROM business_id_aliases WHERE entity_type = 'USR' AND entity_id = ANY(${testUserIds}::uuid[])`;
    const avatars = await sql<{ objectKey: string }[]>`
      SELECT avatar_object_key AS "objectKey"
      FROM users
      WHERE id = ANY(${testUserIds}) AND avatar_object_key IS NOT NULL
    `;
    for (const avatar of avatars) {
      await deleteObject(avatar.objectKey).catch((error) => {
        console.warn(`清理测试头像 ${avatar.objectKey} 失败`, error);
      });
    }
    await sql`DELETE FROM users WHERE id = ANY(${testUserIds})`;
  }
}

async function run() {
  const live = await apiRequest<{ status: string }>('/health/live');
  assert(live.envelope.data.status === 'up', '存活探针未返回 up');
  const ready = await apiRequest<{
    dependencies: { database: string; storage: string };
  }>('/health/ready');
  assert(
    ready.envelope.data.dependencies.database === 'up' &&
      ready.envelope.data.dependencies.storage === 'up',
    '数据库或对象存储未就绪',
  );

  const account1 = await createTestAccount('user', 1);
  const account2 = await createTestAccount('user', 2);
  const adminAccount = await createTestAccount('admin', 3);
  const account4 = await createTestAccount('user', 4);
  const user1 = await login(account1.username, account1.password);
  await verifySessionRenewal(user1);
  const sql = useDatabase();
  const settleJobsForIntegration = async (jobIds: string[], stage: string) => {
    await sql.begin(async (transaction) => {
      await transaction`
        UPDATE job_executions
        SET
          status = 'cancelled',
          completed_at = now(),
          lease_owner = NULL,
          lease_expires_at = NULL,
          updated_at = now()
        WHERE job_id IN ${transaction(jobIds)}
          AND status NOT IN ('succeeded', 'failed', 'cancelled')
      `;
      await transaction`
        UPDATE jobs
        SET
          status = 'cancelled',
          stage = ${stage},
          completed_at = now(),
          updated_at = now()
        WHERE id IN ${transaction(jobIds)}
      `;
    });
  };
  const user2 = await login(account2.username, account2.password);
  const admin = await login(adminAccount.username, adminAccount.password);
  const user4 = await login(account4.username, account4.password);

  for (const path of [
    '/assets/not-uuid',
    '/assets/not-uuid/preview',
    '/assets/not-uuid/download',
    '/assets/not-uuid/versions',
    '/projects/not-uuid/members',
    '/assistant/conversations/not-uuid/messages',
    '/assistant/attachments/not-uuid/preview',
    '/lora/trainings/not-uuid',
  ]) {
    await apiRequest(path, { expectedStatus: 401 });
    const invalid = await apiRequest(path, {
      expectedStatus: 400,
      session: user1,
    });
    assert(
      invalid.envelope.code === 'RESOURCE_ID_INVALID',
      '非法资源编号应返回稳定的参数错误',
    );
  }
  for (const path of [
    `/assets/${randomUUID()}`,
    `/projects/${randomUUID()}/members`,
    `/assistant/conversations/${randomUUID()}/messages`,
  ])
    await apiRequest(path, { expectedStatus: 404, session: user1 });

  // A live report/LoRA worker must not impersonate the ComfyUI executor.
  await sql`INSERT INTO worker_heartbeats (instance_id, started_at, last_seen_at, metadata)
    VALUES (${heartbeatIds[0] ?? ''}, now(), now() - interval '5 seconds', '{"adapter":"comfyui","configured":true}'),
      (${heartbeatIds[1] ?? ''}, now(), now() + interval '5 seconds', '{"role":"report-generation"}'),
      (${heartbeatIds[2] ?? ''}, now(), now() + interval '6 seconds', '{"provider":"ai-toolkit"}')`;
  const executorOverview = await apiRequest<{
    worker: null | { instanceId: string };
  }>('/workflow-management', { session: admin });
  assert(executorOverview.envelope.data.worker, '未找到 ComfyUI 执行 Worker');
  const [executor] = await sql<
    { adapter: string }[]
  >`SELECT metadata ->> 'adapter' AS adapter FROM worker_heartbeats WHERE instance_id = ${executorOverview.envelope.data.worker.instanceId}`;
  assert(executor?.adapter === 'comfyui', '工作流管理误报了报告或训练 Worker');
  await sql`DELETE FROM worker_heartbeats WHERE instance_id IN ${sql(heartbeatIds)}`;

  const catalogEntry = WORKFLOW_CATALOG[0];
  assert(catalogEntry, '缺少工作流目录');
  const apiJson = JSON.parse(
    await readFile(
      new URL(`../workflows/comfyui/${catalogEntry.fileName}`, import.meta.url),
      'utf8',
    ),
  );
  const createdWorkflow = await apiRequest<{ id: string }>(
    '/workflow-management',
    {
      body: {
        code: metadataWorkflowCode,
        name: '名称编辑验收',
        description: '原说明',
        publish: false,
        version: { apiJson, ...catalogEntry.version },
      },
      session: admin,
    },
  );
  metadataWorkflowId = createdWorkflow.envelope.data.id;
  // JSON 查看/导出复用管理读取接口，不为普通用户开放原始工作流。
  await apiRequest('/workflow-management', { expectedStatus: 401 });
  await apiRequest('/workflow-management', {
    session: user1,
    expectedStatus: 403,
  });
  const jsonOverview = await apiRequest<{
    workflows: Array<{
      id: string;
      versions: Array<{
        activeCapabilities: string[];
        apiJson: Record<string, unknown>;
        version: number;
      }>;
    }>;
  }>('/workflow-management', { session: admin });
  const exportedVersion = jsonOverview.envelope.data.workflows.find(
    (workflow) => workflow.id === metadataWorkflowId,
  )?.versions[0];
  assert(exportedVersion?.version === 1, '管理接口未返回登记版本');
  assert(
    exportedVersion && isDeepStrictEqual(exportedVersion.apiJson, apiJson),
    '管理查看/导出 JSON 与登记的原始 API JSON 不一致',
  );
  assert(
    exportedVersion.activeCapabilities.length === 0,
    '未绑定版本的管理接口绑定信息不正确',
  );
  const workflowMetadataPath = `/workflow-management/${metadataWorkflowId}`;
  await apiRequest(workflowMetadataPath, {
    body: { name: '普通用户不能改名', description: '' },
    method: 'PUT',
    session: user1,
    expectedStatus: 403,
  });
  await apiRequest(workflowMetadataPath, {
    body: { name: '   ', description: '' },
    method: 'PUT',
    session: admin,
    expectedStatus: 400,
  });
  const snapshotWorkflow = async () => {
    const [row] = await sql<
      {
        definition: {
          code: string;
          defaultPrompt: null | string;
          description: string;
          name: string;
          status: string;
        };
        versions: unknown;
      }[]
    >`
      SELECT jsonb_build_object('code', wd.code, 'name', wd.name, 'description', wd.description, 'status', wd.status, 'defaultPrompt', wd.default_prompt) AS definition,
        (SELECT jsonb_agg(to_jsonb(wv) ORDER BY version) FROM workflow_versions wv WHERE workflow_id = wd.id) AS versions
      FROM workflow_definitions wd WHERE id = ${metadataWorkflowId}
    `;
    assert(row, '测试工作流不存在');
    return row;
  };
  const beforeMetadataEdit = await snapshotWorkflow();
  await apiRequest(workflowMetadataPath, {
    body: {
      name: '  客室中文名称验收  ',
      description: '  新说明  ',
      defaultPrompt: '管理员工作流默认词',
    },
    method: 'PUT',
    session: admin,
  });
  const afterMetadataEdit = await snapshotWorkflow();
  assert(
    afterMetadataEdit.definition.name === '客室中文名称验收' &&
      afterMetadataEdit.definition.description === '新说明',
    '中文名称/说明未持久化或未去除首尾空格',
  );
  assert(
    afterMetadataEdit.definition.code === metadataWorkflowCode &&
      afterMetadataEdit.definition.status === 'draft',
    '元数据编辑修改了标识或发布状态',
  );
  assert(
    JSON.stringify(afterMetadataEdit.versions) ===
      JSON.stringify(beforeMetadataEdit.versions),
    '元数据编辑修改了工作流版本/JSON/映射',
  );
  await apiRequest(workflowMetadataPath, {
    body: {
      name: '客室中文名称验收',
      description: '新说明',
      status: 'disabled',
    },
    method: 'PUT',
    session: admin,
  });
  const beforeSeed = await snapshotWorkflow();
  await sql`INSERT INTO applications (key, name, short_name, description, category, icon, color) VALUES (${metadataWorkflowCode}, '命名初始化验收', '验收', '本轮测试', 'generation', 'test', '#000000')`;
  await sql`INSERT INTO capabilities (code, app_key, name) VALUES (${metadataWorkflowCode}, ${metadataWorkflowCode}, '命名初始化验收')`;
  await seedWorkflowCatalogEntry(
    {
      ...catalogEntry,
      application: { ...catalogEntry.application, key: metadataWorkflowCode },
      workflow: { ...catalogEntry.workflow, code: metadataWorkflowCode },
    },
    apiJson,
    admin.id,
  );
  assert(
    JSON.stringify(await snapshotWorkflow()) === JSON.stringify(beforeSeed),
    '再次初始化覆盖了编辑后的名称/说明/状态或新增了版本',
  );
  const afterPromptSeed = await snapshotWorkflow();
  assert(
    afterPromptSeed.definition.defaultPrompt === '管理员工作流默认词',
    '初始化或旧客户端覆盖默认词',
  );
  for (const defaultPrompt of [
    false,
    null,
    'x'.repeat(10_001),
    'x'.repeat(6001),
  ]) {
    await apiRequest(workflowMetadataPath, {
      method: 'PUT',
      session: admin,
      expectedStatus: 400,
      body: { name: '非法默认词', description: '', defaultPrompt },
    });
  }
  await apiRequest(workflowMetadataPath, {
    method: 'PUT',
    session: user1,
    expectedStatus: 403,
    body: { name: '越权默认词', defaultPrompt: '越权' },
  });
  await apiRequest(workflowMetadataPath, {
    method: 'PUT',
    expectedStatus: 401,
    body: { name: '匿名默认词', defaultPrompt: '越权' },
  });
  await apiRequest(workflowMetadataPath, {
    method: 'PUT',
    session: admin,
    body: {
      name: '客室中文名称验收',
      description: '新说明',
      status: 'published',
    },
  });
  await sql`UPDATE capabilities SET status = 'published' WHERE code = ${metadataWorkflowCode}`;
  const configuredPrompt = await apiRequest<{
    workflow: { defaultPrompt: string };
  }>(`/capabilities/${metadataWorkflowCode}`, { session: user1 });
  assert(
    configuredPrompt.envelope.data.workflow.defaultPrompt ===
      '管理员工作流默认词',
    '普通用户不能读取绑定工作流的默认词',
  );
  await apiRequest(workflowMetadataPath, {
    method: 'PUT',
    session: admin,
    body: {
      name: '客室中文名称验收',
      description: '新说明',
      defaultPrompt: '',
    },
  });
  const emptyPrompt = await apiRequest<{ workflow: { defaultPrompt: string } }>(
    `/capabilities/${metadataWorkflowCode}`,
    { session: user1 },
  );
  assert(
    emptyPrompt.envelope.data.workflow.defaultPrompt === '',
    '显式清空默认词后出现回退',
  );
  const [promptAudit] = await sql<
    { leaked: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM audit_events WHERE target_id = ${metadataWorkflowId} AND details::text LIKE '%管理员工作流默认词%') AS leaked`;
  assert(!promptAudit?.leaked, '审计泄漏默认提示词正文');
  const [metadataAudit] = await sql<
    { found: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM audit_events WHERE target_id = ${metadataWorkflowId} AND action = 'workflow.update') AS found`;
  assert(metadataAudit?.found, '工作流改名未写入审计');

  const managedUsername = `rail_managed_${runId.replaceAll('-', '').slice(-12)}`;
  const managedInitialPassword = 'RailManaged1!2026';
  const managedResetPassword = 'RailManaged2!2026';
  await apiRequest('/users', {
    body: {
      department: '自动化验收',
      password: managedInitialPassword,
      realName: '管理员创建账号',
      role: 'user',
      username: managedUsername,
    },
    expectedStatus: 403,
    session: user1,
  });
  const managedUser = await apiRequest<{
    id: string;
    publicId: string;
    roleCodes: string[];
    username: string;
  }>('/users', {
    body: {
      department: '自动化验收',
      password: managedInitialPassword,
      realName: '管理员创建账号',
      role: 'user',
      username: managedUsername,
    },
    session: admin,
  });
  testUserIds.push(managedUser.envelope.data.id);
  assert(
    managedUser.envelope.data.username === managedUsername &&
      managedUser.envelope.data.roleCodes.includes('user') &&
      /^USR-\d{8,}$/.test(managedUser.envelope.data.publicId),
    '管理员新增用户没有返回正确的账号和角色信息',
  );
  const managedInitialSession = await login(
    managedUsername,
    managedInitialPassword,
  );
  const [newAccountEmail] = await sql<{ email: null | string }[]>`
    SELECT email FROM users WHERE id = ${managedInitialSession.id}
  `;
  assert(newAccountEmail?.email === null, '无邮箱创建账号不能生成虚构邮箱');
  const profileValues = {
    department: '无需邮箱',
    introduction: '邮箱移除验收',
    realName: '无需邮箱用户',
  };
  const profileResult = await apiRequest<typeof profileValues>(
    '/user/profile',
    {
      body: profileValues,
      method: 'PATCH',
      session: managedInitialSession,
    },
  );
  assert(
    profileResult.envelope.data.realName === profileValues.realName,
    '无需邮箱保存资料失败',
  );
  const [legacyEmail] = await sql<
    { email: null | string }[]
  >`SELECT email FROM users WHERE id = ${user1.id}`;
  await apiRequest('/user/profile', {
    body: { ...profileValues, email: 'ignored-value', roles: ['admin'] },
    method: 'PATCH',
    session: user1,
  });
  const [preservedEmail] = await sql<
    { email: null | string }[]
  >`SELECT email FROM users WHERE id = ${user1.id}`;
  assert(
    legacyEmail?.email === preservedEmail?.email,
    '保存资料不应修改已有历史邮箱',
  );
  const profileInfo = await apiRequest<{ roles: string[] }>('/user/info', {
    session: user1,
  });
  assert(
    profileInfo.envelope.data.roles.length === 1 &&
      profileInfo.envelope.data.roles[0] === 'user',
    '资料接口不能提升角色',
  );
  for (const path of [
    '/auth/password-reset/request',
    '/auth/password-reset/confirm',
  ]) {
    await apiRequest(path, {
      body: {
        email: 'ignored@rail.local',
        token: 'obsolete',
        newPassword: 'RailReset123!',
      },
      expectedStatus: 404,
    });
  }
  const registeredUsername = `rail_reg_${runId.replaceAll('-', '').slice(-12)}`;
  if (getConfig().allowSelfRegistration) {
    const registered = await apiRequest<{ id: string }>('/auth/register', {
      body: {
        username: registeredUsername,
        password: managedInitialPassword,
        role: 'admin',
      },
    });
    testUserIds.push(registered.envelope.data.id);
    const registeredSession = await login(
      registeredUsername,
      managedInitialPassword,
    );
    const registeredInfo = await apiRequest<{ roles: string[] }>('/user/info', {
      session: registeredSession,
    });
    assert(
      registeredInfo.envelope.data.roles.length === 1 &&
        registeredInfo.envelope.data.roles[0] === 'user',
      '注册不能分配管理员角色',
    );
    const [registeredRow] = await sql<
      { email: null | string }[]
    >`SELECT email FROM users WHERE id = ${registeredSession.id}`;
    assert(registeredRow?.email === null, '无邮箱注册应该保存空邮箱');
    await apiRequest('/auth/register', {
      body: { username: registeredUsername, password: managedInitialPassword },
      expectedStatus: 409,
    });
    await apiRequest('/auth/register', {
      body: { username: `${registeredUsername}_w`, password: 'weak' },
      expectedStatus: 400,
    });
    const changedPassword = 'RailPersonalChange123!2026';
    await apiRequest('/user/password', {
      body: { oldPassword: 'WrongPassword123!', newPassword: changedPassword },
      method: 'PUT',
      expectedStatus: 400,
      session: registeredSession,
    });
    await apiRequest('/user/password', {
      body: {
        oldPassword: managedInitialPassword,
        newPassword: changedPassword,
      },
      method: 'PUT',
      session: registeredSession,
    });
    await apiRequest('/auth/refresh', {
      method: 'POST',
      expectedStatus: 401,
      session: registeredSession,
    });
    await apiRequest('/auth/login', {
      body: { username: registeredUsername, password: managedInitialPassword },
      expectedStatus: 403,
    });
    await login(registeredUsername, changedPassword);
  } else {
    await apiRequest('/auth/register', {
      body: { username: registeredUsername, password: managedInitialPassword },
      expectedStatus: 403,
    });
  }
  await apiRequest(`/users/${managedUser.envelope.data.id}/password`, {
    body: { newPassword: managedResetPassword },
    method: 'PUT',
    session: admin,
  });
  await apiRequest('/auth/refresh', {
    method: 'POST',
    expectedStatus: 401,
    session: managedInitialSession,
  });
  await apiRequest('/auth/login', {
    body: { password: managedInitialPassword, username: managedUsername },
    expectedStatus: 403,
  });
  const managedResetSession = await login(
    managedUsername,
    managedResetPassword,
  );
  const managedNotifications = await apiRequest<
    Array<{ title: string; type: string }>
  >('/notifications', { session: managedResetSession });
  assert(
    managedNotifications.envelope.data.some(
      (item) => item.title === '平台账号已创建' && item.type === 'account',
    ) &&
      managedNotifications.envelope.data.some(
        (item) => item.title === '登录密码已重置' && item.type === 'account',
      ),
    '管理员新增账号或重置密码后没有生成账号通知',
  );
  assert(
    managedInitialSession.id === managedResetSession.id,
    '重置密码后登录到了错误的用户账号',
  );

  const invalidAvatar = await apiMultipartRequest(
    '/user/avatar',
    {
      bytes: new TextEncoder().encode('not-an-image'),
      filename: 'avatar.png',
      mimeType: 'image/png',
    },
    user1,
    400,
  );
  assert(
    invalidAvatar.envelope.code === 'AVATAR_TYPE_INVALID',
    '伪造图片签名的头像没有被拒绝',
  );
  const uploadedAvatar = await apiMultipartRequest<{
    avatar: string;
    mimeType: string;
    sizeBytes: number;
  }>(
    '/user/avatar',
    { bytes: avatarPng, filename: 'avatar.png', mimeType: 'image/png' },
    user1,
  );
  assert(
    uploadedAvatar.envelope.data.mimeType === 'image/png' &&
      uploadedAvatar.envelope.data.sizeBytes === avatarPng.byteLength,
    '头像上传没有返回真实文件元数据',
  );
  const nonSquareAvatar = new Uint8Array(avatarPng);
  nonSquareAvatar[19] = 2;
  const rejectedNonSquareAvatar = await apiMultipartRequest(
    '/user/avatar',
    {
      bytes: nonSquareAvatar,
      filename: 'avatar-wide.png',
      mimeType: 'image/png',
    },
    user1,
    400,
  );
  assert(
    rejectedNonSquareAvatar.envelope.code === 'AVATAR_MUST_BE_SQUARE',
    '服务端没有拒绝绕过裁剪提交的非方形头像',
  );
  const avatarInfo = await apiRequest<{ avatar: string }>('/user/info', {
    session: user1,
  });
  assert(
    avatarInfo.envelope.data.avatar !== '/rail-logo.svg',
    '上传头像后用户信息仍返回默认头像',
  );
  const avatarPreview = await fetch(avatarInfo.envelope.data.avatar);
  assert(
    avatarPreview.ok &&
      Buffer.from(await avatarPreview.arrayBuffer()).equals(avatarPng),
    '用户信息返回的头像地址不能读取真实对象内容',
  );

  const projectName = `自动化验收 ${runId.slice(-8)}`;
  const project = await apiRequest<{ code: string; id: string; name: string }>(
    '/projects',
    {
      body: { description: runId, name: projectName, stage: 'concept' },
      session: user1,
    },
  );
  projectId = project.envelope.data.id;

  // Complete member filter metadata must remain inside project visibility.
  const filterProject = await apiRequest<{
    id: string;
    memberIdentities: Array<{ name: string; publicId: string }>;
  }>('/projects', {
    body: { name: `${runId}-member-filter`, description: runId },
    session: user1,
  });
  disposableProjectIds.push(filterProject.envelope.data.id);
  assert(
    filterProject.envelope.data.memberIdentities.length === 1,
    '新项目没有立即返回负责人的筛选信息',
  );
  for (const memberId of [user2.id, admin.id, user4.id]) {
    await sql`INSERT INTO project_members (project_id, user_id, project_role)
      VALUES (${filterProject.envelope.data.id}, ${memberId}, 'viewer')`;
  }
  interface FilterProject {
    id: string;
    memberIdentities: Array<{ name: string; publicId: string }>;
    memberPreviews: unknown[];
  }
  for (const session of [admin, user4]) {
    const visible = await apiRequest<{ items: FilterProject[] }>('/projects', {
      session,
    });
    const filtered = visible.envelope.data.items.find(
      (item) => item.id === filterProject.envelope.data.id,
    );
    assert(
      filtered?.memberIdentities.length === 4 &&
        filtered.memberPreviews.length === 3,
      '项目筛选信息被前三个头像截断',
    );
    assert(
      filtered.memberIdentities.every(
        (member) =>
          Object.keys(member).toSorted().join(',') === 'name,publicId',
      ),
      '成员筛选泄露了多余个人字段',
    );
    const preview = await apiRequest<{
      items: Array<{ id: string }>;
      total: number;
    }>('/workbench?section=projects&pageSize=6', { session });
    assert(
      preview.envelope.data.total === visible.envelope.data.items.length &&
        preview.envelope.data.items.length ===
          Math.min(6, preview.envelope.data.total) &&
        preview.envelope.data.items.every((item) =>
          visible.envelope.data.items.some((entry) => entry.id === item.id),
        ),
      '工作台项目计数、预览和管理列表范围不一致',
    );
    if (session === user4)
      assert(
        !visible.envelope.data.items.some((item) => item.id === projectId),
        '普通用户的成员筛选列表包含无权限项目',
      );
  }

  // LoRA parameter contract: failure paths never enqueue a GPU task.
  const loraInput = {
    projectId,
    name: `${runId}-lora-parameters`,
    items: [{ assetId: randomUUID(), caption: 'rail interior' }],
    parameters: {
      baseModel: 'flux2-klein-9b',
      steps: 1500,
      repeats: 1,
      rank: 16,
      resolution: 512,
      learningRate: 0.0001,
      triggerWord: 'railstyle',
      previewPrompt: '[trigger], rail interior',
      disableSampling: true,
    },
  };
  await apiRequest('/lora/trainings', { body: loraInput, expectedStatus: 401 });
  await apiRequest('/lora/trainings', {
    body: loraInput,
    session: user2,
    expectedStatus: 404,
  });
  for (const invalid of [
    { steps: 19 },
    { steps: 10_001 },
    { steps: 1500.5 },
    { steps: undefined, epochs: 5 },
    { repeats: 0 },
    { rank: 12 },
    { resolution: 640 },
    { disableSampling: 'false' },
  ]) {
    await apiRequest('/lora/trainings', {
      body: {
        ...loraInput,
        parameters: { ...loraInput.parameters, ...invalid },
      },
      session: user1,
      expectedStatus: 400,
    });
  }
  await apiRequest('/lora/trainings', {
    body: { ...loraInput, items: [loraInput.items[0], loraInput.items[0]] },
    session: user1,
    expectedStatus: 400,
  });
  for (const steps of [20, 10_000]) {
    const rejected = await apiRequest('/lora/trainings', {
      body: { ...loraInput, parameters: { ...loraInput.parameters, steps } },
      session: user1,
      expectedStatus: getConfig().loraApiUrl ? 400 : 503,
    });
    assert(
      rejected.envelope.code ===
        (getConfig().loraApiUrl
          ? 'LORA_DATASET_ASSET_INVALID'
          : 'ADAPTER_NOT_CONFIGURED'),
      '合法 LoRA 步数被参数校验拒绝，或缺失图片未被安全拒绝',
    );
  }
  const largeDataset = await apiRequest('/lora/trainings', {
    body: {
      ...loraInput,
      items: Array.from({ length: 101 }, () => ({
        assetId: randomUUID(),
        caption: 'rail interior',
      })),
    },
    session: user1,
    expectedStatus: getConfig().loraApiUrl ? 400 : 503,
  });
  assert(
    largeDataset.envelope.code ===
      (getConfig().loraApiUrl
        ? 'LORA_DATASET_ASSET_INVALID'
        : 'ADAPTER_NOT_CONFIGURED'),
    '101 张图片不应被数量校验拒绝；仍须校验真实图片/适配器',
  );
  const [loraJobCount] = await sql<
    { count: number }[]
  >`SELECT count(*)::int AS count FROM jobs WHERE project_id = ${projectId} AND app_key = 'lora-training'`;
  assert(loraJobCount?.count === 0, 'LoRA 参数失败路径创建了真实训练任务');
  assert(
    /^PRJ-\d{8,}$/.test(project.envelope.data.code),
    '项目业务 ID 格式不正确',
  );
  const renamedProjectName = `${projectName}（已重命名）`;
  const updatedProjectDescription = `${runId} 项目说明已更新`;
  await apiRequest(`/projects/${projectId}`, {
    body: { description: updatedProjectDescription, name: renamedProjectName },
    method: 'PATCH',
    session: user1,
  });
  await apiRequest(`/projects/${projectId}/pin`, {
    body: { pinned: true },
    method: 'PATCH',
    session: user1,
  });
  const pinnedProjects = await apiRequest<{
    items: Array<{
      activeJobCount: number;
      canDelete: boolean;
      description: string;
      id: string;
      isPinned: boolean;
      jobCount: number;
      name: string;
    }>;
  }>('/projects', { session: user1 });
  const pinnedProject = pinnedProjects.envelope.data.items.find(
    (item) => item.id === projectId,
  );
  assert(
    pinnedProject?.isPinned &&
      pinnedProject.canDelete &&
      pinnedProject.name === renamedProjectName &&
      pinnedProject.description === updatedProjectDescription,
    '项目信息修改或用户级置顶没有持久化',
  );
  const sortProjectA = await apiRequest<{ id: string }>('/projects', {
    body: {
      description: '项目排序验收 A',
      name: `A-${runId.slice(-8)}`,
      stage: 'concept',
    },
    session: user1,
  });
  const sortProjectZ = await apiRequest<{ id: string }>('/projects', {
    body: {
      description: '项目排序验收 Z',
      name: `Z-${runId.slice(-8)}`,
      stage: 'concept',
    },
    session: user1,
  });
  disposableProjectIds.push(
    sortProjectA.envelope.data.id,
    sortProjectZ.envelope.data.id,
  );
  const projectsByNameAsc = await apiRequest<{
    items: Array<{ id: string }>;
  }>('/projects?sortBy=name&sortOrder=asc', { session: user1 });
  const projectsByNameDesc = await apiRequest<{
    items: Array<{ id: string }>;
  }>('/projects?sortBy=name&sortOrder=desc', { session: user1 });
  assert(
    projectsByNameAsc.envelope.data.items.findIndex(
      (item) => item.id === sortProjectA.envelope.data.id,
    ) <
      projectsByNameAsc.envelope.data.items.findIndex(
        (item) => item.id === sortProjectZ.envelope.data.id,
      ) &&
      projectsByNameDesc.envelope.data.items.findIndex(
        (item) => item.id === sortProjectA.envelope.data.id,
      ) >
        projectsByNameDesc.envelope.data.items.findIndex(
          (item) => item.id === sortProjectZ.envelope.data.id,
        ),
    '项目名称正反序没有由服务端正确执行',
  );
  await apiRequest('/projects?sortBy=createdAt&sortOrder=asc', {
    session: user1,
  });
  await apiRequest('/projects?sortBy=updatedAt&sortOrder=desc', {
    session: user1,
  });
  await apiRequest(`/projects/${projectId}`, {
    body: { name: '越权项目重命名' },
    expectedStatus: 404,
    method: 'PATCH',
    session: user2,
  });

  const adminDeletedProject = await apiRequest<{ id: string }>('/projects', {
    body: {
      description: '用于验证管理员删除其他用户创建的项目',
      name: `管理员删除验收 ${runId.slice(-8)}`,
      stage: 'concept',
    },
    session: user1,
  });
  disposableProjectIds.push(adminDeletedProject.envelope.data.id);
  await sql`
    INSERT INTO project_members (project_id, user_id, project_role)
    VALUES (${adminDeletedProject.envelope.data.id}, ${user2.id}, 'editor')
  `;
  await apiRequest(`/projects/${adminDeletedProject.envelope.data.id}`, {
    expectedStatus: 403,
    method: 'DELETE',
    session: user2,
  });
  await apiRequest(`/projects/${adminDeletedProject.envelope.data.id}`, {
    method: 'DELETE',
    session: admin,
  });
  const [adminArchivedProject] = await sql<
    { archivedBy: string; id: string }[]
  >`
    SELECT id, archived_by AS "archivedBy"
    FROM projects
    WHERE id = ${adminDeletedProject.envelope.data.id}
  `;
  assert(
    adminArchivedProject?.archivedBy === admin.id,
    '管理员删除项目没有记录归档操作者',
  );

  const ownerDeletedProject = await apiRequest<{ id: string }>('/projects', {
    body: {
      description: '用于验证普通用户删除自己创建的项目',
      name: `创建者删除验收 ${runId.slice(-8)}`,
      stage: 'concept',
    },
    session: user1,
  });
  disposableProjectIds.push(ownerDeletedProject.envelope.data.id);
  await apiRequest(`/projects/${ownerDeletedProject.envelope.data.id}`, {
    method: 'DELETE',
    session: user1,
  });
  const ownerProjectsAfterDelete = await apiRequest<{
    items: Array<{ id: string }>;
  }>('/projects', { session: user1 });
  assert(
    !ownerProjectsAfterDelete.envelope.data.items.some(
      (item) => item.id === ownerDeletedProject.envelope.data.id,
    ),
    '普通用户删除自己创建的项目后，项目仍显示在项目空间',
  );

  const adminApplications = await apiRequest<
    Array<{
      acceptedAssetTypes: string[];
      canManageVisibility: boolean;
      capabilityCode?: string;
      key: string;
      name: string;
      visible: boolean;
    }>
  >('/applications', { session: admin });
  const baseApplication = adminApplications.envelope.data.find(
    (application) => application.key === 'image-edit-base',
  );
  assert(
    baseApplication &&
      !baseApplication.visible &&
      !baseApplication.capabilityCode,
    '双图基础编辑应仅保留应用记录，不能作为新任务入口',
  );
  assert(
    adminApplications.envelope.data.find(
      (application) => application.key === 'image-edit-kv',
    )?.name === '双图参考编辑',
    'KV 应用展示名未更新',
  );
  const referenceCapability = await apiRequest<{
    name: string;
    workflow: { name: string };
  }>('/capabilities/image-edit-kv', { session: user1 });
  assert(
    referenceCapability.envelope.data.name === '双图参考编辑' &&
      referenceCapability.envelope.data.workflow.name === '双图参考编辑',
    '双图参考编辑的能力名称或工作流登记名未更新',
  );
  await apiRequest('/capabilities/image-edit-base', {
    expectedStatus: 404,
    session: admin,
  });
  await apiRequest('/applications/image-edit-base/visibility', {
    body: { visible: true },
    method: 'PATCH',
    expectedStatus: 409,
    session: admin,
  });
  const retirementConversation = await apiRequest<{ id: string }>(
    '/design-conversations',
    { body: { projectId }, session: admin },
  );
  const retiredSubmission = await apiRequest('/jobs', {
    body: {
      appKey: 'image-edit-base',
      designConversationId: retirementConversation.envelope.data.id,
      inputAssetIds: [],
      name: '已停用工作流验收',
      parameters: {},
      projectId,
    },
    expectedStatus: 409,
    session: admin,
  });
  assert(
    retiredSubmission.envelope.code === 'APPLICATION_RETIRED',
    '管理员仍可通过接口启动双图基础编辑',
  );
  const retiredLoraApp = adminApplications.envelope.data.find(
    (app) => app.key === 'text-to-image-lora',
  );
  assert(
    retiredLoraApp && !retiredLoraApp.visible && !retiredLoraApp.capabilityCode,
    'LoRA 独立入口未撤下',
  );
  await apiRequest('/capabilities/text-to-image-lora', {
    expectedStatus: 404,
    session: admin,
  });
  await apiRequest('/applications/text-to-image-lora/visibility', {
    body: { visible: true },
    method: 'PATCH',
    expectedStatus: 409,
    session: admin,
  });
  const retiredLoraSubmission = await apiRequest('/jobs', {
    body: {
      appKey: 'text-to-image-lora',
      designConversationId: retirementConversation.envelope.data.id,
      inputAssetIds: [],
      name: '旧 LoRA 入口拒绝新任务',
      parameters: {},
      projectId,
    },
    expectedStatus: 409,
    session: admin,
  });
  assert(
    retiredLoraSubmission.envelope.code === 'APPLICATION_RETIRED',
    '旧 LoRA 入口仍可创建任务',
  );
  const modeConfigs = await apiRequest<
    Array<{
      applicationKeys: string[];
      defaultImageApplicationKey: string;
      designMode: string;
      revision: number;
    }>
  >('/design-modes', { session: admin });
  const originalCmf = modeConfigs.envelope.data.find(
    (item) => item.designMode === 'cmf',
  );
  assert(
    originalCmf && !originalCmf.applicationKeys.includes('multiview-to-3d'),
    'CMF 默认目录不应显示三维生成',
  );
  assert(
    !originalCmf.applicationKeys.includes('image-edit-base') &&
      !originalCmf.applicationKeys.includes('text-to-image-lora') &&
      originalCmf.applicationKeys.includes('reference-image-edit') &&
      !originalCmf.applicationKeys.includes('image-edit-kv'),
    'CMF 应将三个参考图编辑工作流合并成一个入口',
  );
  const modeInput = {
    applicationKeys: ['multi-image-edit', 'single-image-edit', 'text-to-image'],
    defaultImageApplicationKey: 'single-image-edit',
    expectedRevision: originalCmf.revision,
  };
  await apiRequest('/design-modes/cmf', {
    method: 'PUT',
    session: user1,
    body: modeInput,
    expectedStatus: 403,
  });
  await apiRequest('/design-modes/cmf', {
    method: 'PUT',
    body: modeInput,
    expectedStatus: 401,
  });
  await apiRequest('/design-modes/invalid', {
    method: 'PUT',
    session: admin,
    body: modeInput,
    expectedStatus: 400,
  });
  for (const invalid of [
    {
      ...modeInput,
      applicationKeys: ['single-image-edit', 'single-image-edit'],
    },
    { ...modeInput, applicationKeys: ['unknown'] },
    { ...modeInput, defaultImageApplicationKey: 'text-to-image' },
    {
      ...modeInput,
      applicationKeys: [...modeInput.applicationKeys, 'text-to-image-lora'],
      defaultImageApplicationKey: 'text-to-image-lora',
    },
    { ...modeInput, defaultImageApplicationKey: 'inpaint-single' },
    {
      ...modeInput,
      applicationKeys: ['screen-capture-edit'],
      defaultImageApplicationKey: 'screen-capture-edit',
    },
  ])
    await apiRequest('/design-modes/cmf', {
      method: 'PUT',
      session: admin,
      body: invalid,
      expectedStatus: 400,
    });
  const modeSaved = await apiRequest<{ revision: number }>(
    '/design-modes/cmf',
    { method: 'PUT', session: admin, body: modeInput },
  );
  await apiRequest('/design-modes/cmf', {
    method: 'PUT',
    session: admin,
    body: modeInput,
    expectedStatus: 409,
  });
  const configuredApps = await apiRequest<
    Array<{
      designModes: Record<string, { defaultImage: boolean; order: number }>;
      key: string;
    }>
  >('/applications', { session: user1 });
  assert(
    configuredApps.envelope.data.find(
      (app) => app.key === 'reference-image-edit',
    )?.designModes.cmf?.defaultImage,
    '图生图默认功能未从持久配置返回',
  );
  assert(
    configuredApps.envelope.data.find(
      (app) => app.key === 'reference-image-edit',
    )?.designModes.cmf?.order === 0,
    '模块排序未持久化',
  );
  assert(
    !configuredApps.envelope.data.find((app) => app.key === 'inpaint-single')
      ?.designModes.cmf,
    '隐藏功能仍出现在 CMF 配置',
  );
  await apiRequest('/design-modes/cmf', {
    method: 'PUT',
    session: admin,
    body: {
      applicationKeys: originalCmf.applicationKeys,
      defaultImageApplicationKey: originalCmf.defaultImageApplicationKey,
      expectedRevision: modeSaved.envelope.data.revision,
    },
  });
  const referenceProject = await apiRequest<{ id: string }>('/projects', {
    body: { name: `参考图路由验收 ${runId}`, stage: 'concept' },
    session: user1,
  });
  const referenceProjectId = referenceProject.envelope.data.id;
  disposableProjectIds.push(referenceProjectId);
  const referenceConversation = await apiRequest<{ id: string }>(
    '/design-conversations',
    { body: { projectId: referenceProjectId }, session: user1 },
  );
  const referenceConversationId = referenceConversation.envelope.data.id;
  const referenceAssets = Array.from({ length: 6 }, () => randomUUID());
  await sql.begin(async (tx) => {
    for (const id of referenceAssets) {
      await tx`INSERT INTO assets (id, project_id, name, kind, owner_id, status, saved_at)
        VALUES (${id}, ${referenceProjectId}, '参考图路由验收', 'image', ${user1.id}, 'available', now())`;
      await tx`INSERT INTO asset_versions (asset_id, version, storage_kind, text_content, original_filename, mime_type, size_bytes, status, created_by)
        VALUES (${id}, 1, 'inline', '路由验收夹具', 'reference.png', 'image/png', 6, 'available', ${user1.id})`;
    }
  });
  const referenceDraftPath = `/design-conversations/${referenceConversationId}/drafts/reference-image-edit`;
  const referenceInput = {
    projectId: referenceProjectId,
    designMode: 'cmf',
    parameterValues: { generationCount: 8, prompt: '保留布局，融入参考设计' },
    inputAssetIds: Object.fromEntries(
      referenceAssets.slice(0, 5).map((id, index) => [index, id]),
    ),
  };
  await apiRequest(referenceDraftPath, {
    body: referenceInput,
    method: 'PUT',
    session: user1,
  });
  const restoredReferenceDraft = await apiRequest<{
    inputAssetIds: Record<string, string>;
    parameterValues: Record<string, unknown>;
  }>(`${referenceDraftPath}?projectId=${referenceProjectId}&designMode=cmf`, {
    session: user1,
  });
  assert(
    isDeepStrictEqual(
      restoredReferenceDraft.envelope.data.inputAssetIds,
      referenceInput.inputAssetIds,
    ),
    '参考图草稿未恢复完整素材',
  );
  assert(
    isDeepStrictEqual(
      restoredReferenceDraft.envelope.data.parameterValues,
      referenceInput.parameterValues,
    ),
    '参考图草稿未恢复提示词和生成数量',
  );
  const referenceJobInput = {
    appKey: 'reference-image-edit',
    projectId: referenceProjectId,
    designConversationId: referenceConversationId,
    designMode: 'cmf',
    parameters: referenceInput.parameterValues,
    name: '参考图编辑路由验收',
  };
  for (const generationCount of [0, 1.5, 9, '8']) {
    await apiRequest('/jobs', {
      body: {
        ...referenceJobInput,
        inputAssetIds: referenceAssets.slice(0, 1),
        parameters: { ...referenceJobInput.parameters, generationCount },
      },
      expectedStatus: 400,
      session: user1,
    });
  }
  for (const inputAssetIds of [[], referenceAssets])
    await apiRequest('/jobs', {
      body: { ...referenceJobInput, inputAssetIds },
      expectedStatus: 400,
      session: user1,
    });
  await apiRequest('/jobs', {
    body: {
      ...referenceJobInput,
      inputAssetIds: [referenceAssets[0], referenceAssets[0]],
    },
    expectedStatus: 400,
    session: user1,
  });
  for (const [index, appKey] of [
    'single-image-edit',
    'image-edit-kv',
    'multi-image-edit',
    'multi-image-edit',
    'multi-image-edit',
  ].entries()) {
    const submissionConversation = await apiRequest<{ id: string }>(
      '/design-conversations',
      {
        body: { projectId: referenceProjectId },
        session: user1,
      },
    );
    const referenceJob = await apiRequest<{ appKey: string; id: string }>(
      '/jobs',
      {
        body: {
          ...referenceJobInput,
          designConversationId: submissionConversation.envelope.data.id,
          inputAssetIds: referenceAssets.slice(0, index + 1),
        },
        session: user1,
      },
    );
    assert(
      referenceJob.envelope.data.appKey === appKey,
      '图片数量路由了错误的工作流',
    );
    const [binding] =
      await sql`SELECT cw.workflow_version_id = j.workflow_version_id AS matches,
        j.parameters ->> 'generationCount' AS count
      FROM jobs j JOIN capability_workflows cw ON cw.capability_code = j.app_key AND cw.active
      WHERE j.id = ${referenceJob.envelope.data.id}`;
    assert(
      binding?.matches && binding.count === '8',
      '参考图任务未冻结实际版本及生成数量',
    );
  }
  const [base, reference, derivedMask, annotated] = referenceAssets;
  const cameraScope = await apiRequest<{ id: string }>(
    '/design-conversations',
    {
      body: { projectId: referenceProjectId },
      session: user1,
    },
  );
  const cameraViews = [
    { id: 'view0', enabled: true, horizontal: 35, vertical: 12, zoom: 4.5 },
    { id: 'view1', enabled: true, horizontal: 90, vertical: 90, zoom: 5 },
    { id: 'view2', enabled: true, horizontal: 270, vertical: -90, zoom: 1 },
    { id: 'view3', enabled: false, horizontal: 180, vertical: 0, zoom: 5 },
  ];
  const cameraDraft = `/design-conversations/${cameraScope.envelope.data.id}/drafts/camera-control-multi`;
  const cameraParameters = {
    auto_n60_text_f92cbcab: '<sks> back view eye-level shot medium shot',
    cameraViews,
    generationCount: 8,
  };
  await apiRequest(cameraDraft, {
    method: 'PUT',
    session: user1,
    body: {
      projectId: referenceProjectId,
      inputAssetIds: { 0: base },
      parameterValues: cameraParameters,
    },
  });
  const restoredCamera = await apiRequest<{ parameterValues: unknown }>(
    `${cameraDraft}?projectId=${referenceProjectId}`,
    { session: user1 },
  );
  assert(
    isDeepStrictEqual(
      restoredCamera.envelope.data.parameterValues,
      cameraParameters,
    ),
    '视角和数量草稿未完整恢复',
  );
  const cameraJobInput = {
    appKey: 'camera-control-multi',
    projectId: referenceProjectId,
    designConversationId: cameraScope.envelope.data.id,
    inputAssetIds: [base],
    name: '编辑视角验收',
  };
  for (const parameters of [
    { cameraViews, generationCount: 2 },
    { cameraViews, generationCount: 9 },
    {
      cameraViews: cameraViews.map((view) => ({ ...view, enabled: false })),
      generationCount: 1,
    },
    {
      cameraViews: [{ ...cameraViews[0], horizontal: 360 }],
      generationCount: 1,
    },
  ])
    await apiRequest('/jobs', {
      body: { ...cameraJobInput, parameters },
      session: user1,
      expectedStatus: 400,
    });
  const cameraJob = await apiRequest<{
    designConversationTitle: string;
    parameters: unknown;
  }>('/jobs', {
    body: { ...cameraJobInput, parameters: cameraParameters },
    session: user1,
  });
  assert(
    isDeepStrictEqual(cameraJob.envelope.data.parameters, cameraParameters),
    '任务未保存编辑视角和数量快照',
  );
  assert(
    cameraJob.envelope.data.designConversationTitle === '多视角生成 · 3 个视角',
    '多视角标题应只统计已选机位，不能使用提示词、候选数或出图数',
  );
  const legacyScope = await apiRequest<{ id: string }>(
    '/design-conversations',
    {
      body: { projectId: referenceProjectId },
      session: user1,
    },
  );
  const legacyCameraJob = await apiRequest<{ designConversationTitle: string }>(
    '/jobs',
    {
      body: {
        ...cameraJobInput,
        designConversationId: legacyScope.envelope.data.id,
        parameters: {
          auto_n60_text_f92cbcab: cameraParameters.auto_n60_text_f92cbcab,
        },
      },
      session: user1,
    },
  );
  assert(
    legacyCameraJob.envelope.data.designConversationTitle === '多视角生成',
    '旧版多视角请求未传机位列表时不应把工作流提示词当作会话名',
  );
  assert(
    base && reference && derivedMask && annotated,
    '局部编辑夹具缺少输入图',
  );
  await sql`UPDATE asset_versions SET metadata = ${sql.json({ derivedFromAssetId: base })}
    WHERE asset_id IN (${derivedMask}, ${annotated})`;
  const localDraftPath = `/design-conversations/${referenceConversationId}/drafts/local-image-edit`;
  const color = 'brush:free:24:1:255,0,0:25,25;75,75';
  const number = 'brush:square:24:1:255,0,0:1:25,25;75,75';
  const localParameters = {
    generationCount: 3,
    prompt: '更换为灰色座椅',
    localEdit: {
      mode: 'mask',
      color,
      number,
      regionPrompts: { number_1: '改成蓝色双人座椅' },
    },
  };
  const localDraft = {
    projectId: referenceProjectId,
    designMode: 'cmf',
    parameterValues: localParameters,
    inputAssetIds: { 0: base, 1: reference, 2: derivedMask },
  };
  assert(
    originalCmf.applicationKeys.includes('local-image-edit') &&
      !originalCmf.applicationKeys.includes('inpaint-single'),
    '模块入口未统一为局部编辑',
  );
  await apiRequest(localDraftPath, {
    body: localDraft,
    method: 'PUT',
    session: user1,
  });
  await apiRequest(localDraftPath, {
    body: { ...localDraft, inputAssetIds: { 0: reference, 2: derivedMask } },
    expectedStatus: 400,
    method: 'PUT',
    session: user1,
  });
  const restoredLocal = await apiRequest<{
    inputAssetIds: Record<string, string>;
    parameterValues: Record<string, unknown>;
  }>(`${localDraftPath}?projectId=${referenceProjectId}&designMode=cmf`, {
    session: user1,
  });
  assert(
    isDeepStrictEqual(
      restoredLocal.envelope.data.inputAssetIds,
      localDraft.inputAssetIds,
    ),
    '局部编辑草稿未保留底图、参考图与遮罩三个独立位置',
  );
  assert(
    isDeepStrictEqual(
      restoredLocal.envelope.data.parameterValues,
      localParameters,
    ),
    '局部编辑草稿未恢复各工具的标记和生成数量',
  );
  const regionMigration = await readFile(
    new URL('../migrations/051_unify_region_marking.sql', import.meta.url),
    'utf8',
  );
  await sql.begin(async (transaction) => {
    const [before] =
      await transaction`SELECT md5(string_agg(row_to_json(v)::text, '' ORDER BY id)) AS digest FROM workflow_versions v`;
    await transaction`UPDATE applications SET name = '编号分区编辑', short_name = '标记' WHERE key = 'region-marker-edit'`;
    await transaction.unsafe(regionMigration);
    const [after] =
      await transaction`SELECT md5(string_agg(row_to_json(v)::text, '' ORDER BY id)) AS digest FROM workflow_versions v`;
    const [renamed] =
      await transaction`SELECT name FROM applications WHERE key = 'region-marker-edit'`;
    assert(
      renamed &&
        before &&
        after &&
        renamed.name === '区域标记' &&
        before.digest === after.digest,
      '区域标记升级未改名或改写历史工作流版本',
    );
  });
  const localInput = {
    ...referenceJobInput,
    appKey: 'local-image-edit',
    parameters: {
      generationCount: localParameters.generationCount,
      prompt: localParameters.prompt,
    },
  };
  for (const test of [
    { mode: 'mask', key: 'inpaint-single', assetIds: [derivedMask] },
    {
      mode: 'mask',
      key: 'inpaint-reference',
      assetIds: [derivedMask, reference],
    },
    {
      mode: 'color',
      key: 'region-marker-edit',
      assetIds: [base],
      marks: color,
    },
    {
      mode: 'number',
      key: 'region-marker-edit',
      assetIds: [base],
      marks: color,
    },
    {
      mode: 'number',
      key: 'region-marker-edit',
      assetIds: [base],
      marks: number,
    },
    {
      mode: 'number',
      key: 'region-marker-edit',
      assetIds: [base, reference],
      marks: number,
    },
  ]) {
    const scope = await apiRequest<{ id: string }>('/design-conversations', {
      body: { projectId: referenceProjectId },
      session: user1,
    });
    const job = await apiRequest<{ appKey: string; id: string }>('/jobs', {
      body: {
        ...localInput,
        designConversationId: scope.envelope.data.id,
        inputAssetIds: test.assetIds,
        inputAnnotations: test.marks
          ? [{ assetId: annotated, position: 0 }]
          : [],
        localEdit: { baseAssetId: base, mode: test.mode },
        parameters: {
          ...localInput.parameters,
          ...(test.marks
            ? {
                regionMarks: test.marks,
                regionPrompts: { number_1: '改成蓝色双人座椅' },
              }
            : {}),
        },
      },
      session: user1,
    });
    assert(
      job.envelope.data.appKey === test.key,
      '局部编辑提交未按工具与参考图正确分流',
    );
    const [version] =
      await sql`SELECT cw.workflow_version_id = j.workflow_version_id AS matches,
        j.parameters ->> 'generationCount' AS count
      FROM jobs j JOIN capability_workflows cw ON cw.capability_code = j.app_key AND cw.active
      WHERE j.id = ${job.envelope.data.id}`;
    assert(
      version?.matches && version.count === '3',
      '局部编辑任务未冻结实际版本及生成数量',
    );
  }
  for (const invalid of [
    { inputAssetIds: [base], localEdit: { baseAssetId: base, mode: 'mask' } },
    {
      inputAssetIds: [derivedMask],
      localEdit: { baseAssetId: reference, mode: 'mask' },
    },
    {
      inputAssetIds: [base, reference],
      localEdit: { baseAssetId: base, mode: 'color' },
    },
    {
      inputAssetIds: [base],
      localEdit: { baseAssetId: base, mode: 'number' },
      inputAnnotations: [{ assetId: annotated, position: 0 }],
      parameters: { ...localInput.parameters, regionMarks: '' },
    },
  ]) {
    await apiRequest('/jobs', {
      body: { ...localInput, ...invalid },
      expectedStatus: 400,
      session: user1,
    });
  }
  await sql`DELETE FROM projects WHERE id = ${referenceProjectId}`;
  const presentationCode = 'text-to-image';
  const presentationPath = `/capabilities/${presentationCode}/presentation`;
  const presentationCapability = await apiRequest<{
    fields: Array<{
      defaultLabel: string;
      key: string;
      label: string;
      source?: { inputName: string; nodeId: string };
    }>;
    presentation: {
      fieldLabels: Record<string, string>;
      quickFieldKeys: string[];
      workflowVersionId: string;
    };
  }>(`/capabilities/${presentationCode}`, { session: admin });
  const presentationInput = presentationCapability.envelope.data.presentation;
  const [previousPresentation] = await sql<
    {
      fieldLabels: Record<string, string>;
      keys: string[];
      labelVersion: null | string;
      updatedAt: Date;
      updatedBy: null | string;
    }[]
  >`
    SELECT quick_field_keys AS keys, field_labels AS "fieldLabels", label_workflow_version_id AS "labelVersion", updated_by AS "updatedBy", updated_at AS "updatedAt"
    FROM capability_parameter_presentations WHERE capability_code = ${presentationCode}
  `;
  try {
    await apiRequest(presentationPath, {
      body: presentationInput,
      method: 'PUT',
      session: user1,
      expectedStatus: 403,
    });
    await apiRequest(presentationPath, {
      body: { ...presentationInput, quickFieldKeys: ['missing'] },
      method: 'PUT',
      session: admin,
      expectedStatus: 400,
    });
    await apiRequest(presentationPath, {
      body: { ...presentationInput, workflowVersionId: randomUUID() },
      method: 'PUT',
      session: admin,
      expectedStatus: 409,
    });
    await apiRequest(presentationPath, {
      body: { ...presentationInput, quickFieldKeys: [] },
      method: 'PUT',
      session: admin,
    });
    const emptyPresentation = await apiRequest<{
      presentation: { quickFieldKeys: string[] };
    }>(`/capabilities/${presentationCode}`, { session: user1 });
    assert(
      emptyPresentation.envelope.data.presentation.quickFieldKeys.length === 0,
      '管理员配置未对普通用户生效',
    );
    // Exercise 040 against an existing 032-style row in a disposable schema.
    await sql.begin(async (transaction) => {
      const upgradeSchema = `labels_upgrade_${randomUUID().replaceAll('-', '')}`;
      await transaction`CREATE SCHEMA ${transaction(upgradeSchema)}`;
      await transaction`SELECT set_config('search_path', ${`${upgradeSchema},public`}, true)`;
      await transaction`CREATE TABLE workflow_versions (id uuid PRIMARY KEY)`;
      await transaction`CREATE TABLE capability_parameter_presentations AS SELECT capability_code, quick_field_keys, updated_by, updated_at FROM public.capability_parameter_presentations WHERE capability_code = ${presentationCode}`;
      await transaction.unsafe(
        await readFile(
          new URL(
            '../migrations/040_capability_parameter_labels.sql',
            import.meta.url,
          ),
          'utf8',
        ),
      );
      const [upgraded] =
        await transaction`SELECT quick_field_keys, field_labels, label_workflow_version_id FROM capability_parameter_presentations`;
      assert(
        upgraded &&
          isDeepStrictEqual(upgraded.quick_field_keys, []) &&
          isDeepStrictEqual(upgraded.field_labels, {}) &&
          upgraded.label_workflow_version_id === null,
        '040 未保留已有展示配置',
      );
      await transaction`DROP SCHEMA ${transaction(upgradeSchema)} CASCADE`;
    });
    const labelKey = presentationInput.quickFieldKeys[0];
    assert(labelKey, '没有可测试的快捷参数');
    const originalField = presentationCapability.envelope.data.fields.find(
      (field) => field.key === labelKey,
    );
    assert(
      originalField?.source?.inputName && originalField.source.nodeId,
      '管理员缺少原始字段信息',
    );
    const [snapshot] = await sql<
      { apiJson: unknown; checksum: string; parameterSchema: unknown }[]
    >`
      SELECT api_json AS "apiJson", parameter_schema AS "parameterSchema", checksum FROM workflow_versions WHERE id = ${presentationInput.workflowVersionId}
    `;
    for (const fieldLabels of [
      { missing: '错误' },
      { [labelKey]: 'a'.repeat(101) },
      { [labelKey]: 42 },
      { prompt: '不可编辑' },
    ]) {
      await apiRequest(presentationPath, {
        body: { ...presentationInput, fieldLabels },
        method: 'PUT',
        session: admin,
        expectedStatus: 400,
      });
    }
    await apiRequest(presentationPath, {
      body: { ...presentationInput, fieldLabels: { [labelKey]: ' 自定名称 ' } },
      method: 'PUT',
      session: user1,
      expectedStatus: 403,
    });
    await apiRequest(presentationPath, {
      body: { ...presentationInput, fieldLabels: { [labelKey]: ' 自定名称 ' } },
      method: 'PUT',
      session: admin,
    });
    const renamed = await apiRequest<
      typeof presentationCapability.envelope.data
    >(`/capabilities/${presentationCode}`, { session: user1 });
    assert(
      renamed.envelope.data.fields.find((field) => field.key === labelKey)
        ?.label === '自定名称',
      '展示名称没有对普通用户持久生效',
    );
    assert(
      renamed.envelope.data.fields.every(
        (field) =>
          !('source' in field) &&
          !('nodeId' in field) &&
          !('inputName' in field),
      ),
      '普通用户得到节点映射',
    );
    // Older clients saving visibility alone must not erase administrator names.
    await apiRequest(presentationPath, {
      body: {
        quickFieldKeys: [],
        workflowVersionId: presentationInput.workflowVersionId,
      },
      method: 'PUT',
      session: admin,
    });
    const legacySaved = await apiRequest<
      typeof presentationCapability.envelope.data
    >(`/capabilities/${presentationCode}`, { session: admin });
    assert(
      legacySaved.envelope.data.presentation.fieldLabels[labelKey] ===
        '自定名称',
      '旧客户端覆盖自定义名称',
    );
    await apiRequest(presentationPath, {
      body: { ...presentationInput, fieldLabels: { [labelKey]: '  ' } },
      method: 'PUT',
      session: admin,
    });
    const reset = await apiRequest<typeof presentationCapability.envelope.data>(
      `/capabilities/${presentationCode}`,
      { session: user1 },
    );
    assert(
      reset.envelope.data.fields.find((field) => field.key === labelKey)
        ?.label === originalField.defaultLabel,
      '清空名称没有恢复默认',
    );
    const [after] =
      await sql`SELECT api_json AS "apiJson", parameter_schema AS "parameterSchema", checksum FROM workflow_versions WHERE id = ${presentationInput.workflowVersionId}`;
    assert(isDeepStrictEqual(snapshot, after), '改名修改了工作流执行快照');
    const reversedKeys = [...presentationInput.quickFieldKeys].toReversed();
    await apiRequest(presentationPath, {
      body: { ...presentationInput, quickFieldKeys: reversedKeys },
      method: 'PUT',
      session: admin,
    });
    const persistedPresentation = await apiRequest<{
      presentation: { quickFieldKeys: string[] };
    }>(`/capabilities/${presentationCode}`, { session: user1 });
    assert(
      JSON.stringify(
        persistedPresentation.envelope.data.presentation.quickFieldKeys,
      ) === JSON.stringify(reversedKeys),
      '外显参数顺序未持久化',
    );
  } finally {
    await (previousPresentation
      ? sql`UPDATE capability_parameter_presentations SET quick_field_keys = ${sql.json(previousPresentation.keys)}, field_labels = ${sql.json(previousPresentation.fieldLabels)}, label_workflow_version_id = ${previousPresentation.labelVersion}, updated_by = ${previousPresentation.updatedBy}, updated_at = ${previousPresentation.updatedAt} WHERE capability_code = ${presentationCode}`
      : sql`DELETE FROM capability_parameter_presentations WHERE capability_code = ${presentationCode}`);
  }
  const visibilityTarget = adminApplications.envelope.data.find(
    (application) => application.capabilityCode,
  );
  assert(visibilityTarget, '没有可用于可见性验收的应用');
  const flowTarget = adminApplications.envelope.data.find(
    (application) =>
      application.key === 'single-image-edit' &&
      application.acceptedAssetTypes.includes('image'),
  );
  assert(flowTarget, '没有可用于资产流转验收的单图工作流');
  const multiFlowTarget = adminApplications.envelope.data.find(
    (application) =>
      application.key === 'multi-image-edit' &&
      application.acceptedAssetTypes.includes('image'),
  );
  assert(multiFlowTarget, '没有可用于精确输入位验收的多图工作流');
  const textToImageTarget = adminApplications.envelope.data.find(
    (application) => application.key === 'text-to-image',
  );
  assert(textToImageTarget, '没有可用于应用单任务互斥验收的文生图工作流');
  const [cmfTemplateBackup] = await sql<
    {
      categories: unknown;
      revision: number;
      updatedAt: Date;
      updatedBy: null | string;
    }[]
  >`
    SELECT
      categories, revision,
      updated_by AS "updatedBy",
      updated_at AS "updatedAt"
    FROM design_prompt_template_catalogs
    WHERE design_mode = 'cmf'
  `;
  assert(cmfTemplateBackup, 'CMF 提示词模板初始目录不存在');
  promptTemplateCatalogBackup = cmfTemplateBackup;
  const initialCmfTemplates = await apiRequest<{
    categories: Array<{ id: string; options: Array<{ id: string }> }>;
    designMode: string;
  }>('/design-prompt-templates/cmf', { session: user1 });
  assert(
    initialCmfTemplates.envelope.data.designMode === 'cmf' &&
      initialCmfTemplates.envelope.data.categories.length > 0,
    '普通用户无法读取 CMF 提示词模板',
  );
  const initialComponentTemplates = await apiRequest<{
    categories: Array<{ id: string }>;
    designMode: string;
  }>('/design-prompt-templates/component', { session: user1 });
  assert(
    initialComponentTemplates.envelope.data.designMode === 'component' &&
      initialComponentTemplates.envelope.data.categories.some(
        (category) => category.id === 'component-type',
      ),
    '普通用户无法读取客室零部件提示词模板',
  );
  const initialCabinTemplates = await apiRequest<{
    categories: Array<{ id: string }>;
    designMode: string;
  }>('/design-prompt-templates/cabin', { session: user1 });
  assert(
    initialCabinTemplates.envelope.data.designMode === 'cabin' &&
      initialCabinTemplates.envelope.data.categories.some(
        (category) => category.id === 'light-environment',
      ) &&
      initialCabinTemplates.envelope.data.categories.some(
        (category) => category.id === 'outside-environment',
      ),
    '普通用户无法读取客室效果与环境更改提示词模板',
  );
  const testPromptCategories = [
    {
      id: 'integration-color',
      name: '验收颜色',
      options: [
        {
          id: 'integration-color-red',
          label: '验收红色',
          value: '验收红色提示词',
        },
      ],
    },
    {
      id: 'integration-material',
      name: '验收材质',
      options: [
        {
          id: 'integration-material-fabric',
          label: '验收布料',
          value: '验收布料提示词',
        },
      ],
    },
  ];
  await apiRequest('/design-prompt-templates/cmf', {
    body: {
      categories: testPromptCategories,
      expectedRevision: cmfTemplateBackup.revision,
    },
    expectedStatus: 403,
    method: 'PUT',
    session: user1,
  });
  await apiRequest('/design-prompt-templates/cmf', {
    body: {
      categories: testPromptCategories,
      expectedRevision: cmfTemplateBackup.revision,
    },
    method: 'PUT',
    session: admin,
  });
  await apiRequest('/design-prompt-templates/cmf', {
    body: {
      categories: testPromptCategories,
      expectedRevision: cmfTemplateBackup.revision,
    },
    expectedStatus: 409,
    method: 'PUT',
    session: admin,
  });
  await apiRequest('/design-prompt-templates/cmf/maintenance', {
    expectedStatus: 403,
    session: user1,
  });
  const maintenance = await apiRequest<{
    defaults: { version: string };
    versions: { revision: number }[];
  }>('/design-prompt-templates/cmf/maintenance', { session: admin });
  assert(
    maintenance.envelope.data.defaults.version &&
      maintenance.envelope.data.versions.some(
        (item) => item.revision === cmfTemplateBackup.revision,
      ),
    '默认目录或历史快照缺失',
  );
  const previewBody = {
    selected: ['integration-color/integration-color-red'],
    workflowKey: 'text-to-image',
    editing: false,
    maxLength: 1000,
  };
  const expanded = await apiRequest<{ errors: string[]; text: string }>(
    '/design-prompt-templates/cmf/preview',
    { method: 'POST', session: user1, body: previewBody },
  );
  assert(
    expanded.envelope.data.text.includes('验收红色提示词') &&
      expanded.envelope.data.errors.length === 0,
    '普通用户无法预览真实配置',
  );
  await apiRequest('/design-prompt-templates/cmf/preview', {
    method: 'POST',
    session: user1,
    expectedStatus: 403,
    body: { ...previewBody, categories: testPromptCategories },
  });
  await apiRequest('/design-prompt-templates/cmf/preview', {
    method: 'POST',
    session: admin,
    expectedStatus: 400,
    body: { ...previewBody, categories: [{ id: 'invalid' }] },
  });
  await apiRequest('/design-prompt-templates/cmf', {
    method: 'PUT',
    session: admin,
    expectedStatus: 400,
    body: {
      expectedRevision: cmfTemplateBackup.revision + 1,
      categories: [{ id: 'invalid' }],
    },
  });
  const oversized = await apiRequest<{ errors: string[] }>(
    '/design-prompt-templates/cmf/preview',
    { method: 'POST', session: user1, body: { ...previewBody, maxLength: 1 } },
  );
  assert(oversized.envelope.data.errors.length > 0, '超长提示词未阻止应用');
  const updatedCmfTemplates = await apiRequest<{
    categories: Array<{ id: string }>;
  }>('/design-prompt-templates/cmf', { session: user1 });
  assert(
    updatedCmfTemplates.envelope.data.categories
      .map((category) => category.id)
      .join(',') === 'integration-color,integration-material',
    '管理员维护的 CMF 提示词模板没有按顺序持久化',
  );
  const restoredTemplates = await apiRequest<{ revision: number }>(
    '/design-prompt-templates/cmf',
    {
      method: 'PUT',
      session: admin,
      body: {
        categories: cmfTemplateBackup.categories,
        expectedRevision: cmfTemplateBackup.revision + 1,
        reason: 'restore-version',
      },
    },
  );
  assert(
    restoredTemplates.envelope.data.revision === cmfTemplateBackup.revision + 2,
    '历史恢复未生成新版本',
  );
  assert(
    visibilityTarget.canManageVisibility,
    '管理员应用列表没有返回可见性管理能力',
  );
  visibilityTestApplication = {
    key: visibilityTarget.key,
    visible: visibilityTarget.visible,
  };
  const visibilityWorkspace = await apiRequest<{ id: string }>(
    '/workflow-instances',
    {
      body: { appKey: visibilityTarget.key, projectId },
      session: user1,
    },
  );
  await apiRequest(`/applications/${visibilityTarget.key}/visibility`, {
    body: { visible: false },
    method: 'PATCH',
    session: admin,
  });
  const hiddenAdminApplications = await apiRequest<
    Array<{ key: string; visible: boolean }>
  >('/applications', { session: admin });
  assert(
    hiddenAdminApplications.envelope.data.some(
      (application) =>
        application.key === visibilityTarget.key && !application.visible,
    ),
    '管理员无法查看已隐藏应用',
  );
  const userApplications = await apiRequest<Array<{ key: string }>>(
    '/applications',
    { session: user1 },
  );
  assert(
    !userApplications.envelope.data.some((app) =>
      ['image-edit-base', 'text-to-image-lora'].includes(app.key),
    ),
    '普通用户仍看到已撤下的工作流入口',
  );
  assert(
    !userApplications.envelope.data.some(
      (application) => application.key === visibilityTarget.key,
    ),
    '普通用户看到了管理员隐藏的应用',
  );
  await apiRequest(`/applications/${visibilityTarget.key}/visibility`, {
    body: { visible: true },
    expectedStatus: 403,
    method: 'PATCH',
    session: user1,
  });
  await apiRequest(`/capabilities/${visibilityTarget.capabilityCode}`, {
    expectedStatus: 404,
    session: user1,
  });
  await apiRequest('/jobs', {
    body: {
      appKey: visibilityTarget.key,
      inputAssetIds: [],
      name: '隐藏应用越权验收',
      parameters: {},
      projectId,
      workspaceInstanceId: visibilityWorkspace.envelope.data.id,
    },
    expectedStatus: 404,
    session: user1,
  });
  await apiRequest(`/applications/${visibilityTarget.key}/visibility`, {
    body: { visible: visibilityTarget.visible },
    method: 'PATCH',
    session: admin,
  });

  const user2Projects = await apiRequest<{ items: Array<{ id: string }> }>(
    '/projects',
    { session: user2 },
  );
  assert(
    !user2Projects.envelope.data.items.some((item) => item.id === projectId),
    '未加入项目的用户看到了测试项目',
  );

  const textAsset = await apiRequest<{ id: string; publicId: string }>(
    '/assets/text',
    {
      body: {
        content: '集成测试文本资产',
        description: runId,
        mimeType: 'text/plain',
        name: '验收文本',
        projectId,
        tags: ['integration-test'],
      },
      session: user1,
    },
  );
  assert(
    /^AST-\d{8,}$/.test(textAsset.envelope.data.publicId),
    '资产业务 ID 格式不正确',
  );
  const textPreview = await apiRequest<{
    content: string;
    mimeType: string;
    mode: string;
  }>(`/assets/${textAsset.envelope.data.id}/preview`, { session: user1 });
  assert(
    textPreview.envelope.data.mode === 'inline' &&
      textPreview.envelope.data.content === '集成测试文本资产',
    '文本资产没有返回可阅读的内容预览',
  );
  await apiRequest(`/assets?projectId=${projectId}`, {
    expectedStatus: 404,
    session: user2,
  });

  const image = avatarPng;
  const prepared = await apiRequest<{
    asset: { id: string };
    upload: { headers: Record<string, string>; method: string; url: string };
  }>('/assets/uploads', {
    body: {
      description: runId,
      filename: 'acceptance.png',
      kind: 'image',
      mimeType: 'image/png',
      name: '验收图片',
      projectId,
      sizeBytes: image.byteLength,
      tags: ['integration-test'],
    },
    session: user1,
  });
  const upload = await fetch(prepared.envelope.data.upload.url, {
    body: image,
    headers: prepared.envelope.data.upload.headers,
    method: prepared.envelope.data.upload.method,
  });
  assert(upload.ok, `对象存储上传失败：${upload.status}`);
  await apiRequest(`/assets/${prepared.envelope.data.asset.id}/complete`, {
    method: 'POST',
    session: user1,
  });
  const favoriteImage = await apiRequest<{
    favorite: boolean;
    folderId?: string;
  }>(`/assets/${prepared.envelope.data.asset.id}/favorite`, {
    body: { favorite: true },
    method: 'PATCH',
    session: user1,
  });
  assert(
    favoriteImage.envelope.data.favorite &&
      favoriteImage.envelope.data.folderId === undefined,
    '收藏资产改变了原始目录归属',
  );
  const favoriteFolders = await apiRequest<
    Array<{
      assetCount: number;
      id: string;
      kind: 'favorites' | 'normal';
      name: string;
    }>
  >(`/asset-folders?projectId=${projectId}`, { session: user1 });
  const matchingFavoriteFolders = favoriteFolders.envelope.data.filter(
    (folder) => folder.name === '收藏',
  );
  assert(
    matchingFavoriteFolders.length === 1 &&
      matchingFavoriteFolders[0]?.kind === 'favorites' &&
      matchingFavoriteFolders[0]?.assetCount === 1,
    '首次收藏没有幂等创建根级“收藏”软链接文件夹',
  );
  const favoriteFolderId = matchingFavoriteFolders[0]?.id;
  assert(favoriteFolderId, '收藏文件夹缺少稳定编号');
  const rootAssetsAfterFavorite = await apiRequest<
    Array<{ favorite: boolean; folderId?: string; id: string }>
  >(`/assets?projectId=${projectId}&folderId=root`, { session: user1 });
  assert(
    rootAssetsAfterFavorite.envelope.data.some(
      (asset) =>
        asset.id === prepared.envelope.data.asset.id &&
        asset.favorite &&
        asset.folderId === undefined,
    ),
    '收藏后原资产没有保留在根目录',
  );
  await apiRequest(`/assets/${prepared.envelope.data.asset.id}/favorite`, {
    body: { favorite: true },
    method: 'PATCH',
    session: user1,
  });
  const foldersAfterRepeatedFavorite = await apiRequest<
    Array<{ id: string; name: string }>
  >(`/asset-folders?projectId=${projectId}`, { session: user1 });
  assert(
    foldersAfterRepeatedFavorite.envelope.data.filter(
      (folder) => folder.name === '收藏',
    ).length === 1,
    '重复收藏创建了多个“收藏”文件夹',
  );
  const favoriteFolderAssets = await apiRequest<
    Array<{ favorite: boolean; id: string }>
  >(`/assets?projectId=${projectId}&folderId=${favoriteFolderId}`, {
    session: user1,
  });
  assert(
    favoriteFolderAssets.envelope.data.some(
      (asset) => asset.id === prepared.envelope.data.asset.id && asset.favorite,
    ),
    '收藏文件夹没有返回已收藏的目标资产',
  );
  const unfavoriteImage = await apiRequest<{
    favorite: boolean;
    folderId?: string;
  }>(`/assets/${prepared.envelope.data.asset.id}/favorite`, {
    body: { favorite: false },
    method: 'PATCH',
    session: user1,
  });
  assert(
    !unfavoriteImage.envelope.data.favorite &&
      unfavoriteImage.envelope.data.folderId === undefined,
    '取消收藏改变了原资产所在文件夹',
  );
  const emptyFavoriteFolder = await apiRequest<Array<{ id: string }>>(
    `/assets?projectId=${projectId}&folderId=${favoriteFolderId}`,
    { session: user1 },
  );
  assert(
    emptyFavoriteFolder.envelope.data.length === 0,
    '取消收藏后收藏文件夹仍保留软链接',
  );
  await apiRequest(`/assets/${prepared.envelope.data.asset.id}/favorite`, {
    body: { favorite: true },
    expectedStatus: 404,
    method: 'PATCH',
    session: user2,
  });
  const rootFolder = await apiRequest<{
    id: string;
    name: string;
    parentId: null | string;
  }>('/asset-folders', {
    body: { name: `方案资料-${runId.slice(-6)}`, projectId },
    session: user1,
  });
  const childFolder = await apiRequest<{ id: string }>('/asset-folders', {
    body: {
      name: '效果图',
      parentId: rootFolder.envelope.data.id,
      projectId,
    },
    session: user1,
  });
  await apiRequest(`/asset-folders/${childFolder.envelope.data.id}`, {
    body: { name: '效果图归档' },
    method: 'PATCH',
    session: user1,
  });
  await apiRequest('/assets/batch', {
    body: {
      assetIds: [prepared.envelope.data.asset.id],
      operation: 'copy',
      projectId,
      targetFolderId: childFolder.envelope.data.id,
    },
    session: user1,
  });
  const childAssets = await apiRequest<
    Array<{ folderId?: string; id: string; name: string }>
  >(`/assets?projectId=${projectId}&folderId=${childFolder.envelope.data.id}`, {
    session: user1,
  });
  const copiedImage = childAssets.envelope.data.find(
    (asset) => asset.name === '验收图片 - 副本',
  );
  assert(
    copiedImage?.folderId === childFolder.envelope.data.id,
    '批量复制没有在目标文件夹创建独立资产',
  );
  const copiedPreview = await apiRequest<{ mode: string; url: string }>(
    `/assets/${copiedImage?.id}/preview`,
    { session: user1 },
  );
  const copiedObject = await fetch(copiedPreview.envelope.data.url);
  assert(
    copiedObject.ok &&
      Buffer.from(await copiedObject.arrayBuffer()).equals(image),
    '复制后的对象资产内容与原资产不一致',
  );
  await apiRequest('/assets/batch', {
    body: {
      assetIds: [copiedImage?.id],
      operation: 'move',
      projectId,
      targetFolderId: rootFolder.envelope.data.id,
    },
    session: user1,
  });
  const movedAssets = await apiRequest<Array<{ id: string }>>(
    `/assets?projectId=${projectId}&folderId=${rootFolder.envelope.data.id}`,
    { session: user1 },
  );
  assert(
    movedAssets.envelope.data.some((asset) => asset.id === copiedImage?.id),
    '批量移动没有更新资产文件夹',
  );
  await apiRequest(`/asset-folders/${rootFolder.envelope.data.id}`, {
    method: 'DELETE',
    session: user1,
  });
  await apiRequest(`/assets/${copiedImage?.id}/preview`, {
    expectedStatus: 404,
    session: user1,
  });
  const renamedTextName = `ZZZ-${runId}`;
  const renamedTextAsset = await apiRequest<{ id: string; name: string }>(
    `/assets/${textAsset.envelope.data.id}`,
    {
      body: { name: renamedTextName },
      method: 'PATCH',
      session: user1,
    },
  );
  assert(
    renamedTextAsset.envelope.data.name === renamedTextName,
    '资产详情修改名称后没有返回持久化结果',
  );
  const linkedAssetDetail = await apiRequest<{
    id: string;
    name: string;
    projectId: string;
  }>(`/assets/${textAsset.envelope.data.id}`, { session: user1 });
  assert(
    linkedAssetDetail.envelope.data.id === textAsset.envelope.data.id &&
      linkedAssetDetail.envelope.data.name === renamedTextName &&
      linkedAssetDetail.envelope.data.projectId === projectId,
    '资产详情深链没有返回目标资产的持久化信息',
  );
  await apiRequest(`/assets/${textAsset.envelope.data.id}`, {
    expectedStatus: 404,
    session: user2,
  });
  await apiRequest(`/assets/${textAsset.envelope.data.id}`, {
    body: { name: '越权重命名' },
    expectedStatus: 404,
    method: 'PATCH',
    session: user2,
  });
  const alphabeticTextAsset = await apiRequest<{ id: string }>('/assets/text', {
    body: {
      content: '用于资产名称排序验收',
      description: runId,
      mimeType: 'text/plain',
      name: `AAA-${runId}`,
      projectId,
      tags: ['integration-test', 'sort'],
    },
    session: user1,
  });
  const assetsByNameAsc = await apiRequest<Array<{ id: string; name: string }>>(
    `/assets?projectId=${projectId}&sortBy=name&sortOrder=asc`,
    {
      session: user1,
    },
  );
  const sortedTextIds = assetsByNameAsc.envelope.data
    .filter((asset) =>
      [
        alphabeticTextAsset.envelope.data.id,
        textAsset.envelope.data.id,
      ].includes(asset.id),
    )
    .map((asset) => asset.id);
  assert(
    sortedTextIds[0] === alphabeticTextAsset.envelope.data.id &&
      sortedTextIds[1] === textAsset.envelope.data.id,
    '资产名称正序没有由服务端稳定执行',
  );
  const assetsByNameDesc = await apiRequest<Array<{ id: string }>>(
    `/assets?projectId=${projectId}&sortBy=name&sortOrder=desc`,
    { session: user1 },
  );
  const reverseSortedTextIds = assetsByNameDesc.envelope.data
    .filter((asset) => sortedTextIds.includes(asset.id))
    .map((asset) => asset.id);
  assert(
    reverseSortedTextIds[0] === textAsset.envelope.data.id &&
      reverseSortedTextIds[1] === alphabeticTextAsset.envelope.data.id,
    '资产名称倒序没有由服务端稳定执行',
  );
  const assetsByType = await apiRequest<Array<{ id: string; type: string }>>(
    `/assets?projectId=${projectId}&sortBy=type&sortOrder=asc`,
    { session: user1 },
  );
  const typeOrder = assetsByType.envelope.data
    .filter((asset) =>
      [prepared.envelope.data.asset.id, textAsset.envelope.data.id].includes(
        asset.id,
      ),
    )
    .map((asset) => asset.type);
  assert(
    typeOrder.join(',') === 'image,text',
    `资产类型排序错误：${typeOrder.join(',')}`,
  );
  const assetsByCreatedAt = await apiRequest<Array<{ createdAt: string }>>(
    `/assets?projectId=${projectId}&sortBy=createdAt&sortOrder=desc`,
    { session: user1 },
  );
  assert(
    assetsByCreatedAt.envelope.data.every(
      (asset, index, items) =>
        index === 0 ||
        Date.parse(items[index - 1]?.createdAt ?? '') >=
          Date.parse(asset.createdAt),
    ),
    '资产创建时间倒序不正确',
  );
  const modelBytes = Buffer.from('glTF-integration-preview');
  const preparedModel = await apiRequest<{
    asset: { id: string };
    upload: { headers: Record<string, string>; method: string; url: string };
  }>('/assets/uploads', {
    body: {
      description: runId,
      filename: 'integration.glb',
      kind: 'model3d',
      mimeType: 'model/gltf-binary',
      name: '集成验收三维模型',
      projectId,
      sizeBytes: modelBytes.byteLength,
      tags: ['integration-test', 'model3d'],
    },
    session: user1,
  });
  const modelUpload = await fetch(preparedModel.envelope.data.upload.url, {
    body: modelBytes,
    headers: preparedModel.envelope.data.upload.headers,
    method: preparedModel.envelope.data.upload.method,
  });
  assert(modelUpload.ok, `3D 模型对象上传失败：${modelUpload.status}`);
  await apiRequest(`/assets/${preparedModel.envelope.data.asset.id}/complete`, {
    method: 'POST',
    session: user1,
  });
  const modelPreview = await apiRequest<{
    mimeType: string;
    mode: string;
    url: string;
  }>(`/assets/${preparedModel.envelope.data.asset.id}/preview`, {
    session: user1,
  });
  const modelPreviewObject = await fetch(modelPreview.envelope.data.url);
  assert(
    modelPreview.envelope.data.mode === 'url' &&
      modelPreview.envelope.data.mimeType === 'model/gltf-binary' &&
      modelPreviewObject.ok &&
      Buffer.from(await modelPreviewObject.arrayBuffer()).equals(modelBytes),
    '3D 模型没有返回可供网页查看器加载的真实对象地址',
  );
  const derivedPrepared = await apiRequest<{
    asset: { id: string };
    upload: { headers: Record<string, string>; method: string; url: string };
  }>('/assets/uploads', {
    body: {
      derivedFromAssetId: prepared.envelope.data.asset.id,
      description: `${runId} mask`,
      filename: 'acceptance-mask.png',
      kind: 'image',
      mimeType: 'image/png',
      name: '验收遮罩输入',
      projectId,
      sizeBytes: image.byteLength,
      tags: ['integration-test', '遮罩'],
    },
    session: user1,
  });
  const derivedUpload = await fetch(derivedPrepared.envelope.data.upload.url, {
    body: image,
    headers: derivedPrepared.envelope.data.upload.headers,
    method: derivedPrepared.envelope.data.upload.method,
  });
  assert(derivedUpload.ok, `遮罩资产上传失败：${derivedUpload.status}`);
  await apiRequest(
    `/assets/${derivedPrepared.envelope.data.asset.id}/complete`,
    { method: 'POST', session: user1 },
  );
  const assetsWithLineage = await apiRequest<
    Array<{ derivedFromAssetId?: string; id: string }>
  >(`/assets?projectId=${projectId}`, { session: user1 });
  assert(
    assetsWithLineage.envelope.data.find(
      (asset) => asset.id === derivedPrepared.envelope.data.asset.id,
    )?.derivedFromAssetId === prepared.envelope.data.asset.id,
    '遮罩资产没有返回遮罩前原始底图血缘',
  );
  const rejectedDerivedAsset = await apiRequest<unknown>('/assets/uploads', {
    body: {
      derivedFromAssetId: textAsset.envelope.data.id,
      description: `${runId} invalid mask source`,
      filename: 'invalid-mask-source.png',
      kind: 'image',
      mimeType: 'image/png',
      name: '非法遮罩血缘',
      projectId,
      sizeBytes: image.byteLength,
      tags: ['integration-test'],
    },
    expectedStatus: 400,
    session: user1,
  });
  assert(
    rejectedDerivedAsset.envelope.code === 'INVALID_DERIVED_ASSET',
    '遮罩资产接受了非图片原始资产作为血缘',
  );
  const imagePreview = await apiRequest<{
    mimeType: string;
    mode: string;
    url: string;
  }>(`/assets/${prepared.envelope.data.asset.id}/preview`, { session: user1 });
  assert(
    imagePreview.envelope.data.mode === 'url' &&
      imagePreview.envelope.data.mimeType === 'image/png',
    '图片资产没有返回浏览器预览地址',
  );
  const previewObject = await fetch(imagePreview.envelope.data.url);
  assert(previewObject.ok, `图片预览对象读取失败：${previewObject.status}`);
  assert(
    Buffer.from(await previewObject.arrayBuffer()).equals(image),
    '图片预览内容与原始资产不一致',
  );
  await apiRequest(`/assets/${prepared.envelope.data.asset.id}/preview`, {
    expectedStatus: 404,
    session: user2,
  });

  // Deletion preserves historical snapshots; a queued job may not have an execution yet.
  await apiRequest(workflowMetadataPath, {
    method: 'DELETE',
    expectedStatus: 401,
  });
  await apiRequest(workflowMetadataPath, {
    method: 'DELETE',
    session: user1,
    expectedStatus: 403,
  });
  await apiRequest('/workflow-management/not-a-uuid', {
    method: 'DELETE',
    session: admin,
    expectedStatus: 400,
  });
  await apiRequest(`/workflow-management/${randomUUID()}`, {
    method: 'DELETE',
    session: admin,
    expectedStatus: 404,
  });
  await apiRequest(workflowMetadataPath, {
    method: 'DELETE',
    session: admin,
    expectedStatus: 409,
  });
  await sql`UPDATE capability_workflows SET active = false WHERE capability_code = ${metadataWorkflowCode}`;
  const [deleteVersion] = await sql<{ id: string }[]>`
    SELECT id FROM workflow_versions WHERE workflow_id = ${metadataWorkflowId} LIMIT 1
  `;
  assert(deleteVersion, '缺少测试工作流版本');
  const versionId = deleteVersion.id;
  const [deleteWorkspace] = await sql<{ id: string }[]>`
    INSERT INTO workflow_workspace_instances (user_id, project_id, app_key, title)
    VALUES (${user1.id}, ${projectId}, 'text-to-image', ${`${runId}-delete-context`}) RETURNING id
  `;
  assert(deleteWorkspace, '缺少测试执行上下文');
  const [historicalJob] = await sql<{ id: string }[]>`
    INSERT INTO jobs (project_id, app_key, name, parameters, created_by, status, workflow_version_id, workspace_instance_id)
    VALUES (${projectId}, 'text-to-image', ${`${runId}-workflow-delete`}, '{}', ${user1.id}, 'queued', ${versionId}, ${deleteWorkspace.id}) RETURNING id
  `;
  assert(historicalJob, '缺少删除保护测试任务');
  await apiRequest(workflowMetadataPath, {
    method: 'DELETE',
    session: admin,
    expectedStatus: 409,
  });
  await sql`UPDATE jobs SET status = 'succeeded', progress = 100 WHERE id = ${historicalJob.id}`;
  await apiRequest(workflowMetadataPath, { method: 'DELETE', session: admin });
  await apiRequest(workflowMetadataPath, {
    method: 'DELETE',
    session: admin,
    expectedStatus: 404,
  });
  await apiRequest(workflowMetadataPath, {
    method: 'PUT',
    session: admin,
    body: { name: '不可编辑' },
    expectedStatus: 404,
  });
  await apiRequest(`${workflowMetadataPath}/versions`, {
    session: admin,
    body: { apiJson, ...catalogEntry.version },
    expectedStatus: 404,
  });
  const afterDeleteOverview = await apiRequest<{
    workflows: Array<{ id: string }>;
  }>('/workflow-management', { session: admin });
  assert(
    !afterDeleteOverview.envelope.data.workflows.some(
      (w) => w.id === metadataWorkflowId,
    ),
    '已删除工作流仍在管理列表',
  );
  await seedWorkflowCatalogEntry(
    {
      ...catalogEntry,
      application: { ...catalogEntry.application, key: metadataWorkflowCode },
      workflow: { ...catalogEntry.workflow, code: metadataWorkflowCode },
    },
    apiJson,
    admin.id,
  );
  const [retained] = await sql<
    { audit: boolean; deleted: boolean; job: boolean; version: boolean }[]
  >`
    SELECT deleted_at IS NOT NULL AS deleted,
      EXISTS(SELECT 1 FROM workflow_versions WHERE id = ${versionId}) AS version,
      EXISTS(SELECT 1 FROM jobs WHERE id = ${historicalJob.id}) AS job,
      EXISTS(SELECT 1 FROM audit_events WHERE action = 'workflow.delete' AND target_id = ${metadataWorkflowId}) AS audit
    FROM workflow_definitions WHERE id = ${metadataWorkflowId}
  `;
  assert(
    retained?.deleted && retained.version && retained.job && retained.audit,
    '逻辑删除/历史/初始化/审计不完整',
  );
  // Remove only this test job before the existing workflow cleanup (RESTRICT FK).
  await sql`DELETE FROM jobs WHERE id = ${historicalJob.id}`;
  console.warn(
    '工作流删除集成通过：认证、权限、绑定/排队保护、历史保留、初始化不复活及审计。',
  );

  // Binding must preserve the capability contract, even for a privileged administrator.
  const [textBinding] = await sql<{ id: string }[]>`
    SELECT workflow_version_id AS id FROM capability_workflows
    WHERE capability_code = 'text-to-image' AND active = true
  `;
  const [modelBinding] = await sql<{ id: string }[]>`
    SELECT workflow_version_id AS id FROM capability_workflows
    WHERE capability_code = 'multiview-to-3d' AND active = true
  `;
  const [loraTextVersion] = await sql<{ id: string }[]>`
    SELECT cw.workflow_version_id AS id FROM capability_workflows cw
    JOIN workflow_versions wv ON wv.id = cw.workflow_version_id
    JOIN workflow_definitions wd ON wd.id = wv.workflow_id
    WHERE cw.capability_code = 'text-to-image-lora' AND wd.status = 'published'
    ORDER BY wv.version DESC LIMIT 1
  `;
  assert(
    textBinding && modelBinding && loraTextVersion,
    '缺少绑定回归用的内置工作流',
  );
  const bindPath = '/capabilities/text-to-image/workflow';
  await apiRequest(bindPath, {
    method: 'PUT',
    expectedStatus: 401,
    body: { workflowVersionId: modelBinding.id },
  });
  await apiRequest(bindPath, {
    method: 'PUT',
    expectedStatus: 403,
    session: user1,
    body: { workflowVersionId: modelBinding.id },
  });
  const incompatible = await apiRequest(bindPath, {
    method: 'PUT',
    expectedStatus: 400,
    session: admin,
    body: { workflowVersionId: modelBinding.id },
  });
  assert(
    incompatible.envelope.code === 'WORKFLOW_CONTRACT_MISMATCH',
    '误绑定未返回明确契约错误',
  );
  const [unchangedBinding] = await sql<{ id: string }[]>`
    SELECT workflow_version_id AS id FROM capability_workflows
    WHERE capability_code = 'text-to-image' AND active = true
  `;
  assert(unchangedBinding?.id === textBinding.id, '拒绝误绑定时破坏了原绑定');
  try {
    await Promise.all(
      [textBinding, loraTextVersion].map((version) =>
        apiRequest(bindPath, {
          method: 'PUT',
          session: admin,
          body: { workflowVersionId: version.id },
        }),
      ),
    );
    const [active] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM capability_workflows
      WHERE capability_code = 'text-to-image' AND active = true
    `;
    assert(active?.count === 1, '并发替换后出现多个有效绑定');
  } finally {
    await apiRequest(bindPath, {
      method: 'PUT',
      session: admin,
      body: { workflowVersionId: textBinding.id },
    });
  }
  console.warn(
    '工作流绑定集成通过：认证、权限、输入输出契约、不误改原绑定及并发替换。',
  );

  const reportLimits = await apiRequest<{
    limits: { imagesPerSection: number; sections: number; totalImages: number };
  }>('/reports/status', { session: user1 });
  assert(
    reportLimits.envelope.data.limits.imagesPerSection === 20 &&
      reportLimits.envelope.data.limits.totalImages === 160 &&
      reportLimits.envelope.data.limits.sections === 8,
    '报告状态接口与数量策略不同步',
  );
  await apiRequest('/reports/generations', {
    session: user1,
    expectedStatus: 400,
    body: {
      projectId,
      name: '拒绝第21张图',
      title: '数量边界',
      format: 'docx',
      reportType: 'design-proposal',
      sections: [
        {
          title: '超限章节',
          images: Array.from({ length: 21 }, () => ({
            assetId: prepared.envelope.data.asset.id,
          })),
        },
      ],
    },
  });
  await apiRequest(`/capabilities/${metadataWorkflowCode}/workflow`, {
    method: 'PUT',
    session: admin,
    expectedStatus: 400,
    body: { workflowVersionId: versionId },
  });

  // Exercise the real CPU report worker, database and private object store.
  // Template mode must not depend on Presenton/vLLM or enqueue GPU work.
  for (const format of ['docx', 'pptx', 'md'] as const) {
    const title = `模板报告回归 ${format}`;
    const report = await apiRequest<{ id: string }>('/reports/generations', {
      body: {
        format,
        generationMode: 'template',
        name: `${runId}-report-${format}`,
        projectId,
        reportType: 'design-proposal',
        title,
        sections: [
          {
            title: '单图正文',
            body: '客室方案说明',
            images: [
              { assetId: prepared.envelope.data.asset.id, caption: '测试图' },
            ],
          },
          {
            title: '单图展示',
            images: [{ assetId: prepared.envelope.data.asset.id }],
          },
          {
            title: '20张图片章节',
            body: '验证每章20张图片的完整导出',
            images: Array.from({ length: 20 }, (_, index) => ({
              assetId: prepared.envelope.data.asset.id,
              caption: `第${index + 1}张图`,
            })),
          },
        ],
      },
      session: user1,
    });
    const deadline = Date.now() + 30_000;
    let status = 'queued';
    while (Date.now() < deadline) {
      const [job] = await sql<{ status: string }[]>`
        SELECT status FROM jobs WHERE id = ${report.envelope.data.id}
      `;
      status = job?.status ?? 'missing';
      if (['cancelled', 'failed', 'succeeded'].includes(status)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert(status === 'succeeded', `真实 ${format} 模板报告未成功：${status}`);
    const jobs = await apiRequest<Array<{ id: string; outputAssetId: string }>>(
      `/jobs?projectId=${projectId}`,
      { session: user1 },
    );
    const outputId = jobs.envelope.data.find(
      (job) => job.id === report.envelope.data.id,
    )?.outputAssetId;
    assert(outputId, '报告任务没有输出资产');
    const asset = await apiRequest<{ type: string }>(`/assets/${outputId}`, {
      session: user1,
    });
    const [stored] = await sql<{ saved: boolean }[]>`
      SELECT saved_at IS NOT NULL AS saved FROM assets WHERE id = ${outputId}
    `;
    assert(
      asset.envelope.data.type === (format === 'md' ? 'text' : 'document') &&
        stored?.saved,
      '报告未按格式登记为已入库资产',
    );
    const download = await apiRequest<{ url: string }>(
      `/assets/${outputId}/download`,
      { session: user1 },
    );
    const response = await fetch(download.envelope.data.url);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert(response.ok && bytes.length > 100, '报告对象为空或下载失败');
    if (format === 'md') {
      assert(
        bytes.toString('utf8').includes(title) &&
          bytes.toString('utf8').includes('data:image/png;base64,'),
        'Markdown 报告缺少正文或内嵌图片',
      );
    } else {
      assert(
        bytes.subarray(0, 2).toString('ascii') === 'PK',
        '报告不是有效的 OOXML 压缩包',
      );
    }
    await apiRequest(`/assets/${outputId}/download`, {
      expectedStatus: 404,
      session: user2,
    });
  }
  console.warn(
    '模板报告集成通过：真实 CPU Worker、DOCX/PPTX/Markdown、每章20张图、自动入库及私有对象下载；未调用 AI/GPU。',
  );

  // Uploaded native templates: real presigned upload, reviewed bindings,
  // immutable snapshots, optimistic revision control, private downloads and CPU output.
  for (const format of ['docx', 'pptx'] as const) {
    const starter = await getStarterTemplate(format);
    const upload = await apiRequest<{
      id: string;
      upload: { headers: Record<string, string>; url: string };
    }>('/report-templates/uploads', {
      session: user1,
      body: {
        projectId,
        name: `${runId}-${format}-template`,
        filename: `reviewed.${format}`,
        sizeBytes: starter.source.byteLength,
      },
    });
    const id = upload.envelope.data.id;
    const put = await fetch(upload.envelope.data.upload.url, {
      method: 'PUT',
      headers: upload.envelope.data.upload.headers,
      body: Buffer.from(starter.source),
    });
    assert(put.ok, '报告模板直传失败');
    const parsed = await apiRequest<ReportTemplateView>(
      `/report-templates/${id}/complete`,
      { session: user1, body: {} },
    );
    assert(
      parsed.envelope.data.status === 'draft' &&
        parsed.envelope.data.sha256.length === 64,
      '模板未经过真实解析',
    );
    await apiRequest(`/report-templates/${id}/download`, {
      session: user2,
      expectedStatus: 404,
    });
    const reviewed = await apiRequest<ReportTemplateView>(
      `/report-templates/${id}`,
      {
        method: 'PUT',
        session: user1,
        body: {
          name: `已确认模板 ${format}`,
          revision: parsed.envelope.data.revision,
          configuration: starter.snapshot.configuration,
        },
      },
    );
    const oldRevision = reviewed.envelope.data.revision;
    const job = await apiRequest<{ id: string }>('/reports/generations', {
      session: user1,
      body: {
        format,
        generationMode: 'template',
        name: `上传模板 ${format}`,
        projectId,
        reportType: 'design-proposal',
        title: '原模板格式验收',
        summary: '固定格式与可变内容验证',
        reportTemplateId: id,
        reportTemplateRevision: oldRevision,
        sections: [
          {
            title: '原生章节',
            body: '保持字体、母版与页眉页脚，完成后仍需审阅。',
            images: [
              {
                assetId: prepared.envelope.data.asset.id,
                caption: '模板位置配图',
              },
            ],
          },
        ],
      },
    });
    await apiRequest(`/report-templates/${id}`, {
      method: 'PUT',
      session: user1,
      body: {
        name: '后续修订',
        revision: oldRevision,
        configuration: starter.snapshot.configuration,
      },
    });
    await apiRequest(`/report-templates/${id}`, {
      method: 'PUT',
      session: user1,
      expectedStatus: 409,
      body: {
        name: '并发旧版更新',
        revision: oldRevision,
        configuration: starter.snapshot.configuration,
      },
    });
    await apiRequest(`/report-templates/${id}`, {
      method: 'DELETE',
      session: user1,
    });
    await apiRequest(`/report-templates/${id}/download`, {
      session: user1,
      expectedStatus: 404,
    });
    const [execution] = await sql<
      { revision: number; sha: string }[]
    >`SELECT (template_snapshot->>'revision')::int AS revision, template_snapshot->>'sha256' AS sha FROM report_generation_executions WHERE job_id = ${job.envelope.data.id}`;
    assert(
      execution?.revision === oldRevision &&
        execution.sha === parsed.envelope.data.sha256,
      '已提交任务的模板快照被后续编辑改变',
    );
    const deadline = Date.now() + 30_000;
    let state = 'queued';
    while (Date.now() < deadline) {
      const [row] = await sql<
        { status: string }[]
      >`SELECT status FROM jobs WHERE id = ${job.envelope.data.id}`;
      state = row?.status ?? 'missing';
      if (['cancelled', 'failed', 'succeeded'].includes(state)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert(
      state === 'succeeded',
      `归档后历史模板任务未成功：${format} ${state}`,
    );
    // Reusing an unexpired PUT URL cannot modify the immutable reviewed object.
    const overwrite = await fetch(upload.envelope.data.upload.url, {
      method: 'PUT',
      headers: upload.envelope.data.upload.headers,
      body: Buffer.from('changed source'),
    });
    assert(overwrite.ok, '上传 URL 重放夹具失败');
    const [snapshot] = await sql<
      { key: string }[]
    >`SELECT template_snapshot->>'objectKey' AS key FROM report_generation_executions WHERE job_id = ${job.envelope.data.id}`;
    assert(
      snapshot?.key !== `${projectId}/report-templates/${id}/source.${format}`,
      '模板仍指向可重放上传地址',
    );
    await deleteObject(`${projectId}/report-templates/${id}/source.${format}`);
  }
  console.warn(
    '上传模板集成通过：DOCX/PPTX 原生上传、字段确认、项目隔离、乐观锁、不可变来源与任务快照、归档后历史任务继续生成。',
  );

  // Read access to a source project is enough; output still belongs to a writable target.
  const reportDestination = await apiRequest<{ id: string }>('/projects', {
    body: { name: `${runId}-cross-report`, description: '跨项目报告验收' },
    session: user1,
  });
  const reportProjectId = reportDestination.envelope.data.id;
  disposableProjectIds.push(reportProjectId);
  await sql`UPDATE project_members SET project_role = 'viewer' WHERE project_id = ${projectId} AND user_id = ${user1.id}`;
  const crossInput = {
    format: 'pptx',
    generationMode: 'template',
    name: `${runId}-cross-report`,
    projectId: reportProjectId,
    reportType: 'design-proposal',
    title: '跨项目图片报告',
    sections: [
      {
        title: '来源图片',
        images: [{ assetId: prepared.envelope.data.asset.id }],
      },
    ],
  };
  const crossReport = await apiRequest<{ id: string }>('/reports/generations', {
    body: crossInput,
    session: user1,
  });
  const crossDeadline = Date.now() + 30_000;
  let crossStatus = 'queued';
  while (Date.now() < crossDeadline) {
    const [job] = await sql<
      { status: string }[]
    >`SELECT status FROM jobs WHERE id = ${crossReport.envelope.data.id}`;
    crossStatus = job?.status ?? 'missing';
    if (['failed', 'succeeded'].includes(crossStatus)) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert(
    crossStatus === 'succeeded',
    `跨项目只读来源 PPT 生成失败：${crossStatus}`,
  );
  const [crossOutput] = await sql<{ projectId: string }[]>`
    SELECT asset.project_id AS "projectId" FROM job_outputs output JOIN assets asset ON asset.id = output.asset_id
    WHERE output.job_id = ${crossReport.envelope.data.id}`;
  assert(crossOutput?.projectId === reportProjectId, '跨项目报告输出归属错误');
  await apiRequest('/reports/generations', {
    body: { ...crossInput, projectId },
    session: user1,
    expectedStatus: 403,
  });
  await sql`DELETE FROM project_members WHERE project_id = ${projectId} AND user_id = ${user1.id}`;
  await apiRequest('/reports/generations', {
    body: crossInput,
    session: user1,
    expectedStatus: 404,
  });
  await sql`INSERT INTO project_members (project_id, user_id, project_role) VALUES (${projectId}, ${user1.id}, 'owner')`;
  await sql`UPDATE assets SET saved_at = NULL WHERE id = ${prepared.envelope.data.asset.id}`;
  await apiRequest('/reports/generations', {
    body: crossInput,
    session: user1,
    expectedStatus: 400,
  });
  await sql`UPDATE assets SET saved_at = now() WHERE id = ${prepared.envelope.data.asset.id}`;
  console.warn(
    '跨项目报告：只读来源成功、输出归属正确、只读目标/越权来源/未入库图片拒绝。',
  );

  const textWorkspace = await apiRequest<{ id: string }>(
    '/workflow-instances',
    {
      body: { appKey: textToImageTarget.key, projectId },
      session: user1,
    },
  );
  const alternateTextWorkspace = await apiRequest<{ id: string }>(
    '/workflow-instances',
    {
      body: { appKey: textToImageTarget.key, projectId },
      session: user1,
    },
  );
  const flowWorkspace = await apiRequest<{ id: string }>(
    '/workflow-instances',
    {
      body: { appKey: flowTarget.key, projectId },
      session: user1,
    },
  );
  const multiFlowWorkspace = await apiRequest<{ id: string }>(
    '/workflow-instances',
    {
      body: { appKey: multiFlowTarget.key, projectId },
      session: user1,
    },
  );
  const stagingWorkspace = visibilityWorkspace;

  const activeWorkspaceJobId = randomUUID();
  await sql`
    INSERT INTO jobs (
      id, project_id, app_key, name, parameters, created_by,
      status, progress, stage, workspace_instance_id
    ) VALUES (
      ${activeWorkspaceJobId}, ${projectId}, ${textToImageTarget.key},
      '单实例互斥验收', '{}'::jsonb, ${user1.id},
      'queued', 0, '等待执行', ${textWorkspace.envelope.data.id}
    )
  `;
  const duplicateWorkspaceJob = await apiRequest<unknown>('/jobs', {
    body: {
      appKey: textToImageTarget.key,
      inputAssetIds: [],
      name: '重复应用任务',
      parameters: {},
      projectId,
      workspaceInstanceId: textWorkspace.envelope.data.id,
    },
    expectedStatus: 409,
    session: user1,
  });
  assert(
    duplicateWorkspaceJob.envelope.code === 'WORKSPACE_INSTANCE_JOB_ACTIVE',
    '同一应用会话的第二个进行中任务没有被后端阻止',
  );
  const parallelWorkspaceJob = await apiRequest<{ id: string }>('/jobs', {
    body: {
      appKey: textToImageTarget.key,
      inputAssetIds: [],
      name: '另一应用会话任务',
      parameters: {},
      projectId,
      workspaceInstanceId: alternateTextWorkspace.envelope.data.id,
    },
    session: user1,
  });
  await settleJobsForIntegration(
    [activeWorkspaceJobId, parallelWorkspaceJob.envelope.data.id],
    '互斥验收完成',
  );

  const automaticTitleConversation = await apiRequest<{
    id: string;
    title: string;
  }>('/design-conversations', {
    body: { projectId },
    session: user1,
  });
  const automaticTitleJob = await apiRequest<{
    designMode?: string;
    id: string;
  }>('/jobs', {
    body: {
      appKey: textToImageTarget.key,
      designConversationId: automaticTitleConversation.envelope.data.id,
      designMode: 'cmf',
      inputAssetIds: [],
      name: '自动会话标题验收',
      parameters: {
        prompt: '设计现代轨道客室空间并优化照明与耐用材质并提升乘客体验',
      },
      projectId,
    },
    session: user1,
  });
  assert(
    automaticTitleJob.envelope.data.designMode === 'cmf',
    '任务创建响应没有保留 CMF 设计模式',
  );
  const designModeJobs = await apiRequest<
    Array<{ designMode?: string; id: string }>
  >(`/jobs?projectId=${projectId}`, { session: user1 });
  assert(
    designModeJobs.envelope.data.find(
      (job) => job.id === automaticTitleJob.envelope.data.id,
    )?.designMode === 'cmf',
    '任务历史没有恢复 CMF 设计模式',
  );
  const automaticallyTitled = await apiRequest<
    Array<{ id: string; title: string }>
  >(`/design-conversations?projectId=${projectId}`, { session: user1 });
  assert(
    automaticallyTitled.envelope.data.find(
      (item) => item.id === automaticTitleConversation.envelope.data.id,
    )?.title === '设计现代轨道客室空间并优化照明与耐用材…',
    '新设计会话没有使用首次文本生成简短名称',
  );
  await settleJobsForIntegration(
    [automaticTitleJob.envelope.data.id],
    '自动标题验收完成',
  );
  await apiRequest(
    `/design-conversations/${automaticTitleConversation.envelope.data.id}`,
    {
      body: { projectId, title: '用户手动命名的设计会话' },
      method: 'PATCH',
      session: user1,
    },
  );
  const manualTitleJob = await apiRequest<{ id: string }>('/jobs', {
    body: {
      appKey: textToImageTarget.key,
      designConversationId: automaticTitleConversation.envelope.data.id,
      inputAssetIds: [],
      name: '手动会话标题保护验收',
      parameters: { prompt: '这段新文本不能覆盖用户手动设置的会话名称' },
      projectId,
    },
    session: user1,
  });
  const manuallyTitled = await apiRequest<Array<{ id: string; title: string }>>(
    `/design-conversations?projectId=${projectId}`,
    { session: user1 },
  );
  assert(
    manuallyTitled.envelope.data.find(
      (item) => item.id === automaticTitleConversation.envelope.data.id,
    )?.title === '用户手动命名的设计会话',
    '后续任务覆盖了用户手动设置的会话名称',
  );
  await settleJobsForIntegration(
    [manualTitleJob.envelope.data.id],
    '手动标题保护验收完成',
  );

  const designConversation = await apiRequest<{
    id: string;
    publicId: string;
    title: string;
  }>('/design-conversations', {
    body: { projectId, title: '统一设计会话验收' },
    session: user1,
  });
  assert(
    /^DSC-\d{8,}$/.test(designConversation.envelope.data.publicId),
    '设计会话必须返回统一业务编号',
  );
  const resolvedConversation = await apiRequest<{ projectId: string }>(
    `/design-conversations/${designConversation.envelope.data.id}`,
    { session: user1 },
  );
  assert(
    resolvedConversation.envelope.data.projectId === projectId,
    '会话直达链接没有返回授权项目',
  );
  await apiRequest(
    `/design-conversations/${designConversation.envelope.data.id}`,
    { session: user2, expectedStatus: 404 },
  );
  await apiRequest(
    `/design-conversations/${designConversation.envelope.data.id}`,
    { session: admin, expectedStatus: 404 },
  );

  const parallelDesignConversation = await apiRequest<{ id: string }>(
    '/design-conversations',
    { body: { projectId, title: '并行设计会话验收' }, session: user1 },
  );
  const listedDesignConversations = await apiRequest<
    Array<{ id: string; title: string }>
  >(`/design-conversations?projectId=${projectId}`, { session: user1 });
  assert(
    listedDesignConversations.envelope.data.some(
      (item) => item.id === designConversation.envelope.data.id,
    ),
    '新建设计会话没有出现在项目历史列表',
  );
  await apiRequest(`/design-conversations?projectId=${projectId}`, {
    expectedStatus: 404,
    session: user2,
  });
  await apiRequest(
    `/design-conversations/${designConversation.envelope.data.id}`,
    {
      body: { projectId, title: '重命名后的统一设计会话' },
      method: 'PATCH',
      session: user1,
    },
  );

  const activeDesignJobId = randomUUID();
  await sql`
    INSERT INTO jobs (
      id, project_id, app_key, name, parameters, created_by,
      status, progress, stage, design_conversation_id
    ) VALUES (
      ${activeDesignJobId}, ${projectId}, ${textToImageTarget.key},
      '设计会话互斥验收', '{}'::jsonb, ${user1.id},
      'queued', 0, '等待执行', ${designConversation.envelope.data.id}
    )
  `;
  const duplicateDesignJob = await apiRequest<unknown>('/jobs', {
    body: {
      appKey: textToImageTarget.key,
      designConversationId: designConversation.envelope.data.id,
      inputAssetIds: [],
      name: '同一设计会话重复任务',
      parameters: {},
      projectId,
    },
    expectedStatus: 409,
    session: user1,
  });
  assert(
    duplicateDesignJob.envelope.code === 'DESIGN_CONVERSATION_JOB_ACTIVE',
    '同一设计会话的第二个进行中任务没有被后端阻止',
  );
  const parallelDesignJob = await apiRequest<{ id: string; publicId: string }>(
    '/jobs',
    {
      body: {
        appKey: textToImageTarget.key,
        designConversationId: parallelDesignConversation.envelope.data.id,
        inputAssetIds: [],
        name: '不同设计会话并行任务',
        parameters: {},
        projectId,
      },
      session: user1,
    },
  );
  assert(
    /^TSK-\d{8,}$/.test(parallelDesignJob.envelope.data.publicId),
    '任务业务 ID 格式不正确',
  );
  await apiRequest('/jobs/batch', {
    body: {
      jobIds: [activeDesignJobId],
      operation: 'archive',
      projectId,
    },
    expectedStatus: 409,
    session: user1,
  });
  const activeRoundPath = `/design-conversations/${designConversation.envelope.data.id}/rounds/${activeDesignJobId}?projectId=${projectId}`;
  for (const status of ['queued', 'running', 'cancelling']) {
    await sql`UPDATE jobs SET status = ${status} WHERE id = ${activeDesignJobId}`;
    const refused = await apiRequest(activeRoundPath, {
      expectedStatus: 409,
      method: 'DELETE',
      session: user1,
    });
    assert(
      refused.envelope.code === 'DESIGN_ROUND_ACTIVE',
      '活动轮次删除没有被拒绝',
    );
  }
  await settleJobsForIntegration(
    [activeDesignJobId, parallelDesignJob.envelope.data.id],
    '设计会话并发验收完成',
  );

  // Simulate an already completed legacy job; retirement must preserve its
  // immutable workflow, private output references and unsent draft verbatim.
  const [legacyLoraVersion] = await sql<{ id: string }[]>`
    SELECT wv.id FROM capability_workflows cw JOIN workflow_versions wv ON wv.id=cw.workflow_version_id
    WHERE cw.capability_code='text-to-image-lora' AND cw.active=true LIMIT 1`;
  assert(legacyLoraVersion, '缺少历史 LoRA 工作流版本');
  const legacyLoraJobId = randomUUID();
  await sql`INSERT INTO jobs(id,project_id,app_key,name,parameters,created_by,status,progress,stage,design_conversation_id,workflow_version_id)
    VALUES (${legacyLoraJobId},${projectId},'text-to-image-lora','保留历史 LoRA 结果',${sql.json({ prompt: '历史 LoRA 提示词', loraStrength: 1 })},${user1.id},'succeeded',100,'历史夹具',${designConversation.envelope.data.id},${legacyLoraVersion.id})`;
  await sql`INSERT INTO job_outputs(job_id,asset_id,position) VALUES (${legacyLoraJobId},${prepared.envelope.data.asset.id},0)`;
  await sql`INSERT INTO design_conversation_drafts(conversation_id,app_key,design_mode,parameter_values,input_asset_ids)
    VALUES (${designConversation.envelope.data.id},'text-to-image-lora','cabin',${sql.json({ prompt: '尚未发送的旧草稿', loraStrength: 0.8 })},'{}')`;
  const retirementMigration = await readFile(
    new URL('../migrations/054_retire_lora_text_entry.sql', import.meta.url),
    'utf8',
  );
  await sql.begin(async (tx) => {
    await tx`SAVEPOINT retirement_check`;
    const snapshot = () => tx`SELECT jsonb_build_object(
      'job',(SELECT to_jsonb(j) FROM jobs j WHERE id=${legacyLoraJobId}),
      'outputs',(SELECT jsonb_agg(to_jsonb(o)) FROM job_outputs o WHERE job_id=${legacyLoraJobId}),
      'draft',(SELECT to_jsonb(d) FROM design_conversation_drafts d WHERE conversation_id=${designConversation.envelope.data.id} AND app_key='text-to-image-lora' AND design_mode='cabin'),
      'version',(SELECT to_jsonb(v) FROM workflow_versions v WHERE id=${legacyLoraVersion.id})
    ) AS data`;
    const [before] = await snapshot();
    await tx`UPDATE applications SET visible=true WHERE key='text-to-image-lora'`;
    await tx`UPDATE capabilities SET status='published' WHERE app_key='text-to-image-lora'`;
    await tx`UPDATE design_mode_applications SET application_keys='["text-to-image-lora","image-upscale","text-to-image"]',default_image_application_key='image-upscale' WHERE design_mode='cabin'`;
    await tx`UPDATE design_mode_applications SET application_keys='["text-to-image-lora","image-upscale"]',default_image_application_key='text-to-image-lora' WHERE design_mode='component'`;
    await tx`UPDATE design_mode_applications SET application_keys='["text-to-image","image-upscale"]',default_image_application_key='image-upscale' WHERE design_mode='cmf'`;
    const [cmfBefore] =
      await tx`SELECT revision FROM design_mode_applications WHERE design_mode='cmf'`;
    await tx.unsafe(retirementMigration);
    const once =
      await tx`SELECT design_mode,application_keys,default_image_application_key,revision,updated_at FROM design_mode_applications ORDER BY design_mode`;
    await tx.unsafe(retirementMigration);
    const twice =
      await tx`SELECT design_mode,application_keys,default_image_application_key,revision,updated_at FROM design_mode_applications ORDER BY design_mode`;
    const cabin = once.find((row) => row.design_mode === 'cabin');
    const component = once.find((row) => row.design_mode === 'component');
    assert(
      isDeepStrictEqual(cabin?.application_keys, [
        'image-upscale',
        'text-to-image',
      ]),
      '已有文生图位置/目录顺序被改变',
    );
    assert(
      isDeepStrictEqual(component?.application_keys, [
        'text-to-image',
        'image-upscale',
      ]) && component?.default_image_application_key === 'image-upscale',
      '旧独立入口未按原位置替换或默认项修复失败',
    );
    assert(
      once.find((row) => row.design_mode === 'cmf')?.revision ===
        cmfBefore?.revision,
      '无关目录版本被修改',
    );
    assert(isDeepStrictEqual(once, twice), '054迁移重复执行不幂等');
    const [after] = await snapshot();
    assert(
      isDeepStrictEqual(before?.data, after?.data),
      '撤下入口改写了历史任务/结果/草稿/工作流',
    );
    await tx`ROLLBACK TO SAVEPOINT retirement_check`;
  });
  const legacyJobList = await apiRequest<
    Array<{
      appKey: string;
      id: string;
      outputs: { assetId: string }[];
    }>
  >(`/jobs?projectId=${projectId}`, { session: user1 });
  const legacyJobView = legacyJobList.envelope.data.find(
    (job) => job.id === legacyLoraJobId,
  );
  assert(
    legacyJobView?.appKey === 'text-to-image-lora' &&
      legacyJobView.outputs[0]?.assetId === prepared.envelope.data.asset.id,
    '旧任务及结果不可读取',
  );
  const legacyEntry = WORKFLOW_CATALOG.find(
    (entry) => entry.application.key === 'text-to-image-lora',
  );
  assert(legacyEntry, '缺少兼容目录');
  await seedWorkflowCatalogEntry(
    legacyEntry,
    JSON.parse(
      await readFile(
        new URL(
          `../workflows/comfyui/${legacyEntry.fileName}`,
          import.meta.url,
        ),
        'utf8',
      ),
    ),
    admin.id,
  );
  const [afterSeed] =
    await sql`SELECT a.visible,c.status FROM applications a JOIN capabilities c ON c.app_key=a.key WHERE a.key='text-to-image-lora'`;
  assert(
    afterSeed && !afterSeed.visible && afterSeed.status === 'disabled',
    '初始化复活了旧 LoRA 入口',
  );
  console.warn(
    '文生图入口合并通过：旧入口拒绝新建/重新启用、目录有序迁移与幂等、历史任务/结果/草稿/版本保留、重复种子不复活。',
  );

  const designDraftPath = `/design-conversations/${designConversation.envelope.data.id}/drafts/${flowTarget.key}`;
  await apiRequest(designDraftPath, {
    body: {
      inputAssetIds: { 0: prepared.envelope.data.asset.id },
      parameterValues: { prompt: '在同一设计会话中继续编辑' },
      projectId,
    },
    method: 'PUT',
    session: user1,
  });
  const restoredDesignDraft = await apiRequest<{
    inputAssetIds: Record<string, string>;
    parameterValues: Record<string, unknown>;
  }>(`${designDraftPath}?projectId=${projectId}`, { session: user1 });
  assert(
    restoredDesignDraft.envelope.data.inputAssetIds['0'] ===
      prepared.envelope.data.asset.id &&
      restoredDesignDraft.envelope.data.parameterValues.prompt ===
        '在同一设计会话中继续编辑',
    '设计会话没有按应用恢复输入资产与参数草稿',
  );
  const draftState = async () => {
    const result = await apiRequest<{
      parameterValues: Record<string, unknown>;
      revision: number;
    }>(`${designDraftPath}?projectId=${projectId}`, { session: user1 });
    return result.envelope.data;
  };
  const writerA = randomUUID();
  const writerB = randomUUID();
  const writeOrderedDraft = (
    prompt: string,
    writerId: string,
    sequence: number,
    baseRevision: number,
    expectedStatus = 200,
  ) =>
    apiRequest<{ applied: boolean; revision: number }>(designDraftPath, {
      method: 'PUT',
      session: user1,
      expectedStatus,
      body: {
        projectId,
        inputAssetIds: { 0: prepared.envelope.data.asset.id },
        parameterValues: { prompt },
        writeToken: { writerId, sequence, baseRevision },
      },
    });
  const initialState = await draftState();
  const initialRevision = initialState.revision;
  const latestDraft = await writeOrderedDraft(
    '关闭前的最后输入',
    writerA,
    2,
    initialRevision,
  );
  assert(latestDraft.envelope.data.applied, '最新草稿未保存');
  const staleDraft = await writeOrderedDraft(
    '迟到旧输入',
    writerA,
    1,
    initialRevision,
  );
  const repeatedDraft = await writeOrderedDraft(
    '关闭前的最后输入',
    writerA,
    2,
    initialRevision,
  );
  assert(
    !staleDraft.envelope.data.applied && !repeatedDraft.envelope.data.applied,
    '旧请求或重试重复改写草稿',
  );
  const afterRepeat = await draftState();
  assert(
    afterRepeat.revision === latestDraft.envelope.data.revision,
    '幂等重试错误递增版本',
  );
  await Promise.all([
    writeOrderedDraft('同页面新内容', writerA, 4, initialRevision),
    writeOrderedDraft('同页面旧内容', writerA, 3, initialRevision),
  ]);
  const afterConcurrent = await draftState();
  assert(
    afterConcurrent.parameterValues.prompt === '同页面新内容',
    '并发迟到请求覆盖最新草稿',
  );
  const newPage = await writeOrderedDraft(
    '刷新后新页面',
    writerB,
    1,
    afterConcurrent.revision,
  );
  await writeOrderedDraft('刷新前旧页面迟到', writerA, 5, initialRevision, 409);
  const afterNewPage = await draftState();
  assert(
    afterNewPage.parameterValues.prompt === '刷新后新页面',
    '旧页面覆盖新页面草稿',
  );
  for (const writeToken of [
    { writerId: writerB, sequence: 0, baseRevision: 0 },
    { writerId: 'invalid', sequence: 2, baseRevision: 0 },
    { writerId: writerB, sequence: 2, baseRevision: -1 },
  ])
    await apiRequest(designDraftPath, {
      method: 'PUT',
      session: user1,
      expectedStatus: 400,
      body: { projectId, inputAssetIds: {}, parameterValues: {}, writeToken },
    });
  await apiRequest(designDraftPath, {
    method: 'PUT',
    session: user2,
    expectedStatus: 404,
    body: {
      projectId,
      inputAssetIds: {},
      parameterValues: { prompt: '越权' },
      writeToken: {
        writerId: writerB,
        sequence: 9,
        baseRevision: newPage.envelope.data.revision,
      },
    },
  });
  await apiRequest(designDraftPath, {
    method: 'PUT',
    session: user1,
    body: {
      projectId,
      inputAssetIds: { 0: prepared.envelope.data.asset.id },
      parameterValues: { prompt: '在同一设计会话中继续编辑' },
    },
  });
  console.warn(
    '草稿写入顺序通过：关闭前最新快照、同页乱序、幂等重试、跨页冲突、权限和旧客户端兼容。',
  );
  await apiRequest(designDraftPath, {
    body: {
      designMode: 'cmf',
      inputAssetIds: {},
      parameterValues: { prompt: '独立CMF模式草稿' },
      projectId,
    },
    method: 'PUT',
    session: user1,
  });
  const cmfDraft = await apiRequest<{
    parameterValues: Record<string, unknown>;
  }>(`${designDraftPath}?projectId=${projectId}&designMode=cmf`, {
    session: user1,
  });
  const cabinDraft = await apiRequest<{
    parameterValues: Record<string, unknown>;
  }>(`${designDraftPath}?projectId=${projectId}`, { session: user1 });
  assert(
    cmfDraft.envelope.data.parameterValues.prompt === '独立CMF模式草稿' &&
      cabinDraft.envelope.data.parameterValues.prompt ===
        '在同一设计会话中继续编辑',
    '不同业务模式的草稿相互覆盖',
  );
  const conversationContextPath = `/design-conversations/${designConversation.envelope.data.id}`;
  const resumedDraft = await apiRequest<{
    lastContext: { appKey: string; designMode: string };
  }>(conversationContextPath, { session: user1 });
  assert(
    resumedDraft.envelope.data.lastContext?.appKey === flowTarget.key &&
      resumedDraft.envelope.data.lastContext.designMode === 'cmf',
    '会话未返回最近的CMF草稿上下文',
  );
  const contextJobId = randomUUID();
  await sql`INSERT INTO jobs (id, project_id, app_key, name, parameters, created_by, status, progress, stage, design_conversation_id, design_mode)
    VALUES (${contextJobId}, ${projectId}, 'text-to-image', '会话上下文验收', '{}'::jsonb, ${user1.id}, 'succeeded', 100, '测试夹具', ${designConversation.envelope.data.id}, 'component')`;
  try {
    const resumedRound = await apiRequest<{
      lastContext: { appKey: string; designMode: string };
    }>(conversationContextPath, { session: user1 });
    assert(
      resumedRound.envelope.data.lastContext?.appKey === 'text-to-image' &&
        resumedRound.envelope.data.lastContext.designMode === 'component',
      '会话未优先返回晚于草稿的新一轮上下文',
    );
    await apiRequest(conversationContextPath, {
      session: user2,
      expectedStatus: 404,
    });
    await apiRequest(conversationContextPath, {
      session: admin,
      expectedStatus: 404,
    });
  } finally {
    await sql`DELETE FROM jobs WHERE id = ${contextJobId}`;
  }
  console.warn(
    '会话恢复上下文通过：最近草稿/最新轮次、模块分类、本人隔离及管理员拒绝。',
  );
  await apiRequest(`${designDraftPath}?projectId=${projectId}&designMode=cmf`, {
    session: user2,
    expectedStatus: 404,
  });
  await apiRequest(
    `${designDraftPath}?projectId=${projectId}&designMode=invalid`,
    { session: user1, expectedStatus: 400 },
  );

  const annotatedJob = await apiRequest<{
    id: string;
    inputs: Array<{ annotationAssetId?: string; assetId: string }>;
  }>('/jobs', {
    body: {
      appKey: flowTarget.key,
      designConversationId: designConversation.envelope.data.id,
      inputAnnotations: [
        { assetId: derivedPrepared.envelope.data.asset.id, position: 0 },
      ],
      inputAssetIds: [prepared.envelope.data.asset.id],
      name: '分区标记输入快照验收',
      parameters: { prompt: '保留原图输入并登记分区标记快照' },
      projectId,
    },
    session: user1,
  });
  assert(
    annotatedJob.envelope.data.inputs[0]?.assetId ===
      prepared.envelope.data.asset.id &&
      annotatedJob.envelope.data.inputs[0]?.annotationAssetId ===
        derivedPrepared.envelope.data.asset.id,
    '任务创建响应没有区分原始输入与分区标记快照',
  );
  const jobsWithAnnotation = await apiRequest<
    Array<{
      id: string;
      inputs: Array<{ annotationAssetId?: string; assetId: string }>;
    }>
  >(`/jobs?projectId=${projectId}`, { session: user1 });
  const restoredAnnotationJob = jobsWithAnnotation.envelope.data.find(
    (job) => job.id === annotatedJob.envelope.data.id,
  );
  assert(
    restoredAnnotationJob?.inputs[0]?.assetId ===
      prepared.envelope.data.asset.id &&
      restoredAnnotationJob.inputs[0].annotationAssetId ===
        derivedPrepared.envelope.data.asset.id,
    '任务历史没有恢复分区标记图与原图的关联',
  );
  await settleJobsForIntegration(
    [annotatedJob.envelope.data.id],
    '分区标记快照验收完成',
  );
  const rejectedAnnotation = await apiRequest<unknown>('/jobs', {
    body: {
      appKey: flowTarget.key,
      designConversationId: designConversation.envelope.data.id,
      inputAnnotations: [
        { assetId: derivedPrepared.envelope.data.asset.id, position: 1 },
      ],
      inputAssetIds: [prepared.envelope.data.asset.id],
      name: '错位分区标记输入验收',
      parameters: { prompt: '不能把标记图关联到不存在的输入位' },
      projectId,
    },
    expectedStatus: 400,
    session: user1,
  });
  assert(
    rejectedAnnotation.envelope.code === 'INVALID_JOB_ANNOTATIONS',
    '任务接口接受了与原始输入位置不匹配的分区标记图',
  );
  const jobsBeforeArchive = await sql<{ count: number }[]>`
    SELECT count(*)::integer AS count
    FROM jobs
    WHERE design_conversation_id = ${parallelDesignConversation.envelope.data.id}
  `;
  await apiRequest(
    `/design-conversations/${parallelDesignConversation.envelope.data.id}?projectId=${projectId}`,
    { method: 'DELETE', session: user1 },
  );
  const jobsAfterArchive = await sql<{ count: number }[]>`
    SELECT count(*)::integer AS count
    FROM jobs
    WHERE design_conversation_id = ${parallelDesignConversation.envelope.data.id}
  `;
  assert(
    jobsBeforeArchive[0]?.count === jobsAfterArchive[0]?.count,
    '软删除设计会话时任务台账被删除',
  );
  const conversationsAfterArchive = await apiRequest<Array<{ id: string }>>(
    `/design-conversations?projectId=${projectId}`,
    { session: user1 },
  );
  assert(
    !conversationsAfterArchive.envelope.data.some(
      (item) => item.id === parallelDesignConversation.envelope.data.id,
    ),
    '软删除后的设计会话仍显示在历史列表',
  );

  const savedWorkspaceDraft = await apiRequest<{
    inputAssetIds: Record<string, string>;
    parameterValues: Record<string, unknown>;
  }>('/workflow-drafts', {
    body: {
      appKey: flowTarget.key,
      inputAssetIds: { 0: prepared.envelope.data.asset.id },
      parameterValues: { prompt: '保持当前工作区输入并继续编辑' },
      projectId,
      workspaceInstanceId: flowWorkspace.envelope.data.id,
    },
    method: 'PUT',
    session: user1,
  });
  assert(
    savedWorkspaceDraft.envelope.data.inputAssetIds['0'] ===
      prepared.envelope.data.asset.id,
    '工作区草稿没有保存图片输入位',
  );
  const restoredWorkspaceDraft = await apiRequest<{
    inputAssetIds: Record<string, string>;
    parameterValues: Record<string, unknown>;
  }>(
    `/workflow-drafts?projectId=${projectId}&appKey=${flowTarget.key}&workspaceInstanceId=${flowWorkspace.envelope.data.id}`,
    { session: user1 },
  );
  assert(
    restoredWorkspaceDraft.envelope.data.inputAssetIds['0'] ===
      prepared.envelope.data.asset.id &&
      restoredWorkspaceDraft.envelope.data.parameterValues.prompt ===
        '保持当前工作区输入并继续编辑',
    '重新进入应用后没有恢复工作区图片和参数',
  );
  await apiRequest(
    `/workflow-drafts?projectId=${projectId}&appKey=${flowTarget.key}&workspaceInstanceId=${flowWorkspace.envelope.data.id}`,
    { expectedStatus: 404, session: user2 },
  );

  const stagedJobId = randomUUID();
  const stagedAssetId = randomUUID();
  const stagedVersionId = randomUUID();
  await sql.begin(async (transaction) => {
    await transaction`
      INSERT INTO jobs (
        id, project_id, app_key, name, parameters, created_by,
        status, progress, stage, started_at, completed_at,
        workspace_instance_id
      ) VALUES (
        ${stagedJobId}, ${projectId}, ${visibilityTarget.key},
        ${`工作流暂存验收 ${runId}`}, '{}'::jsonb, ${user1.id},
        'succeeded', 100, '执行完成', now(), now(),
        ${stagingWorkspace.envelope.data.id}
      )
    `;
    await transaction`
      INSERT INTO assets (
        id, project_id, name, description, kind, source, source_app_key,
        source_job_id, owner_id, status, saved_at
      ) VALUES (
        ${stagedAssetId}, ${projectId}, '待确认工作流结果', ${runId},
        'image', 'workflow', ${visibilityTarget.key}, ${stagedJobId},
        ${user1.id}, 'available', NULL
      )
    `;
    await transaction`
      INSERT INTO asset_versions (
        id, asset_id, version, storage_kind, text_content,
        original_filename, mime_type, size_bytes, status, created_by,
        completed_at
      ) VALUES (
        ${stagedVersionId}, ${stagedAssetId}, 1, 'inline',
        '暂存工作流输出', 'workflow-output.png', 'image/png', 24,
        'available', ${user1.id}, now()
      )
    `;
    await transaction`
      INSERT INTO job_outputs (job_id, asset_id, position)
      VALUES (${stagedJobId}, ${stagedAssetId}, 0)
    `;
  });
  const assetsBeforeSave = await apiRequest<Array<{ id: string }>>(
    `/assets?projectId=${projectId}`,
    { session: user1 },
  );
  assert(
    !assetsBeforeSave.envelope.data.some((asset) => asset.id === stagedAssetId),
    '未确认的工作流结果提前出现在资产中心',
  );
  const jobsWithStagedOutput = await apiRequest<
    Array<{
      id: string;
      outputs: Array<{ assetId: string; saved: boolean }>;
    }>
  >(`/jobs?projectId=${projectId}`, { session: user1 });
  assert(
    jobsWithStagedOutput.envelope.data
      .find((job) => job.id === stagedJobId)
      ?.outputs.some(
        (output) => output.assetId === stagedAssetId && !output.saved,
      ),
    '任务接口没有返回可流转的暂存结果',
  );
  const privateTransfer = await apiRequest<{ id: string }>(
    '/workflow-transfers',
    {
      body: {
        assetId: stagedAssetId,
        targetAppKey: flowTarget.key,
        targetAssetIndex: 0,
        targetInstanceId: flowWorkspace.envelope.data.id,
      },
      session: user1,
    },
  );
  const privateWorkspaceJob = await apiRequest<{ id: string }>('/jobs', {
    body: {
      appKey: flowTarget.key,
      inputAssetIds: [stagedAssetId],
      name: '暂存图片直接流转验收',
      parameters: {},
      projectId,
      workspaceInstanceId: flowWorkspace.envelope.data.id,
    },
    session: user1,
  });
  await settleJobsForIntegration(
    [privateWorkspaceJob.envelope.data.id],
    '暂存工作区图片流转完成',
  );
  await apiRequest(`/workflow-transfers/${privateTransfer.envelope.data.id}`, {
    method: 'DELETE',
    session: user1,
  });
  const [transferredAsset] =
    await sql`SELECT saved_at FROM assets WHERE id = ${stagedAssetId}`;
  assert(transferredAsset?.saved_at === null, '流转图片暗中加入了资产中心');
  // An unsaved output from the caller's own conversation is an input, not an
  // asset-center registration. Explicit private references also support workspaces.
  const conversationOutputId = randomUUID();
  const conversationOutputJobId = randomUUID();
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO jobs (id, project_id, app_key, name, parameters, created_by,
        status, progress, stage, design_conversation_id)
      VALUES (${conversationOutputJobId}, ${projectId}, ${visibilityTarget.key},
        ${`同会话结果复用 ${runId}`}, '{}', ${user1.id}, 'succeeded', 100,
        '执行完成', ${designConversation.envelope.data.id})
    `;
    await tx`
      INSERT INTO assets (id, project_id, name, kind, source, source_app_key,
        source_job_id, owner_id, status, saved_at)
      VALUES (${conversationOutputId}, ${projectId}, '不自动入库的会话生成图',
        'image', 'workflow', ${visibilityTarget.key}, ${conversationOutputJobId},
        ${user1.id}, 'available', NULL)
    `;
    await tx`
      INSERT INTO asset_versions (id, asset_id, version, storage_kind, text_content,
        original_filename, mime_type, size_bytes, status, created_by, completed_at)
      VALUES (${randomUUID()}, ${conversationOutputId}, 1, 'inline', '会话输出验收',
        'conversation.png', 'image/png', 24, 'available', ${user1.id}, now())
    `;
    await tx`INSERT INTO job_outputs (job_id, asset_id, position)
      VALUES (${conversationOutputJobId}, ${conversationOutputId}, 0)`;
  });
  const reuseConversation = await apiRequest<{ id: string }>(
    '/design-conversations',
    {
      body: { projectId, title: '跨会话边界验收' },
      session: user1,
    },
  );
  const inputPath = (id: string) =>
    `/design-conversations/${id}/input-assets/${conversationOutputId}?projectId=${projectId}`;
  const roundPath = (
    conversationId = designConversation.envelope.data.id,
    ownerProjectId = projectId,
  ) =>
    `/design-conversations/${conversationId}/rounds/${conversationOutputJobId}?projectId=${ownerProjectId}`;
  const resolvedInput = await apiRequest<{ id: string }>(
    inputPath(designConversation.envelope.data.id),
    { session: user1 },
  );
  // Project membership (including admin) must not expose a private, unsaved
  // generation through ordinary preview/download/version/publication routes.
  await sql`INSERT INTO project_members (project_id, user_id, project_role)
    VALUES (${projectId}, ${user4.id}, 'editor')`;
  for (const session of [user4, admin]) {
    await apiRequest(roundPath(), {
      expectedStatus: 404,
      method: 'DELETE',
      session,
    });
    for (const suffix of ['preview', 'download', 'versions'])
      await apiRequest(`/assets/${conversationOutputId}/${suffix}`, {
        expectedStatus: 404,
        session,
      });
    await apiRequest(`/assets/${conversationOutputId}/save`, {
      body: {},
      expectedStatus: 404,
      session,
    });
    for (const change of [
      { suffix: '', method: 'PATCH', body: { name: '禁止更改私人结果' } },
      { suffix: '/favorite', method: 'PATCH', body: { favorite: true } },
      { suffix: '/complete', method: 'POST', body: {} },
      { suffix: '/versions/1/complete', method: 'POST', body: {} },
      {
        suffix: '/versions/uploads',
        method: 'POST',
        body: { filename: 'private.png', mimeType: 'image/png', sizeBytes: 24 },
      },
    ]) {
      await apiRequest(`/assets/${conversationOutputId}${change.suffix}`, {
        body: change.body,
        expectedStatus: 404,
        method: change.method,
        session,
      });
    }
  }
  await sql`DELETE FROM project_members WHERE project_id = ${projectId}
    AND user_id = ${user4.id}`;
  for (const suffix of ['preview', 'download', 'versions'])
    await apiRequest(`/assets/${conversationOutputId}/${suffix}`, {
      session: user1,
    });
  await apiRequest(
    `/design-conversations/invalid/input-assets/${conversationOutputId}?projectId=${projectId}`,
    { expectedStatus: 400, session: user1 },
  );
  assert(
    resolvedInput.envelope.data.id === conversationOutputId,
    '本会话未入库图片不能直接读取为输入',
  );
  await apiRequest(`/assets/${conversationOutputId}`, {
    expectedStatus: 404,
    session: user1,
  });
  await apiRequest(`/assets/${conversationOutputId}`, {
    expectedStatus: 404,
    method: 'DELETE',
    session: user1,
  });
  await apiRequest(inputPath(reuseConversation.envelope.data.id), {
    expectedStatus: 404,
    session: user1,
  });
  await apiRequest(inputPath(designConversation.envelope.data.id), {
    expectedStatus: 404,
    session: admin,
  });
  await apiRequest(inputPath(designConversation.envelope.data.id), {
    expectedStatus: 404,
    session: user2,
  });
  const reuseBody = {
    appKey: flowTarget.key,
    designConversationId: designConversation.envelope.data.id,
    inputAssetIds: [conversationOutputId],
    name: '同会话直接编辑验收',
    parameters: { prompt: '直接编辑，不加入资产中心' },
    projectId,
  };
  const reusedJob = await apiRequest<{
    id: string;
    inputs: Array<{ assetId: string }>;
  }>('/jobs', {
    body: reuseBody,
    session: user1,
  });
  assert(
    reusedJob.envelope.data.inputs[0]?.assetId === conversationOutputId,
    '继续编辑没有保留原始图片 ID',
  );
  await settleJobsForIntegration(
    [reusedJob.envelope.data.id],
    '同会话复用验收完成',
  );
  await apiRequest('/jobs', {
    body: {
      ...reuseBody,
      designConversationId: reuseConversation.envelope.data.id,
    },
    expectedStatus: 400,
    session: user1,
  });
  await apiRequest('/jobs', {
    body: {
      ...reuseBody,
      inputAssetIds: [conversationOutputId, conversationOutputId],
    },
    expectedStatus: 400,
    session: user1,
  });
  await apiRequest(designDraftPath, {
    body: {
      inputAssetIds: { 0: conversationOutputId },
      parameterValues: reuseBody.parameters,
      projectId,
    },
    method: 'PUT',
    session: user1,
  });
  const restoredReuseDraft = await apiRequest<{
    inputAssetIds: Record<string, string>;
  }>(`${designDraftPath}?projectId=${projectId}`, { session: user1 });
  assert(
    restoredReuseDraft.envelope.data.inputAssetIds['0'] ===
      conversationOutputId,
    '刷新草稿丢失未入库输入',
  );
  await apiRequest(roundPath(reuseConversation.envelope.data.id), {
    expectedStatus: 404,
    method: 'DELETE',
    session: user1,
  });
  await apiRequest(roundPath(undefined, referenceProjectId), {
    expectedStatus: 404,
    method: 'DELETE',
    session: user1,
  });
  await sql`INSERT INTO job_outputs (job_id, asset_id, position)
    VALUES (${conversationOutputJobId}, ${prepared.envelope.data.asset.id}, 1)`;
  const getRoundSummary = async () => {
    const result = await apiRequest<
      Array<{ id: string; previewAssetId: null | string; roundCount: number }>
    >(`/design-conversations?projectId=${projectId}`, { session: user1 });
    return result.envelope.data.find(
      ({ id }) => id === designConversation.envelope.data.id,
    );
  };
  const summaryBefore = await getRoundSummary();
  assert(
    summaryBefore?.previewAssetId === conversationOutputId,
    '最新出图轮次应显示封面',
  );
  await Promise.all(
    Array.from({ length: 2 }, () =>
      apiRequest(roundPath(), {
        method: 'DELETE',
        session: user1,
      }),
    ),
  );
  const summaryAfter = await getRoundSummary();
  assert(
    summaryAfter?.roundCount === summaryBefore.roundCount - 1 &&
      summaryAfter.previewAssetId !== conversationOutputId,
    '删除轮次后未更新会话数量或封面',
  );
  const roundJobsPath = `/jobs?projectId=${projectId}`;
  const timeline = await apiRequest<
    Array<{ id: string; inputs: Array<{ assetId: string }> }>
  >(
    `${roundJobsPath}&designConversationId=${designConversation.envelope.data.id}`,
    { session: user1 },
  );
  assert(
    !timeline.envelope.data.some(({ id }) => id === conversationOutputJobId),
    '已删除轮次仍出现在时间线',
  );
  assert(
    timeline.envelope.data.find(({ id }) => id === reusedJob.envelope.data.id)
      ?.inputs[0]?.assetId === conversationOutputId,
    '已有轮次丢失了对被删除轮次结果的引用',
  );
  const ledger = await apiRequest<
    Array<{
      designRoundArchived: boolean;
      id: string;
      outputs: Array<{ assetId: string; saved: boolean }>;
    }>
  >(roundJobsPath, { session: user1 });
  const archivedRound = ledger.envelope.data.find(
    ({ id }) => id === conversationOutputJobId,
  );
  assert(
    archivedRound?.designRoundArchived &&
      archivedRound.outputs.some(
        ({ assetId, saved }) =>
          assetId === prepared.envelope.data.asset.id && saved,
      ),
    '历史任务或已保存资产因删除轮次而丢失',
  );
  await apiRequest(inputPath(designConversation.envelope.data.id), {
    session: user1,
  });
  const afterRoundDelete = await apiRequest<{
    inputAssetIds: Record<string, string>;
  }>(`${designDraftPath}?projectId=${projectId}`, { session: user1 });
  assert(
    afterRoundDelete.envelope.data.inputAssetIds['0'] === conversationOutputId,
    '删除轮次时误清除草稿中引用的图片',
  );
  const [roundAudit] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM audit_events
    WHERE action = 'design.round.archive' AND target_id = ${conversationOutputJobId}
      AND actor_id = ${user1.id}
  `;
  assert(roundAudit?.count === 1, '并发重试应只留下一个轮次删除审计事件');
  await apiRequest(
    `/design-conversations/${reuseConversation.envelope.data.id}/drafts/${flowTarget.key}`,
    {
      body: {
        inputAssetIds: { 0: conversationOutputId },
        parameterValues: reuseBody.parameters,
        projectId,
      },
      expectedStatus: 400,
      method: 'PUT',
      session: user1,
    },
  );
  // Availability and true source-output linkage cannot be forged by supplying
  // a valid conversation ID. Restoring the fixture never changes saved_at.
  await sql`UPDATE asset_versions SET status = 'pending' WHERE asset_id = ${conversationOutputId}`;
  await apiRequest(inputPath(designConversation.envelope.data.id), {
    expectedStatus: 404,
    session: user1,
  });
  await apiRequest('/jobs', {
    body: reuseBody,
    expectedStatus: 400,
    session: user1,
  });
  const missingVersionDraft = await apiRequest<{
    inputAssetIds: Record<string, string>;
  }>(`${designDraftPath}?projectId=${projectId}`, { session: user1 });
  assert(
    !missingVersionDraft.envelope.data.inputAssetIds['0'],
    '草稿没有滤除不可用版本',
  );
  await sql`UPDATE asset_versions SET status = 'available' WHERE asset_id = ${conversationOutputId}`;
  await sql`UPDATE assets SET source_job_id = ${stagedJobId} WHERE id = ${conversationOutputId}`;
  await apiRequest(inputPath(designConversation.envelope.data.id), {
    expectedStatus: 404,
    session: user1,
  });
  await sql`UPDATE assets SET source_job_id = ${conversationOutputJobId} WHERE id = ${conversationOutputId}`;
  await sql`UPDATE assets SET kind = 'video' WHERE id = ${conversationOutputId}`;
  await apiRequest(inputPath(designConversation.envelope.data.id), {
    expectedStatus: 404,
    session: user1,
  });
  await sql`UPDATE assets SET kind = 'image', deleted_at = now() WHERE id = ${conversationOutputId}`;
  await apiRequest('/jobs', {
    body: reuseBody,
    expectedStatus: 400,
    session: user1,
  });
  await sql`UPDATE assets SET deleted_at = NULL WHERE id = ${conversationOutputId}`;
  await sql`UPDATE jobs SET created_by = ${admin.id} WHERE id = ${conversationOutputJobId}`;
  await apiRequest(inputPath(designConversation.envelope.data.id), {
    expectedStatus: 404,
    session: user1,
  });
  await sql`UPDATE jobs SET created_by = ${user1.id} WHERE id = ${conversationOutputJobId}`;
  await sql`UPDATE design_conversations SET archived_at = now() WHERE id = ${designConversation.envelope.data.id}`;
  await apiRequest(inputPath(designConversation.envelope.data.id), {
    expectedStatus: 404,
    session: user1,
  });
  await sql`UPDATE design_conversations SET archived_at = NULL WHERE id = ${designConversation.envelope.data.id}`;
  const derivedBody = {
    derivedFromAssetId: conversationOutputId,
    designConversationId: designConversation.envelope.data.id,
    filename: 'mask.png',
    kind: 'image',
    mimeType: 'image/png',
    name: '用户保存的遮罩',
    projectId,
    sizeBytes: avatarPng.length,
  };
  await apiRequest('/assets/uploads', {
    body: {
      ...derivedBody,
      designConversationId: reuseConversation.envelope.data.id,
    },
    expectedStatus: 400,
    session: user1,
  });
  const derivedFromStaged = await apiRequest<{
    asset: { id: string };
    upload: { headers: Record<string, string>; url: string };
  }>('/assets/uploads', {
    body: derivedBody,
    session: user1,
  });
  const uploadedStagedMask = await fetch(
    derivedFromStaged.envelope.data.upload.url,
    {
      method: 'PUT',
      headers: derivedFromStaged.envelope.data.upload.headers,
      body: avatarPng,
    },
  );
  assert(uploadedStagedMask.ok, '暂存图片的遮罩上传失败');
  await apiRequest(
    `/assets/${derivedFromStaged.envelope.data.asset.id}/complete`,
    { method: 'POST', session: user1 },
  );
  const reusedWithAnnotation = await apiRequest<{ id: string }>('/jobs', {
    body: {
      ...reuseBody,
      inputAnnotations: [
        { assetId: derivedFromStaged.envelope.data.asset.id, position: 0 },
      ],
    },
    session: user1,
  });
  await settleJobsForIntegration(
    [reusedWithAnnotation.envelope.data.id],
    '暂存底图标记验收完成',
  );
  const [stillUnsaved] = await sql<
    { savedAt: Date | null }[]
  >`SELECT saved_at AS "savedAt" FROM assets WHERE id = ${conversationOutputId}`;
  assert(
    stillUnsaved?.savedAt === null,
    '继续编辑或保存遮罩暗中把原图加入资产中心',
  );
  const reuseAssets = await apiRequest<Array<{ id: string }>>(
    `/assets?projectId=${projectId}`,
    { session: user1 },
  );
  assert(
    !reuseAssets.envelope.data.some(
      (asset) => asset.id === conversationOutputId,
    ),
    '继续编辑污染资产中心',
  );
  // Uploads, masks and annotated snapshots are durable working files, not library entries.
  const stagedMaskId = derivedFromStaged.envelope.data.asset.id;
  const [stagedMask] =
    await sql`SELECT saved_at FROM assets WHERE id = ${stagedMaskId}`;
  assert(stagedMask?.saved_at === null, '遮罩图被自动加入资产中心');
  const inputUploadBody = {
    designConversationId: designConversation.envelope.data.id,
    filename: 'working-input.png',
    kind: 'image',
    mimeType: 'image/png',
    name: '仅在设计中使用的原图',
    projectId,
    sizeBytes: avatarPng.length,
  };
  const workingUpload = await apiRequest<{
    asset: { id: string; saved: boolean };
    upload: { headers: Record<string, string>; url: string };
  }>('/assets/uploads', { body: inputUploadBody, session: user1 });
  const workingId = workingUpload.envelope.data.asset.id;
  assert(
    !workingUpload.envelope.data.asset.saved,
    '设计上传一开始就被登记为正式资产',
  );
  const workingPut = await fetch(workingUpload.envelope.data.upload.url, {
    method: 'PUT',
    headers: workingUpload.envelope.data.upload.headers,
    body: avatarPng,
  });
  assert(workingPut.ok, '设计输入对象上传失败');
  await apiRequest(`/assets/${workingId}/complete`, {
    method: 'POST',
    session: user1,
  });
  await apiRequest(
    `/design-conversations/${designConversation.envelope.data.id}/input-assets/${workingId}?projectId=${projectId}`,
    { session: user1 },
  );
  await apiRequest(`/assets/${workingId}`, {
    expectedStatus: 404,
    session: user1,
  });
  await apiRequest('/assets/uploads', {
    body: { ...inputUploadBody, designConversationId: randomUUID() },
    expectedStatus: 404,
    session: user1,
  });
  await sql`INSERT INTO project_members (project_id, user_id, project_role)
    VALUES (${projectId}, ${user4.id}, 'editor')`;
  for (const session of [user4, admin]) {
    await apiRequest(`/assets/${workingId}/preview`, {
      expectedStatus: 404,
      session,
    });
    await apiRequest(`/assets/${workingId}/save`, {
      body: {},
      expectedStatus: 404,
      session,
    });
    await apiRequest('/assets/uploads', {
      body: inputUploadBody,
      expectedStatus: 404,
      session,
    });
    const ownTarget = await apiRequest<{ id: string }>(
      '/design-conversations',
      { body: { projectId }, session },
    );
    await apiRequest(
      `/design-conversations/${ownTarget.envelope.data.id}/input-assets/${workingId}`,
      {
        body: { projectId },
        expectedStatus: 404,
        session,
      },
    );
  }
  await sql`DELETE FROM project_members WHERE project_id = ${projectId} AND user_id = ${user4.id}`;
  const referencePath = `/design-conversations/${reuseConversation.envelope.data.id}/input-assets/${conversationOutputId}`;
  await apiRequest(referencePath, { body: { projectId }, session: user1 });
  await apiRequest(referencePath, { body: { projectId }, session: user1 });
  const [refCount] =
    await sql`SELECT count(*)::int AS count FROM design_input_assets
    WHERE design_conversation_id = ${reuseConversation.envelope.data.id} AND asset_id = ${conversationOutputId}`;
  assert(refCount?.count === 1, '重复继续编辑产生了重复输入引用');
  await apiRequest(`${referencePath}?projectId=${projectId}`, {
    session: user1,
  });
  await apiRequest(`/assets/${stagedMaskId}/save`, {
    body: {},
    session: user1,
  });
  const publishedMask = await apiRequest<{ id: string; saved: boolean }>(
    `/assets/${stagedMaskId}`,
    { session: user1 },
  );
  assert(
    publishedMask.envelope.data.saved,
    '用户主动保存过程图没有进入资产中心',
  );
  const privateAssets = await apiRequest<Array<{ id: string }>>(
    `/assets?projectId=${projectId}`,
    { session: user1 },
  );
  assert(
    !privateAssets.envelope.data.some(
      (asset) => asset.id === workingId || asset.id === conversationOutputId,
    ),
    '输入引用或保存另一张遮罩导致其他过程图入库',
  );
  console.warn(
    '设计过程文件验收通过：原图/遮罩/编号快照持久且不入库，其他成员及管理员拒绝，显式继续编辑不发布，主动保存可用。',
  );
  await apiRequest(`/assets/${conversationOutputId}/save`, {
    body: {},
    method: 'POST',
    session: user1,
  });
  await sql`INSERT INTO project_members (project_id, user_id, project_role)
    VALUES (${projectId}, ${user4.id}, 'viewer')`;
  for (const suffix of ['preview', 'download', 'versions']) {
    await apiRequest(`/assets/${conversationOutputId}/${suffix}`, {
      session: user4,
    });
  }
  await sql`DELETE FROM project_members WHERE project_id = ${projectId}
    AND user_id = ${user4.id}`;
  await apiRequest(inputPath(reuseConversation.envelope.data.id), {
    session: user1,
  });
  const savedReuseJob = await apiRequest<{ id: string }>('/jobs', {
    body: {
      ...reuseBody,
      designConversationId: reuseConversation.envelope.data.id,
    },
    session: user1,
  });
  await settleJobsForIntegration(
    [savedReuseJob.envelope.data.id],
    '主动入库跨会话复用验收完成',
  );
  const imageImportProject = await apiRequest<{ id: string }>('/projects', {
    body: { name: `${runId}-image-import`, description: '跨项目选图测试' },
    session: user1,
  });
  const destination = imageImportProject.envelope.data.id;
  disposableProjectIds.push(destination);
  const importConversation = await apiRequest<{ id: string }>(
    '/design-conversations',
    { body: { projectId: destination }, session: user1 },
  );
  const importPath = `/design-conversations/${importConversation.envelope.data.id}/input-assets/${prepared.envelope.data.asset.id}`;
  const importedImage = await apiRequest<{
    id: string;
    projectId: string;
    saved: boolean;
  }>(importPath, {
    body: { projectId: destination },
    method: 'POST',
    session: user1,
  });
  assert(
    importedImage.envelope.data.projectId === destination &&
      !importedImage.envelope.data.saved &&
      importedImage.envelope.data.id !== prepared.envelope.data.asset.id,
    '跨项目图片未建立私有目标副本',
  );
  const repeatedImport = await apiRequest<{ id: string }>(importPath, {
    body: { projectId: destination },
    method: 'POST',
    session: user1,
  });
  assert(
    repeatedImport.envelope.data.id === importedImage.envelope.data.id,
    '重复选图未复用当前来源版本',
  );
  await apiRequest(
    `/design-conversations/${importConversation.envelope.data.id}/input-assets/${importedImage.envelope.data.id}?projectId=${destination}`,
    { session: user1 },
  );
  await apiRequest(`/assets/${importedImage.envelope.data.id}/preview`, {
    session: user1,
  });
  const sourcePreview = await apiRequest<{ url: string }>(
    `/assets/${prepared.envelope.data.asset.id}/preview`,
    { session: user1 },
  );
  const copyPreview = await apiRequest<{ url: string }>(
    `/assets/${importedImage.envelope.data.id}/preview`,
    { session: user1 },
  );
  const originalFile = await fetch(sourcePreview.envelope.data.url);
  const importedFile = await fetch(copyPreview.envelope.data.url);
  assert(originalFile.ok && importedFile.ok, '跨项目图片对象不可读取');
  assert(
    Buffer.from(await originalFile.arrayBuffer()).equals(
      Buffer.from(await importedFile.arrayBuffer()),
    ),
    '跨项目图片副本内容不一致',
  );
  const importedList = await apiRequest<Array<{ id: string }>>(
    `/assets?projectId=${destination}`,
    { session: user1 },
  );
  assert(
    !importedList.envelope.data.some(
      (a) => a.id === importedImage.envelope.data.id,
    ),
    '跨项目过程图意外入库',
  );
  await apiRequest(importPath, {
    body: { projectId: destination },
    method: 'POST',
    session: user4,
    expectedStatus: 404,
  });
  await sql`INSERT INTO project_members (project_id, user_id, project_role) VALUES (${destination}, ${user4.id}, 'editor')`;
  const otherConversation = await apiRequest<{ id: string }>(
    '/design-conversations',
    { body: { projectId: destination }, session: user4 },
  );
  await apiRequest(
    `/design-conversations/${otherConversation.envelope.data.id}/input-assets/${prepared.envelope.data.asset.id}`,
    {
      body: { projectId: destination },
      method: 'POST',
      session: user4,
      expectedStatus: 404,
    },
  );
  await apiRequest(`/assets/${importedImage.envelope.data.id}/preview`, {
    session: user4,
    expectedStatus: 404,
  });
  await apiRequest(
    `/design-conversations/${importConversation.envelope.data.id}/input-assets/${workingId}`,
    {
      body: { projectId: destination },
      method: 'POST',
      session: user1,
      expectedStatus: 404,
    },
  );
  const importedJob = await apiRequest<{ id: string }>('/jobs', {
    body: {
      ...reuseBody,
      projectId: destination,
      designConversationId: importConversation.envelope.data.id,
      inputAssetIds: [importedImage.envelope.data.id],
      inputAnnotations: [],
    },
    session: user1,
  });
  await settleJobsForIntegration(
    [importedJob.envelope.data.id],
    '跨项目图片输入任务校验完成',
  );
  await apiRequest(`/projects/${destination}`, {
    method: 'DELETE',
    session: user1,
  });
  console.warn(
    '跨项目选图通过：目标私有副本、版本复用、刷新读取、实际任务、来源/目标权限与不自动入库。',
  );
  console.warn(
    '图片复用验收通过：输入/草稿/标记不入库，跨会话须显式引用，跨用户/无效版本/伪造来源拒绝，主动保存后进入资产中心。',
  );

  const stagedOutputFolder = await apiRequest<{ id: string }>(
    '/asset-folders',
    {
      body: { name: `工作流成果-${runId.slice(-6)}`, projectId },
      session: user1,
    },
  );
  await apiRequest(`/assets/${stagedAssetId}/save`, {
    body: { folderId: favoriteFolderId },
    expectedStatus: 400,
    method: 'POST',
    session: user1,
  });
  const savedStagedOutput = await apiRequest<{ folderId?: string }>(
    `/assets/${stagedAssetId}/save`,
    {
      body: { folderId: stagedOutputFolder.envelope.data.id },
      method: 'POST',
      session: user1,
    },
  );
  assert(
    savedStagedOutput.envelope.data.folderId ===
      stagedOutputFolder.envelope.data.id,
    '工作流结果没有保存到用户选择的资产文件夹',
  );
  const assetsAfterSave = await apiRequest<Array<{ id: string }>>(
    `/assets?projectId=${projectId}`,
    { session: user1 },
  );
  assert(
    assetsAfterSave.envelope.data.some((asset) => asset.id === stagedAssetId),
    '用户确认后工作流结果没有进入资产中心',
  );
  const exactSlotTransfer = await apiRequest<{
    id: string;
    targetAssetIndex: number;
  }>('/workflow-transfers', {
    body: {
      assetId: stagedAssetId,
      targetAppKey: multiFlowTarget.key,
      targetAssetIndex: 2,
      targetInstanceId: multiFlowWorkspace.envelope.data.id,
    },
    session: user1,
  });
  assert(
    exactSlotTransfer.envelope.data.targetAssetIndex === 2,
    '多图工作流没有保留用户指定的第三个输入位',
  );
  const multiPendingTransfers = await apiRequest<
    Array<{ id: string; targetAssetIndex: number }>
  >(
    `/workflow-transfers?projectId=${projectId}&targetAppKey=${multiFlowTarget.key}&targetInstanceId=${multiFlowWorkspace.envelope.data.id}`,
    { session: user1 },
  );
  assert(
    multiPendingTransfers.envelope.data.some(
      (item) =>
        item.id === exactSlotTransfer.envelope.data.id &&
        item.targetAssetIndex === 2,
    ),
    '刷新多图工作流后没有恢复第三个输入位的流转资产',
  );
  await apiRequest(
    `/workflow-transfers/${exactSlotTransfer.envelope.data.id}`,
    { method: 'DELETE', session: user1 },
  );
  const transfer = await apiRequest<{
    id: string;
    targetAppKey: string;
    targetAssetIndex: number;
  }>('/workflow-transfers', {
    body: {
      assetId: stagedAssetId,
      targetAppKey: flowTarget.key,
      targetAssetIndex: 0,
      targetInstanceId: flowWorkspace.envelope.data.id,
    },
    session: user1,
  });
  assert(
    transfer.envelope.data.targetAssetIndex === 0,
    '资产没有流转到目标工作流的第一个兼容空输入位',
  );
  const pendingTransfers = await apiRequest<Array<{ id: string }>>(
    `/workflow-transfers?projectId=${projectId}&targetAppKey=${flowTarget.key}&targetInstanceId=${flowWorkspace.envelope.data.id}`,
    { session: user1 },
  );
  assert(
    pendingTransfers.envelope.data.some(
      (item) => item.id === transfer.envelope.data.id,
    ),
    '刷新目标工作区时无法读取持久化流转记录',
  );
  await apiRequest(
    `/workflow-transfers?projectId=${projectId}&targetAppKey=${flowTarget.key}&targetInstanceId=${flowWorkspace.envelope.data.id}`,
    { expectedStatus: 404, session: user2 },
  );
  const consumedJob = await apiRequest<{ id: string }>('/jobs', {
    body: {
      appKey: flowTarget.key,
      inputAssetIds: [stagedAssetId],
      inputTransferIds: [transfer.envelope.data.id],
      name: '持久化流转消费验收',
      parameters: { prompt: '保留本轮输入快照并生成新方案' },
      projectId,
      workspaceInstanceId: flowWorkspace.envelope.data.id,
    },
    session: user1,
  });
  const jobsWithConversationSnapshot = await apiRequest<
    Array<{
      createdBy: string;
      id: string;
      inputs: Array<{ assetId: string; position: number }>;
      ownedByCurrentUser: boolean;
      parameters: Record<string, unknown>;
    }>
  >(`/jobs?projectId=${projectId}`, { session: user1 });
  const conversationRound = jobsWithConversationSnapshot.envelope.data.find(
    (job) => job.id === consumedJob.envelope.data.id,
  );
  assert(
    conversationRound?.ownedByCurrentUser &&
      conversationRound.createdBy === user1.id &&
      conversationRound.parameters.prompt === '保留本轮输入快照并生成新方案' &&
      conversationRound.inputs[0]?.assetId === stagedAssetId &&
      conversationRound.inputs[0]?.position === 0,
    '任务接口没有完整恢复当前用户的参数和有序输入快照',
  );
  const transfersAfterJob = await apiRequest<Array<{ id: string }>>(
    `/workflow-transfers?projectId=${projectId}&targetAppKey=${flowTarget.key}&targetInstanceId=${flowWorkspace.envelope.data.id}`,
    { session: user1 },
  );
  assert(
    !transfersAfterJob.envelope.data.some(
      (item) => item.id === transfer.envelope.data.id,
    ),
    '任务提交后流转记录仍重复占用目标输入位',
  );
  await apiRequest(`/assets/${stagedAssetId}`, {
    method: 'DELETE',
    session: user1,
  });
  await apiRequest(`/assets/${stagedAssetId}/preview`, {
    expectedStatus: 404,
    session: user1,
  });

  const [createdNotification] = await sql<{ id: string }[]>`
    SELECT id FROM notifications
    WHERE user_id = ${user1.id}
      AND type = 'asset'
      AND message = '资产的新版本 V1 已完成上传并可在项目内使用。'
      AND created_at >= ${runStartedAt}
    ORDER BY created_at DESC
    LIMIT 1
  `;
  if (createdNotification) notificationIds.push(createdNotification.id);

  const conversation = await apiRequest<{ id: string; publicId: string }>(
    '/assistant/conversations',
    { body: { projectId }, session: user1 },
  );
  assert(
    /^AIC-\d{8,}$/.test(conversation.envelope.data.publicId),
    'AI 会话必须返回统一业务编号',
  );
  conversationId = conversation.envelope.data.id;
  await apiRequest(`/assistant/conversations/${conversationId}/messages`, {
    expectedStatus: 404,
    session: user2,
  });
  await apiRequest(`/assistant/conversations/${conversationId}`, {
    body: { title: '越权重命名不应成功' },
    expectedStatus: 404,
    method: 'PATCH',
    session: user2,
  });
  const renamedAssistantConversation = await apiRequest<{
    id: string;
    title: string;
  }>(`/assistant/conversations/${conversationId}`, {
    body: { title: 'AI 助手集成验收会话' },
    method: 'PATCH',
    session: user1,
  });
  const listedAssistantConversations = await apiRequest<
    Array<{ id: string; title: string }>
  >('/assistant/conversations', { session: user1 });
  assert(
    renamedAssistantConversation.envelope.data.title ===
      'AI 助手集成验收会话' &&
      listedAssistantConversations.envelope.data.some(
        (item) =>
          item.id === conversationId && item.title === 'AI 助手集成验收会话',
      ),
    'AI 助手会话重命名没有持久化到历史列表',
  );

  const user2Info = await apiRequest<{ publicId: string }>('/user/info', {
    session: user2,
  });
  const user1Info = await apiRequest<{ publicId: string }>('/user/info', {
    session: user1,
  });
  const adminInfo = await apiRequest<{ publicId: string }>('/user/info', {
    session: admin,
  });
  const user4Info = await apiRequest<{ publicId: string }>('/user/info', {
    session: user4,
  });
  // Emulate recorded pre-038 numbers for this run's disposable users only.
  const user4LegacyPublicId = `USR-${String(BigInt(user4Info.envelope.data.publicId.slice(4))).padStart(6, '0')}`;
  const user2LegacyPublicId = `USR-${String(BigInt(user2Info.envelope.data.publicId.slice(4))).padStart(6, '0')}`;
  await sql`
    INSERT INTO business_id_aliases(entity_type, legacy_id, entity_id) VALUES
      ('USR', ${user4LegacyPublicId}, ${user4.id}),
      ('USR', ${user2LegacyPublicId}, ${user2.id})
  `;
  assert(
    /^USR-\d{8,}$/.test(user2Info.envelope.data.publicId),
    '用户业务 ID 格式不正确',
  );

  const ownershipProject = await apiRequest<{ id: string }>('/projects', {
    body: {
      description: '项目负责人转移与权限边界验收',
      name: `负责人转移验收 ${runId.slice(-8)}`,
      stage: 'concept',
    },
    session: user1,
  });
  disposableProjectIds.push(ownershipProject.envelope.data.id);
  await apiRequest(`/projects/${ownershipProject.envelope.data.id}/members`, {
    body: {
      projectRole: 'editor',
      userPublicId: user4LegacyPublicId,
    },
    session: user1,
  });
  await apiRequest(`/projects/${ownershipProject.envelope.data.id}/owner`, {
    body: { userPublicId: user4LegacyPublicId },
    method: 'PUT',
    session: user1,
  });
  const ownershipMembers = await apiRequest<{
    items: Array<{ projectRole: string; publicId: string }>;
  }>(`/projects/${ownershipProject.envelope.data.id}/members`, {
    session: user1,
  });
  assert(
    ownershipMembers.envelope.data.items.some(
      (item) =>
        item.publicId === user1Info.envelope.data.publicId &&
        item.projectRole === 'editor',
    ) &&
      ownershipMembers.envelope.data.items.some(
        (item) =>
          item.publicId === user4Info.envelope.data.publicId &&
          item.projectRole === 'owner',
      ),
    '负责人转移后，原负责人和新负责人的项目角色不正确',
  );
  await apiRequest(`/projects/${ownershipProject.envelope.data.id}/members`, {
    body: {
      projectRole: 'viewer',
      userPublicId: user2Info.envelope.data.publicId,
    },
    expectedStatus: 403,
    session: user1,
  });
  await apiRequest(`/projects/${ownershipProject.envelope.data.id}/members`, {
    body: {
      projectRole: 'viewer',
      userPublicId: user2Info.envelope.data.publicId,
    },
    session: user4,
  });
  await apiRequest('/users/me/current-project', {
    body: { projectId },
    method: 'PUT',
    session: user1,
  });

  await apiRequest(`/projects/${projectId}/members`, {
    body: {
      projectRole: 'editor',
      userPublicId: user2Info.envelope.data.publicId,
    },
    session: user1,
  });
  await apiRequest(`/projects/${projectId}/members/${user2LegacyPublicId}`, {
    body: { projectRole: 'viewer' },
    method: 'PATCH',
    session: user1,
  });
  await apiRequest('/assets/text', {
    body: {
      content: '只读成员不能写入项目资产。',
      description: '项目成员角色权限验收',
      mimeType: 'text/markdown',
      name: '只读成员越权写入.md',
      projectId,
      tags: ['member-role-boundary'],
    },
    expectedStatus: 403,
    session: user2,
  });
  await apiRequest(
    `/projects/${projectId}/members/${user2Info.envelope.data.publicId}`,
    {
      body: { projectRole: 'editor' },
      method: 'PATCH',
      session: user1,
    },
  );
  await apiRequest(`/projects/${projectId}/members`, {
    body: {
      projectRole: 'viewer',
      userPublicId: adminInfo.envelope.data.publicId,
    },
    expectedStatus: 403,
    session: user2,
  });
  const adminMemberList = await apiRequest<{ canInvite: boolean }>(
    `/projects/${projectId}/members`,
    { session: admin },
  );
  assert(
    adminMemberList.envelope.data.canInvite,
    '管理员在非本人创建的项目中没有获得邀请权限',
  );
  await apiRequest(`/projects/${projectId}/members`, {
    body: {
      projectRole: 'editor',
      userPublicId: user4Info.envelope.data.publicId,
    },
    session: admin,
  });
  const memberList = await apiRequest<{
    canInvite: boolean;
    items: Array<{ avatar: null | string; publicId: string; userId: string }>;
  }>(`/projects/${projectId}/members`, { session: user2 });
  assert(
    !memberList.envelope.data.canInvite &&
      memberList.envelope.data.items.some(
        (member) => member.publicId === user2Info.envelope.data.publicId,
      ) &&
      memberList.envelope.data.items.some(
        (member) => member.publicId === user4Info.envelope.data.publicId,
      ) &&
      memberList.envelope.data.items.some(
        (member) =>
          member.publicId === user1Info.envelope.data.publicId &&
          Boolean(member.avatar),
      ),
    '受邀成员列表或创建者/管理员邀请边界不正确',
  );
  const user2CollaborationNotifications = await apiRequest<
    Array<{ title: string; type: string }>
  >('/notifications', { session: user2 });
  assert(
    user2CollaborationNotifications.envelope.data.some(
      (item) => item.title === '你已加入项目' && item.type === 'project',
    ) &&
      user2CollaborationNotifications.envelope.data.some(
        (item) =>
          item.title === '项目成员角色已更新' && item.type === 'project',
      ),
    '成员邀请或角色调整后没有生成项目协作通知',
  );
  const user2ProjectsAfterInvite = await apiRequest<{
    items: Array<{
      id: string;
      memberPreviews: Array<{
        avatar: null | string;
        publicId: string;
      }>;
    }>;
  }>('/projects', { session: user2 });
  assert(
    user2ProjectsAfterInvite.envelope.data.items.some(
      (item) =>
        item.id === projectId &&
        item.memberPreviews.some(
          (member) =>
            member.publicId === user1Info.envelope.data.publicId &&
            Boolean(member.avatar),
        ),
    ),
    '通过用户 ID 邀请后，成员仍无法访问项目或读取真实成员头像',
  );
  const user4ProjectsAfterInvite = await apiRequest<{
    items: Array<{ id: string }>;
  }>('/projects', { session: user4 });
  assert(
    user4ProjectsAfterInvite.envelope.data.items.some(
      (item) => item.id === projectId,
    ),
    '管理员通过用户 ID 邀请后，成员仍无法访问项目',
  );
  const user4Asset = await apiRequest<{ id: string }>('/assets/text', {
    body: {
      content: '成员移除后必须继续保留的项目资产。',
      description: '成员移除数据保留验收',
      mimeType: 'text/markdown',
      name: '成员贡献保留验收.md',
      projectId,
      tags: ['member-removal-retention'],
    },
    session: user4,
  });
  await apiRequest(
    `/projects/${projectId}/members/${user4Info.envelope.data.publicId}`,
    { expectedStatus: 403, method: 'DELETE', session: user2 },
  );
  await apiRequest(
    `/projects/${projectId}/members/${user1Info.envelope.data.publicId}`,
    { expectedStatus: 409, method: 'DELETE', session: user1 },
  );
  await apiRequest(`/projects/${projectId}/members/${user4LegacyPublicId}`, {
    method: 'DELETE',
    session: admin,
  });
  const user4ProjectsAfterRemoval = await apiRequest<{
    items: Array<{ id: string }>;
  }>('/projects', { session: user4 });
  assert(
    !user4ProjectsAfterRemoval.envelope.data.items.some(
      (item) => item.id === projectId,
    ),
    '成员被移除后仍可访问原项目',
  );
  await apiRequest(`/projects/${projectId}/members`, {
    expectedStatus: 404,
    session: user4,
  });
  const [retainedUser4Asset] = await sql<
    { ownerId: string; projectId: string }[]
  >`
    SELECT project_id AS "projectId", owner_id AS "ownerId"
    FROM assets WHERE id = ${user4Asset.envelope.data.id}
  `;
  assert(
    retainedUser4Asset?.projectId === projectId &&
      retainedUser4Asset.ownerId === user4.id,
    '移除成员错误删除或改写了该成员已有资产',
  );
  const memberListAfterRemoval = await apiRequest<{
    items: Array<{ publicId: string }>;
  }>(`/projects/${projectId}/members`, { session: user1 });
  assert(
    !memberListAfterRemoval.envelope.data.items.some(
      (member) => member.publicId === user4Info.envelope.data.publicId,
    ),
    '成员移除后仍出现在项目成员列表',
  );
  const user4CollaborationNotifications = await apiRequest<
    Array<{ title: string; type: string }>
  >('/notifications', { session: user4 });
  assert(
    user4CollaborationNotifications.envelope.data.some(
      (item) => item.title === '项目负责人已转移' && item.type === 'project',
    ) &&
      user4CollaborationNotifications.envelope.data.some(
        (item) =>
          item.title === '项目成员关系已变更' && item.type === 'project',
      ),
    '负责人转移或成员移除后没有生成项目协作通知',
  );

  const secondaryDashboardAsset = await apiRequest<{ id: string }>(
    '/assets/text',
    {
      body: {
        content: '用于验证首页跨项目汇总的数据。',
        description: runId,
        mimeType: 'text/markdown',
        name: `跨项目首页统计-${runId}`,
        projectId: sortProjectA.envelope.data.id,
        tags: ['integration-test', 'dashboard'],
      },
      session: user1,
    },
  );
  assert(secondaryDashboardAsset.envelope.data.id, '跨项目统计资产创建失败');
  const [visibleDashboardAssetTotal] = await sql<{ count: number }[]>`
    SELECT count(*)::integer AS count
    FROM assets asset
    JOIN projects project ON project.id = asset.project_id
    WHERE asset.deleted_at IS NULL
      AND asset.saved_at IS NOT NULL
      AND project.archived_at IS NULL
      AND EXISTS (
        SELECT 1 FROM project_members member
        WHERE member.project_id = project.id AND member.user_id = ${user1.id}
      )
  `;

  const dashboard = await apiRequest<{
    assetTypes: Array<{ count: number; type: string }>;
    currentProject: null | { id: string; name: string };
    flow: {
      applicationCount: number;
      assetCount: number;
      conversationCount: number;
      resultCount: number;
    };
    jobTrend: Array<{ day: string }>;
    recentConversations: Array<{ id: string; projectId: string }>;
    recentProjects: Array<{
      assetTypes: Array<{ count: number; type: string }>;
      id: string;
    }>;
    summary: { projectCount: number };
  }>('/dashboard', { session: user1 });
  assert(
    dashboard.envelope.data.currentProject?.id === projectId,
    '设计工作台没有继承当前项目上下文',
  );
  assert(
    dashboard.envelope.data.summary.projectCount >= 1 &&
      dashboard.envelope.data.recentProjects.some(
        (item) => item.id === projectId,
      ),
    '设计工作台没有返回用户可访问项目',
  );
  assert(
    dashboard.envelope.data.flow.applicationCount > 0 &&
      dashboard.envelope.data.flow.assetCount > 0 &&
      dashboard.envelope.data.flow.conversationCount > 0,
    '设计工作台核心闭环统计不是来自真实项目数据',
  );
  assert(
    dashboard.envelope.data.flow.assetCount ===
      visibleDashboardAssetTotal?.count &&
      dashboard.envelope.data.recentProjects
        .find((item) => item.id === sortProjectA.envelope.data.id)
        ?.assetTypes.some((item) => item.type === 'text' && item.count > 0),
    '设计工作台没有汇总全部可访问项目，或缺少项目级资产类型拆分',
  );
  assert(
    dashboard.envelope.data.jobTrend.length === 7 &&
      dashboard.envelope.data.assetTypes.some(
        (item) => item.type === 'image',
      ) &&
      dashboard.envelope.data.recentConversations.some(
        (item) => item.projectId === projectId,
      ),
    '设计工作台图表或最近设计数据不完整',
  );
  const emptyDashboard = await apiRequest<{
    currentProject: null | { id: string };
    summary: { projectCount: number };
  }>('/dashboard', { session: managedResetSession });
  assert(
    emptyDashboard.envelope.data.currentProject === null &&
      emptyDashboard.envelope.data.summary.projectCount === 0,
    '无项目用户的工作台空状态数据不正确',
  );

  await apiRequest('/jobs/batch', {
    body: {
      jobIds: [parallelDesignJob.envelope.data.id],
      operation: 'archive',
      projectId,
    },
    session: user1,
  });
  const visibleJobsAfterArchive = await apiRequest<Array<{ id: string }>>(
    `/jobs?projectId=${projectId}`,
    { session: user1 },
  );
  assert(
    !visibleJobsAfterArchive.envelope.data.some(
      (job) => job.id === parallelDesignJob.envelope.data.id,
    ),
    '软删除任务后仍出现在任务中心列表',
  );
  const [archivedJob] = await sql<{ id: string }[]>`
    SELECT id FROM jobs
    WHERE id = ${parallelDesignJob.envelope.data.id} AND archived_at IS NOT NULL
  `;
  assert(
    archivedJob?.id === parallelDesignJob.envelope.data.id,
    '任务没有保留为软删除台账',
  );

  const userAudit = await apiRequest<{
    items: Array<{ actorId: null | string }>;
    scope: string;
  }>(`/audit-events?actorId=${user2.id}`, { session: user1 });
  assert(userAudit.envelope.data.scope === 'self', '普通用户日志范围不是 self');
  assert(
    userAudit.envelope.data.items.every((item) => item.actorId === user1.id),
    '普通用户读取到了其他用户日志',
  );

  const adminAudit = await apiRequest<{
    items: Array<{ actorId: null | string }>;
    scope: string;
  }>(`/audit-events?actorId=${user1.id}`, { session: admin });
  assert(adminAudit.envelope.data.scope === 'all', '管理员日志范围不是 all');
  assert(
    adminAudit.envelope.data.items.some((item) => item.actorId === user1.id),
    '管理员未读取到普通用户日志',
  );

  console.warn(
    '集成验收通过：认证、权限隔离、项目、设计会话、工作流并发、文本/图片资产、对象存储、AI 会话和审计。',
  );
}

let failed = false;
try {
  await run();
} catch (error) {
  failed = true;
  console.error('集成验收失败', error);
} finally {
  try {
    await cleanup();
  } catch (error) {
    failed = true;
    console.error('集成测试清理失败', error);
  }
  await closeDatabase();
}

if (failed) process.exitCode = 1;
