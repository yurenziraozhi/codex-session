/**
 * Codex Sessions Navigator Sidecar Backend for Google Antigravity.
 *
 * Implements a 3-level hierarchy matching OpenAI Codex Desktop App:
 *   Level 1: Section (分区, e.g., "论文", "项目与工程")
 *   Level 2: Project / Topic Folder (项目工作区或自定义专题文件夹, e.g., "小论文", "XXZK-pi")
 *   Level 3: Session / Conversation (具体对话线程, 支持折叠超出项为「展开显示」)
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTSIDE_PROJECT_ID = 'outside-of-project';

// ---------------------------------------------------------------------------
// Path Resolution
// ---------------------------------------------------------------------------

function resolveAppDataDir() {
  const override = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (override && existsSync(override)) return resolvePath(override);

  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    for (let d = execDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') return dirname(d);
    }
  }

  const fallback = join(homedir(), '.gemini', 'antigravity');
  return fallback;
}

function getProjectsDir() {
  return join(homedir(), '.gemini', 'config', 'projects');
}

function getConfigPath() {
  const appData = resolveAppDataDir();
  const dir = join(appData, 'plugin_data', 'codex-sessions');
  try {
    mkdirSync(dir, { recursive: true });
    return join(dir, 'sections.json');
  } catch {
    const localDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(__dirname, 'data');
    mkdirSync(localDir, { recursive: true });
    return join(localDir, 'sections.json');
  }
}

// ---------------------------------------------------------------------------
// Projects Reader (~/.gemini/config/projects/*.json)
// ---------------------------------------------------------------------------

function decodeFolderUri(uri) {
  if (typeof uri !== 'string' || !uri) return '';
  try {
    let cleaned = decodeURIComponent(uri);
    cleaned = cleaned.replace(/^file:\/\/\/?/i, '');
    if (/^[a-zA-Z]:/.test(cleaned)) {
      cleaned = cleaned[0].toUpperCase() + cleaned.slice(1);
    }
    return cleaned;
  } catch {
    return uri;
  }
}

function readRealProjects() {
  const dir = getProjectsDir();
  if (!existsSync(dir)) return [];
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }

  const projects = [];
  for (const file of files) {
    try {
      const raw = readFileSync(join(dir, file), 'utf-8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.id) continue;
      // Skip internal sidecar pseudo-projects
      if (parsed.sidecar) continue;

      const folders = [];
      const resources = parsed.projectResources?.resources;
      if (Array.isArray(resources)) {
        for (const r of resources) {
          const uri = r?.gitFolder?.folderUri || r?.folderUri || '';
          const decoded = decodeFolderUri(uri);
          if (decoded) folders.push(decoded);
        }
      }

      projects.push({
        id: String(parsed.id),
        name: String(parsed.name || parsed.id),
        type: 'project',
        folders,
      });
    } catch {
      // Ignore malformed project file
    }
  }

  projects.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return projects;
}

// ---------------------------------------------------------------------------
// Language Server Connect HTTP+JSON Client (Bypasses system HTTP proxies)
// ---------------------------------------------------------------------------

function parseHostPort(address) {
  if (!address || typeof address !== 'string') return null;
  const trimmed = address.trim().replace(/^https?:\/\//i, '');
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0) return null;
  const host = trimmed.slice(0, idx).replace(/^\[|\]$/g, '') || '127.0.0.1';
  const port = Number(trimmed.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function httpJsonPost({ host, port, path, headers, bodyObj, timeoutMs = 4500 }) {
  const payload = Buffer.from(JSON.stringify(bodyObj ?? {}), 'utf-8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path,
        method: 'POST',
        agent: false, // Never route through system proxy
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          'Connect-Protocol-Version': '1',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(text ? JSON.parse(text) : {});
            } catch (err) {
              reject(new Error(`Invalid JSON from ${path}: ${err.message}`));
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode} on ${path}: ${text.slice(0, 240)}`));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout calling ${path}`));
    });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

async function callConversationService(method, bodyObj) {
  const addrRaw = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const target = parseHostPort(addrRaw);
  if (!target) {
    throw new Error('ANTIGRAVITY_LS_ADDRESS is not available in sidecar environment');
  }

  const headers = {};
  if (csrf) {
    headers['x-antigravity-csrf-token'] = csrf;
    headers['x-codeium-csrf-token'] = csrf;
  }

  const path = `/product.v1.ConversationService/${method}`;
  try {
    return await httpJsonPost({ host: target.host, port: target.port, path, headers, bodyObj });
  } catch (err) {
    if (target.host === 'localhost') {
      return await httpJsonPost({ host: '127.0.0.1', port: target.port, path, headers, bodyObj });
    }
    throw err;
  }
}

// Fallback reader via brain directory + agentapi if Connect RPC is unreachable
function runAgentApi(args) {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const fullArgs = [...(exe ? ['agentapi'] : []), ...args];
  return new Promise((resolve, reject) => {
    execFile(file, fullArgs, { encoding: 'utf-8', timeout: 5000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout || '');
    });
  });
}

const fallbackMetaCache = new Map();
async function listConversationsFallback() {
  const brainDir = join(resolveAppDataDir(), 'brain');
  if (!existsSync(brainDir)) return [];
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let entries = [];
  try {
    entries = readdirSync(brainDir).filter((name) => uuidRe.test(name));
  } catch {
    return [];
  }

  const items = [];
  for (const id of entries) {
    let mtimeIso = new Date().toISOString();
    try {
      mtimeIso = statSync(join(brainDir, id)).mtime.toISOString();
    } catch {}
    let title = fallbackMetaCache.get(id) || '';
    if (!title) {
      try {
        const out = await runAgentApi(['get-conversation-metadata', id]);
        const md = JSON.parse(out || '{}');
        title = md.title || md.summary || md.conversation?.annotations?.title || md.conversation?.state?.summary || '';
        if (title) fallbackMetaCache.set(id, title);
      } catch {}
    }
    items.push({
      id,
      projectId: OUTSIDE_PROJECT_ID,
      title: title || `会话 ${id.slice(0, 8)}`,
      summary: title || '',
      archived: false,
      pinned: false,
      starred: false,
      tags: [],
      conversationGroupId: '',
      runState: 'RUN_STATE_IDLE',
      updateTime: mtimeIso,
      createTime: mtimeIso,
    });
  }
  items.sort((a, b) => String(b.updateTime).localeCompare(String(a.updateTime)));
  return items;
}

function normalizeConversation(c) {
  const meta = c?.metadata || {};
  const ann = c?.annotations || {};
  const st = c?.state || {};
  const rawTitle = (ann.title || '').trim();
  const rawSummary = (st.summary || '').trim();
  return {
    id: String(c.id || ''),
    projectId: String(meta.projectId || OUTSIDE_PROJECT_ID) || OUTSIDE_PROJECT_ID,
    parentConversationId: String(meta.parentConversationId || ''),
    title: rawTitle || rawSummary || '未命名会话',
    customTitle: rawTitle,
    summary: rawSummary,
    archived: Boolean(ann.archived),
    pinned: Boolean(ann.pinned),
    starred: Boolean(ann.starred),
    tags: Array.isArray(ann.tags) ? ann.tags : [],
    conversationGroupId: String(ann.conversationGroupId || ''),
    runState: String(st.runState || 'RUN_STATE_IDLE'),
    updateTime: String(st.updateTime || meta.createTime || ''),
    createTime: String(meta.createTime || ''),
  };
}

async function fetchAllConversations() {
  try {
    const all = [];
    let pageToken = '';
    for (let page = 0; page < 3; page++) {
      const req = { pageSize: 100, includeArchived: true };
      if (pageToken) req.pageToken = pageToken;
      const res = await callConversationService('ListConversations', req);
      const batch = Array.isArray(res?.conversations) ? res.conversations : [];
      for (const c of batch) {
        const norm = normalizeConversation(c);
        if (norm.id && !norm.parentConversationId) {
          all.push(norm);
        }
      }
      pageToken = res?.nextPageToken || '';
      if (!pageToken || batch.length === 0) break;
    }
    return { conversations: all, lsConnected: true, error: null };
  } catch (err) {
    const fallback = await listConversationsFallback();
    return { conversations: fallback, lsConnected: false, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Persistent Section & Folder Configuration (sections.json)
// ---------------------------------------------------------------------------

function buildInitialConfig(projects, conversations) {
  const secPaperId = 'sec-paper';
  const secProjectId = 'sec-projects';
  const secGeneralId = 'sec-general';
  const vfSmallPaperId = 'vf-small-paper';

  const projectSectionMap = {};
  for (const p of projects) {
    projectSectionMap[p.id] = secProjectId;
  }
  projectSectionMap[OUTSIDE_PROJECT_ID] = secGeneralId;

  // Intelligently place obvious paper/algorithm unassigned chats into "小论文" on first run
  const conversationFolderMap = {};
  const paperRe = /论文|算法|采样|架构|训练|归一化|BEV|OCC|特征|实验/i;
  for (const c of conversations) {
    if (c.projectId === OUTSIDE_PROJECT_ID && paperRe.test(`${c.title} ${c.summary}`)) {
      conversationFolderMap[c.id] = vfSmallPaperId;
    }
  }

  return {
    version: 1,
    defaultVisibleCount: 5,
    showArchived: false,
    sections: [
      { id: secPaperId, name: '论文', collapsed: false },
      { id: secProjectId, name: '项目与工程', collapsed: false },
      { id: secGeneralId, name: '临时与未归类', collapsed: false },
    ],
    virtualFolders: [
      { id: vfSmallPaperId, name: '小论文', sectionId: secPaperId, projectId: '' },
    ],
    projectSectionMap,
    conversationFolderMap,
    collapsedNodes: {},
    nodeOrder: {},
  };
}

function sanitizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  return {
    version: 1,
    defaultVisibleCount:
      Number.isInteger(cfg.defaultVisibleCount) && cfg.defaultVisibleCount >= 2 && cfg.defaultVisibleCount <= 50
        ? cfg.defaultVisibleCount
        : 5,
    showArchived: Boolean(cfg.showArchived),
    sections: Array.isArray(cfg.sections)
      ? cfg.sections
          .filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string')
          .map((s) => ({
            id: s.id,
            name: s.name.trim() || '未命名分区',
            collapsed: Boolean(s.collapsed),
          }))
      : [],
    virtualFolders: Array.isArray(cfg.virtualFolders)
      ? cfg.virtualFolders
          .filter((f) => f && typeof f.id === 'string' && typeof f.name === 'string')
          .map((f) => ({
            id: f.id,
            name: f.name.trim() || '未命名专题',
            sectionId: String(f.sectionId || ''),
            projectId: String(f.projectId || ''),
          }))
      : [],
    projectSectionMap:
      cfg.projectSectionMap && typeof cfg.projectSectionMap === 'object' ? { ...cfg.projectSectionMap } : {},
    conversationFolderMap:
      cfg.conversationFolderMap && typeof cfg.conversationFolderMap === 'object'
        ? { ...cfg.conversationFolderMap }
        : {},
    collapsedNodes:
      cfg.collapsedNodes && typeof cfg.collapsedNodes === 'object' ? { ...cfg.collapsedNodes } : {},
    nodeOrder: cfg.nodeOrder && typeof cfg.nodeOrder === 'object' ? { ...cfg.nodeOrder } : {},
  };
}

function saveConfig(cfg) {
  const target = getConfigPath();
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf-8');
  renameSync(tmp, target);
}

function loadOrInitConfig(projects, conversations) {
  const target = getConfigPath();
  if (existsSync(target)) {
    try {
      const parsed = JSON.parse(readFileSync(target, 'utf-8'));
      const cfg = sanitizeConfig(parsed);
      if (cfg.sections.length > 0) return cfg;
    } catch {
      // Fall through to re-seed if corrupted
    }
  }
  const initial = buildInitialConfig(projects, conversations);
  try {
    saveConfig(initial);
  } catch {}
  return initial;
}

function ensureDefaultSection(cfg) {
  if (cfg.sections.length === 0) {
    cfg.sections.push({ id: 'sec-default', name: '默认分区', collapsed: false });
  }
  return cfg.sections[0].id;
}

// ---------------------------------------------------------------------------
// Mutation Handlers
// ---------------------------------------------------------------------------

async function handleMutate(rawBody) {
  const body = typeof rawBody === 'string' ? JSON.parse(rawBody || '{}') : rawBody || {};
  const action = String(body.action || '');

  const projects = readRealProjects();
  const { conversations } = await fetchAllConversations();
  const cfg = loadOrInitConfig(projects, conversations);

  switch (action) {
    case 'addSection': {
      const name = String(body.name || '').trim();
      if (!name) throw new Error('分区名称不能为空');
      const id = `sec-${randomUUID().slice(0, 8)}`;
      cfg.sections.push({ id, name, collapsed: false });
      saveConfig(cfg);
      return { ok: true, sectionId: id, config: cfg };
    }

    case 'renameSection': {
      const sec = cfg.sections.find((s) => s.id === body.sectionId);
      const name = String(body.name || '').trim();
      if (!sec || !name) throw new Error('无效的分区或名称');
      sec.name = name;
      saveConfig(cfg);
      return { ok: true, config: cfg };
    }

    case 'deleteSection': {
      const idx = cfg.sections.findIndex((s) => s.id === body.sectionId);
      if (idx < 0) throw new Error('找不到该分区');
      const removed = cfg.sections.splice(idx, 1)[0];
      const fallbackSecId = ensureDefaultSection(cfg);
      for (const [projId, secId] of Object.entries(cfg.projectSectionMap)) {
        if (secId === removed.id) cfg.projectSectionMap[projId] = fallbackSecId;
      }
      for (const vf of cfg.virtualFolders) {
        if (vf.sectionId === removed.id) vf.sectionId = fallbackSecId;
      }
      saveConfig(cfg);
      return { ok: true, config: cfg };
    }

    case 'reorderSection': {
      const idx = cfg.sections.findIndex((s) => s.id === body.sectionId);
      if (idx < 0) throw new Error('找不到该分区');
      const targetIdx = body.direction === 'up' ? idx - 1 : idx + 1;
      if (targetIdx >= 0 && targetIdx < cfg.sections.length) {
        const [item] = cfg.sections.splice(idx, 1);
        cfg.sections.splice(targetIdx, 0, item);
        saveConfig(cfg);
      }
      return { ok: true, config: cfg };
    }

    case 'toggleSection': {
      const sec = cfg.sections.find((s) => s.id === body.sectionId);
      if (sec) {
        sec.collapsed = typeof body.collapsed === 'boolean' ? body.collapsed : !sec.collapsed;
        saveConfig(cfg);
      }
      return { ok: true, config: cfg };
    }

    case 'toggleNode': {
      const nodeKey = String(body.nodeKey || '');
      if (nodeKey) {
        const next = typeof body.collapsed === 'boolean' ? body.collapsed : !cfg.collapsedNodes[nodeKey];
        if (next) cfg.collapsedNodes[nodeKey] = true;
        else delete cfg.collapsedNodes[nodeKey];
        saveConfig(cfg);
      }
      return { ok: true, config: cfg };
    }

    case 'addVirtualFolder': {
      const name = String(body.name || '').trim();
      if (!name) throw new Error('专题文件夹名称不能为空');
      const sectionId =
        cfg.sections.find((s) => s.id === body.sectionId)?.id || ensureDefaultSection(cfg);
      const projectId = String(body.projectId || '');
      const id = `vf-${randomUUID().slice(0, 8)}`;
      cfg.virtualFolders.push({ id, name, sectionId, projectId });
      saveConfig(cfg);
      return { ok: true, folderId: id, config: cfg };
    }

    case 'renameVirtualFolder': {
      const vf = cfg.virtualFolders.find((f) => f.id === body.folderId);
      const name = String(body.name || '').trim();
      if (!vf || !name) throw new Error('无效的专题文件夹或名称');
      vf.name = name;
      saveConfig(cfg);
      return { ok: true, config: cfg };
    }

    case 'bindVirtualFolderProject': {
      const vf = cfg.virtualFolders.find((f) => f.id === body.folderId);
      if (!vf) throw new Error('找不到该专题文件夹');
      vf.projectId = String(body.projectId || '');
      saveConfig(cfg);
      return { ok: true, config: cfg };
    }

    case 'deleteVirtualFolder': {
      const idx = cfg.virtualFolders.findIndex((f) => f.id === body.folderId);
      if (idx < 0) throw new Error('找不到该专题文件夹');
      const removed = cfg.virtualFolders.splice(idx, 1)[0];
      for (const [convId, fId] of Object.entries(cfg.conversationFolderMap)) {
        if (fId === removed.id) delete cfg.conversationFolderMap[convId];
      }
      saveConfig(cfg);
      return { ok: true, config: cfg };
    }

    case 'moveNodeToSection': {
      const sectionId = cfg.sections.find((s) => s.id === body.sectionId)?.id;
      if (!sectionId) throw new Error('目标分区不存在');
      if (body.nodeType === 'virtual') {
        const vf = cfg.virtualFolders.find((f) => f.id === body.nodeId);
        if (vf) vf.sectionId = sectionId;
      } else {
        cfg.projectSectionMap[String(body.nodeId)] = sectionId;
      }
      // Expand target section so user sees moved item immediately
      const targetSec = cfg.sections.find((s) => s.id === sectionId);
      if (targetSec) targetSec.collapsed = false;
      saveConfig(cfg);
      return { ok: true, config: cfg };
    }

    case 'assignConversationFolder': {
      const convId = String(body.conversationId || '');
      const targetId = String(body.targetId || ''); // vf-* or projectId or ''
      if (!convId) throw new Error('缺少会话 ID');
      if (!targetId) {
        delete cfg.conversationFolderMap[convId];
      } else {
        cfg.conversationFolderMap[convId] = targetId;
      }
      saveConfig(cfg);
      try {
        await callConversationService('UpdateConversation', {
          conversationId: convId,
          annotations: { conversationGroupId: targetId },
        });
      } catch {}
      return { ok: true, config: cfg };
    }

    case 'setPrefs': {
      if (typeof body.showArchived === 'boolean') cfg.showArchived = body.showArchived;
      if (Number.isInteger(body.defaultVisibleCount) && body.defaultVisibleCount >= 2 && body.defaultVisibleCount <= 50) {
        cfg.defaultVisibleCount = body.defaultVisibleCount;
      }
      saveConfig(cfg);
      return { ok: true, config: cfg };
    }

    case 'createConversation': {
      const title = String(body.title || '').trim();
      const promptText = String(body.prompt || '').trim();
      const folderId = String(body.folderId || '');
      let projectId = String(body.projectId || '');

      if (folderId && !projectId) {
        const vf = cfg.virtualFolders.find((f) => f.id === folderId);
        if (vf?.projectId) projectId = vf.projectId;
      }

      const req = {};
      if (projectId && projectId !== OUTSIDE_PROJECT_ID) req.projectId = projectId;
      if (title) req.title = title;
      if (promptText) req.prompt = [{ text: promptText }];

      const res = await callConversationService('CreateConversation', req);
      const created = normalizeConversation(res?.conversation || {});
      if (created.id && folderId) {
        cfg.conversationFolderMap[created.id] = folderId;
        saveConfig(cfg);
      }
      return { ok: true, conversation: created, config: cfg };
    }

    case 'updateConversation': {
      const conversationId = String(body.conversationId || '');
      if (!conversationId) throw new Error('缺少会话 ID');
      const annotations = {};
      if (typeof body.title === 'string') annotations.title = body.title.trim();
      if (typeof body.pinned === 'boolean') annotations.pinned = body.pinned;
      if (typeof body.starred === 'boolean') annotations.starred = body.starred;
      if (typeof body.archived === 'boolean') annotations.archived = body.archived;
      if (Array.isArray(body.tags)) annotations.tags = body.tags;

      const res = await callConversationService('UpdateConversation', {
        conversationId,
        annotations,
      });
      return { ok: true, conversation: normalizeConversation(res || {}) };
    }

    default:
      throw new Error(`未知操作: ${action}`);
  }
}

// ---------------------------------------------------------------------------
// Sidecar HTTP Server Setup
// ---------------------------------------------------------------------------

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api(
  '/styles.css',
  () =>
    new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
      contentType: 'text/css; charset=utf-8',
    }),
  'GET',
);

app.api(
  '/app.js',
  () =>
    new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
      contentType: 'application/javascript; charset=utf-8',
    }),
  'GET',
);

app.api(
  '/api/state',
  async (query) => {
    const projects = readRealProjects();
    const { conversations, lsConnected, error } = await fetchAllConversations();
    const config = loadOrInitConfig(projects, conversations);
    return {
      ok: true,
      lsConnected,
      lsError: error,
      currentConversationId: query?.conversationId || app.config?.conversationId || '',
      configPath: getConfigPath(),
      config,
      projects,
      conversations,
      serverTime: Date.now(),
    };
  },
  'GET',
);

app.api(
  '/api/mutate',
  async (data) => {
    try {
      return await handleMutate(data);
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, error: err?.message || String(err) }),
        { status: 400, contentType: 'application/json; charset=utf-8' },
      );
    }
  },
  'POST',
);

app.run();
