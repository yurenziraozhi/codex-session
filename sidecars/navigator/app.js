/*
 * Codex Sessions Navigator Frontend for Google Antigravity.
 */
(() => {
  const OUTSIDE_PROJECT_ID = 'outside-of-project';
  const POLL_INTERVAL_MS = 3500;

  const $ = (id) => document.getElementById(id);

  const state = {
    data: null,
    search: '',
    expandedFolders: new Set(), // folders currently expanded past defaultVisibleCount
    dragItem: null, // { kind: 'conv' | 'node', id: string, nodeType?: 'project' | 'virtual' }
    pollTimer: null,
    modalResolve: null,
  };

  // ---------- Theme Synchronization with Antigravity Host ----------
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #ffffff)';
    document.documentElement.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    const nums = (color.match(/[\d.]+/g) || []).map(Number);
    if (nums.length >= 3) {
      const scale = color.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const theme = lum < 0.5 ? 'dark' : 'light';
      if (document.documentElement.dataset.theme !== theme) {
        document.documentElement.dataset.theme = theme;
      }
    }
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- Sidecar Bridge Helpers ----------
  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const urlParams = new URLSearchParams(rawSearch);

  function getActiveConvId() {
    return window.sidecar?.conversationId || urlParams.get('conversationId') || state.data?.currentConversationId || '';
  }

  function switchConversation(convId) {
    if (!convId) return;
    if (window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(convId);
      // Optimistically highlight immediately
      if (state.data) state.data.currentConversationId = convId;
      renderTree();
    } else {
      showToast(`会话 ID: ${convId}（请在 Antigravity 侧边栏面板中打开以一键跳转）`);
    }
  }

  async function apiGet(path, background = false) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const headers = background ? { 'X-Sidecar-Background-Poll': '1' } : {};
    const res = await f(path, { method: 'GET', headers });
    if (!res.ok) throw new Error(`请求失败 (${res.status})`);
    return res.json();
  }

  async function apiMutate(payload) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f('/api/mutate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) {
      throw new Error(json.error || `操作失败 (${res.status})`);
    }
    await refreshState(false);
    return json;
  }

  // ---------- Utilities ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function formatRelativeTime(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const diffMin = Math.floor((Date.now() - ms) / 60000);
    if (diffMin < 1) return '刚刚';
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} 小时前`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) return `${diffDay} 天前`;
    return new Date(ms).toLocaleDateString('zh-CN');
  }

  // ---------- Icons ----------
  const ICONS = {
    chevron: '<svg class="icon chevron" viewBox="0 0 16 16"><path d="M5 6.5l3 3 3-3"/></svg>',
    folder:
      '<svg class="icon folder-icon" viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7z"/></svg>',
    virtualFolder:
      '<svg class="icon folder-icon virtual" viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7z"/><path d="M6 8.8h4"/></svg>',
    plus: '<svg class="icon" viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9"/></svg>',
    dots: '<svg class="icon" viewBox="0 0 16 16"><circle cx="3.5" cy="8" r="1" fill="currentColor"/><circle cx="8" cy="8" r="1" fill="currentColor"/><circle cx="12.5" cy="8" r="1" fill="currentColor"/></svg>',
    pin: '<svg class="icon pin-mark" viewBox="0 0 16 16"><path d="M9.5 2.5l4 4-2 1.5-.5 3.5-2.5-2.5-4.5 4.5 4.5-4.5-2.5-2.5 3.5-.5 1.5-2z"/></svg>',
  };

  // ---------- In-DOM Modal Dialog ----------
  function openModal({ title, desc = '', fields = [], submitLabel = '确定', danger = false }) {
    closeContextMenu();
    return new Promise((resolve) => {
      state.modalResolve = resolve;
      $('modal-title').textContent = title;
      const descEl = $('modal-desc');
      if (desc) {
        descEl.textContent = desc;
        descEl.classList.remove('hidden');
      } else {
        descEl.classList.add('hidden');
      }

      const fieldsEl = $('modal-fields');
      fieldsEl.innerHTML = '';
      for (const f of fields) {
        const wrap = document.createElement('div');
        wrap.className = 'field-group';
        if (f.label) {
          const lbl = document.createElement('label');
          lbl.className = 'field-label';
          lbl.textContent = f.label;
          wrap.appendChild(lbl);
        }
        let input;
        if (f.type === 'select') {
          input = document.createElement('select');
          input.className = 'field-select';
          for (const opt of f.options || []) {
            const o = document.createElement('option');
            o.value = opt.value;
            o.textContent = opt.label;
            if (opt.value === f.value) o.selected = true;
            input.appendChild(o);
          }
        } else if (f.type === 'textarea') {
          input = document.createElement('textarea');
          input.className = 'field-textarea';
          input.placeholder = f.placeholder || '';
          input.value = f.value || '';
        } else {
          input = document.createElement('input');
          input.type = 'text';
          input.className = 'field-input';
          input.placeholder = f.placeholder || '';
          input.value = f.value || '';
        }
        input.dataset.name = f.name;
        if (f.required) input.required = true;
        wrap.appendChild(input);
        fieldsEl.appendChild(wrap);
      }

      const submitBtn = $('modal-submit');
      submitBtn.textContent = submitLabel;
      submitBtn.classList.toggle('danger', Boolean(danger));

      $('modal-backdrop').classList.remove('hidden');
      const firstInput = fieldsEl.querySelector('input, textarea, select');
      if (firstInput) {
        setTimeout(() => {
          firstInput.focus();
          if (firstInput.select) firstInput.select();
        }, 20);
      } else {
        setTimeout(() => submitBtn.focus(), 20);
      }
    });
  }

  function closeModal(result = null) {
    $('modal-backdrop').classList.add('hidden');
    if (state.modalResolve) {
      const fn = state.modalResolve;
      state.modalResolve = null;
      fn(result);
    }
  }

  $('modal-close').addEventListener('click', () => closeModal(null));
  $('modal-cancel').addEventListener('click', () => closeModal(null));
  $('modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('modal-backdrop')) closeModal(null);
  });
  $('modal-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const values = {};
    for (const el of $('modal-fields').querySelectorAll('[data-name]')) {
      values[el.dataset.name] = el.value;
    }
    closeModal(values);
  });

  // ---------- Floating Context Menu ----------
  function closeContextMenu() {
    $('ctx-menu').classList.add('hidden');
    $('ctx-menu').innerHTML = '';
  }

  function openContextMenu(anchorEl, items) {
    const menu = $('ctx-menu');
    menu.innerHTML = '';
    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement('div');
        sep.className = 'ctx-sep';
        menu.appendChild(sep);
        continue;
      }
      if (item.header) {
        const hdr = document.createElement('div');
        hdr.className = 'ctx-header';
        hdr.textContent = item.header;
        menu.appendChild(hdr);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ctx-item${item.danger ? ' danger' : ''}${item.checked ? ' checked' : ''}`;
      btn.textContent = item.label;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeContextMenu();
        item.onClick?.();
      });
      menu.appendChild(btn);
    }

    menu.classList.remove('hidden');
    const rect = anchorEl.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    let left = rect.right - menuRect.width;
    let top = rect.bottom + 4;
    if (left < 8) left = 8;
    if (left + menuRect.width > window.innerWidth - 8) {
      left = window.innerWidth - menuRect.width - 8;
    }
    if (top + menuRect.height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - menuRect.height - 4);
    }
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  document.addEventListener('click', (e) => {
    if (!$('ctx-menu').contains(e.target)) closeContextMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeContextMenu();
      closeModal(null);
    }
  });

  // ---------- Tree Data Model Assembly ----------
  function buildHierarchy() {
    const { config, projects, conversations } = state.data;
    const sections = config.sections.map((s) => ({ ...s, nodes: [] }));
    const secById = new Map(sections.map((s) => [s.id, s]));
    const fallbackSec = sections[0];

    const nodesByKey = new Map();

    // 1. Virtual / Topic Folders (e.g. "📁 小论文")
    for (const vf of config.virtualFolders) {
      const sec = secById.get(vf.sectionId) || fallbackSec;
      const linkedProj = projects.find((p) => p.id === vf.projectId);
      const node = {
        key: vf.id,
        id: vf.id,
        nodeType: 'virtual',
        name: vf.name,
        projectId: vf.projectId || '',
        subtitle: linkedProj ? `关联工作区: ${linkedProj.name}` : '自定义专题文件夹（可拖入任意会话）',
        sectionId: sec.id,
        collapsed: Boolean(config.collapsedNodes[vf.id]),
        sessions: [],
      };
      sec.nodes.push(node);
      nodesByKey.set(vf.id, node);
    }

    // 2. Real Antigravity Projects
    for (const p of projects) {
      const secId = config.projectSectionMap[p.id];
      const sec = secById.get(secId) || fallbackSec;
      const node = {
        key: p.id,
        id: p.id,
        nodeType: 'project',
        name: p.name,
        projectId: p.id,
        subtitle: p.folders?.length ? p.folders.join(' ; ') : 'Antigravity 项目工作区',
        sectionId: sec.id,
        collapsed: Boolean(config.collapsedNodes[p.id]),
        sessions: [],
      };
      sec.nodes.push(node);
      nodesByKey.set(p.id, node);
    }

    // 3. Outside-of-project bucket
    const outSecId = config.projectSectionMap[OUTSIDE_PROJECT_ID];
    const outSec = secById.get(outSecId) || sections[sections.length - 1] || fallbackSec;
    const outsideNode = {
      key: OUTSIDE_PROJECT_ID,
      id: OUTSIDE_PROJECT_ID,
      nodeType: 'outside',
      name: '未绑定工作区会话',
      projectId: OUTSIDE_PROJECT_ID,
      subtitle: '未指定 Project 的全局对话（可拖拽到任意专题夹归类）',
      sectionId: outSec.id,
      collapsed: Boolean(config.collapsedNodes[OUTSIDE_PROJECT_ID]),
      sessions: [],
    };

    // 4. Assign conversations to nodes
    const q = state.search.trim().toLowerCase();
    let visibleTotal = 0;

    for (const c of conversations) {
      if (!config.showArchived && c.archived) continue;

      const mappedTarget = config.conversationFolderMap[c.id];
      let targetNode =
        (mappedTarget && nodesByKey.get(mappedTarget)) ||
        nodesByKey.get(c.projectId) ||
        outsideNode;

      if (q) {
        const secName = (secById.get(targetNode.sectionId)?.name || '').toLowerCase();
        const folderMatch = targetNode.name.toLowerCase().includes(q) || secName.includes(q);
        const convMatch =
          c.title.toLowerCase().includes(q) ||
          (c.summary || '').toLowerCase().includes(q) ||
          (c.tags || []).some((t) => String(t).toLowerCase().includes(q));
        if (!folderMatch && !convMatch) continue;
      }

      targetNode.sessions.push(c);
      visibleTotal++;
    }

    if (outsideNode.sessions.length > 0 || !q) {
      outSec.nodes.push(outsideNode);
      nodesByKey.set(OUTSIDE_PROJECT_ID, outsideNode);
    }

    // Sort sessions inside each folder: pinned first, then most recent updateTime
    for (const sec of sections) {
      for (const node of sec.nodes) {
        node.sessions.sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          return String(b.updateTime).localeCompare(String(a.updateTime));
        });
      }
    }

    return { sections, allNodes: [...nodesByKey.values()], visibleTotal };
  }

  // ---------- User Actions ----------
  async function promptAddSection() {
    const res = await openModal({
      title: '新建分区 (Section)',
      desc: '分区用于把多个相关的项目或专题文件夹归类到同一区域（如：论文、实习、课程）。',
      fields: [
        { name: 'name', label: '分区名称', placeholder: '例如：论文', required: true },
      ],
      submitLabel: '创建分区',
    });
    if (!res?.name?.trim()) return;
    try {
      await apiMutate({ action: 'addSection', name: res.name.trim() });
      showToast(`已创建分区「${res.name.trim()}」`);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function promptAddVirtualFolder(section) {
    const projectOpts = [
      { value: '', label: '不绑定物理目录（纯逻辑分类夹）' },
      ...(state.data?.projects || []).map((p) => ({
        value: p.id,
        label: `关联工作区：${p.name}`,
      })),
    ];
    const res = await openModal({
      title: `在「${section.name}」下新建专题文件夹`,
      desc: '例如在「论文」分区下创建「小论文」、「大论文」，可把任意对话拖入其中归类。',
      fields: [
        { name: 'name', label: '文件夹名称', placeholder: '例如：小论文', required: true },
        { name: 'projectId', label: '新建会话时默认关联工作区（可选）', type: 'select', options: projectOpts, value: '' },
      ],
      submitLabel: '创建文件夹',
    });
    if (!res?.name?.trim()) return;
    try {
      await apiMutate({
        action: 'addVirtualFolder',
        sectionId: section.id,
        name: res.name.trim(),
        projectId: res.projectId || '',
      });
      showToast(`已创建文件夹「${res.name.trim()}」`);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function promptCreateSession(node) {
    const res = await openModal({
      title: `在「${node.name}」下新建会话`,
      fields: [
        { name: 'title', label: '会话标题（可选）', placeholder: '例如：整理算法方案PPT大纲' },
        { name: 'prompt', label: '首条消息（可选，留空则创建空白会话）', type: 'textarea', placeholder: '输入想直接交代给 Agent 的任务…' },
      ],
      submitLabel: '新建并跳转',
    });
    if (!res) return;
    try {
      const out = await apiMutate({
        action: 'createConversation',
        projectId: node.projectId || '',
        folderId: node.nodeType === 'virtual' ? node.id : '',
        title: res.title || '',
        prompt: res.prompt || '',
      });
      if (out?.conversation?.id) {
        switchConversation(out.conversation.id);
        showToast('已创建新会话');
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function promptRenameSession(conv) {
    const res = await openModal({
      title: '重命名会话',
      fields: [
        { name: 'title', label: '会话名称', value: conv.title, required: true },
      ],
      submitLabel: '保存',
    });
    if (!res?.title?.trim()) return;
    try {
      await apiMutate({
        action: 'updateConversation',
        conversationId: conv.id,
        title: res.title.trim(),
      });
      showToast('已更新会话标题');
    } catch (err) {
      showToast(err.message);
    }
  }

  // ---------- Context Menus ----------
  function showSectionMenu(btnEl, section, secIdx, totalSecs) {
    const items = [
      {
        label: '新建专题文件夹…',
        onClick: () => promptAddVirtualFolder(section),
      },
      {
        label: '重命名分区…',
        onClick: async () => {
          const res = await openModal({
            title: '重命名分区',
            fields: [{ name: 'name', label: '分区名称', value: section.name, required: true }],
          });
          if (res?.name?.trim()) {
            await apiMutate({ action: 'renameSection', sectionId: section.id, name: res.name.trim() }).catch((e) => showToast(e.message));
          }
        },
      },
    ];
    if (secIdx > 0) {
      items.push({
        label: '上移分区',
        onClick: () => apiMutate({ action: 'reorderSection', sectionId: section.id, direction: 'up' }).catch((e) => showToast(e.message)),
      });
    }
    if (secIdx < totalSecs - 1) {
      items.push({
        label: '下移分区',
        onClick: () => apiMutate({ action: 'reorderSection', sectionId: section.id, direction: 'down' }).catch((e) => showToast(e.message)),
      });
    }
    if (totalSecs > 1) {
      items.push({ sep: true });
      items.push({
        label: '删除分区（保留内部项目）',
        danger: true,
        onClick: async () => {
          const ok = await openModal({
            title: `删除分区「${section.name}」？`,
            desc: '该分区下的所有项目和会话都会自动移至默认分区，不会丢失任何文件或聊天记录。',
            submitLabel: '确认删除',
            danger: true,
          });
          if (ok) {
            await apiMutate({ action: 'deleteSection', sectionId: section.id }).catch((e) => showToast(e.message));
          }
        },
      });
    }
    openContextMenu(btnEl, items);
  }

  function showFolderMenu(btnEl, node, sections) {
    const items = [
      {
        label: '新建会话…',
        onClick: () => promptCreateSession(node),
      },
      { sep: true },
      { header: '移动到分区' },
      ...sections.map((sec) => ({
        label: sec.name,
        checked: sec.id === node.sectionId,
        onClick: () =>
          apiMutate({
            action: 'moveNodeToSection',
            nodeId: node.id,
            nodeType: node.nodeType === 'virtual' ? 'virtual' : 'project',
            sectionId: sec.id,
          }).catch((e) => showToast(e.message)),
      })),
    ];

    if (node.nodeType === 'virtual') {
      items.push({ sep: true });
      items.push({
        label: '重命名文件夹…',
        onClick: async () => {
          const res = await openModal({
            title: '重命名专题文件夹',
            fields: [{ name: 'name', label: '名称', value: node.name, required: true }],
          });
          if (res?.name?.trim()) {
            await apiMutate({
              action: 'renameVirtualFolder',
              folderId: node.id,
              name: res.name.trim(),
            }).catch((e) => showToast(e.message));
          }
        },
      });
      items.push({
        label: '关联默认工作区…',
        onClick: async () => {
          const projectOpts = [
            { value: '', label: '不绑定物理工作区' },
            ...(state.data?.projects || []).map((p) => ({ value: p.id, label: p.name })),
          ];
          const res = await openModal({
            title: `设置「${node.name}」关联工作区`,
            desc: '关联后，在此专题文件夹下点击 + 新建会话时将自动进入该工作区上下文。',
            fields: [{ name: 'projectId', label: '选择项目', type: 'select', options: projectOpts, value: node.projectId || '' }],
          });
          if (res) {
            await apiMutate({
              action: 'bindVirtualFolderProject',
              folderId: node.id,
              projectId: res.projectId || '',
            }).catch((e) => showToast(e.message));
          }
        },
      });
      items.push({
        label: '删除专题文件夹',
        danger: true,
        onClick: async () => {
          const ok = await openModal({
            title: `删除文件夹「${node.name}」？`,
            desc: '仅移除该分类外壳，内部的所有会话将自动回到各自原工作区下，不会删除对话。',
            submitLabel: '确认移除',
            danger: true,
          });
          if (ok) {
            await apiMutate({ action: 'deleteVirtualFolder', folderId: node.id }).catch((e) => showToast(e.message));
          }
        },
      });
    }

    openContextMenu(btnEl, items);
  }

  function showSessionMenu(btnEl, conv, currentNode, allNodes) {
    const items = [
      {
        label: '重命名…',
        onClick: () => promptRenameSession(conv),
      },
      {
        label: conv.pinned ? '取消置顶' : '置顶会话',
        onClick: () =>
          apiMutate({
            action: 'updateConversation',
            conversationId: conv.id,
            pinned: !conv.pinned,
          }).catch((e) => showToast(e.message)),
      },
      {
        label: conv.archived ? '取消归档' : '归档隐藏',
        onClick: () =>
          apiMutate({
            action: 'updateConversation',
            conversationId: conv.id,
            archived: !conv.archived,
          }).catch((e) => showToast(e.message)),
      },
      { sep: true },
      { header: '归类到项目 / 专题夹' },
    ];

    for (const target of allNodes) {
      const isCurrent = target.key === currentNode.key;
      items.push({
        label: `📁 ${target.name}`,
        checked: isCurrent,
        onClick: () => {
          if (isCurrent) return;
          const targetId = target.key === conv.projectId ? '' : target.key;
          apiMutate({
            action: 'assignConversationFolder',
            conversationId: conv.id,
            targetId,
          })
            .then(() => showToast(`已移至「${target.name}」`))
            .catch((e) => showToast(e.message));
        },
      });
    }

    openContextMenu(btnEl, items);
  }

  // ---------- DOM Renderer ----------
  function renderTree() {
    const root = $('tree-root');
    if (!state.data) {
      root.innerHTML = '<div class="loading-state">正在加载项目与会话…</div>';
      return;
    }

    const { config, lsConnected, lsError } = state.data;
    $('btn-toggle-archived').classList.toggle('active', Boolean(config.showArchived));

    const banner = $('status-banner');
    if (!lsConnected && lsError) {
      banner.textContent = `本地元数据离线模式 (${lsError})`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    const { sections, allNodes, visibleTotal } = buildHierarchy();
    const activeConvId = getActiveConvId();
    const isSearching = Boolean(state.search.trim());
    const limit = config.defaultVisibleCount || 5;

    root.innerHTML = '';

    if (isSearching && visibleTotal === 0) {
      root.innerHTML = '<div class="empty-hint">没有匹配的分区、项目或对话</div>';
    }

    sections.forEach((sec, secIdx) => {
      if (isSearching && sec.nodes.every((n) => n.sessions.length === 0)) return;

      const secEl = document.createElement('section');
      const secCollapsed = !isSearching && sec.collapsed;
      secEl.className = `section-block${secCollapsed ? ' collapsed' : ''}`;

      // Drag-and-drop: drop folder onto section
      secEl.addEventListener('dragover', (e) => {
        if (state.dragItem?.kind === 'node') {
          e.preventDefault();
          secEl.classList.add('drag-over');
        }
      });
      secEl.addEventListener('dragleave', () => secEl.classList.remove('drag-over'));
      secEl.addEventListener('drop', (e) => {
        secEl.classList.remove('drag-over');
        if (state.dragItem?.kind === 'node') {
          e.preventDefault();
          const { id, nodeType } = state.dragItem;
          state.dragItem = null;
          apiMutate({
            action: 'moveNodeToSection',
            nodeId: id,
            nodeType: nodeType === 'virtual' ? 'virtual' : 'project',
            sectionId: sec.id,
          }).catch((err) => showToast(err.message));
        }
      });

      // Section Header (Codex style: clean label + hover actions)
      const hdr = document.createElement('div');
      hdr.className = 'section-header';
      hdr.innerHTML = `
        <div class="section-title-wrap">
          <span class="section-title">${esc(sec.name)}</span>
          ${ICONS.chevron}
        </div>
        <div class="row-actions">
          <button type="button" class="icon-btn sm act-add-folder" title="在此分区新建专题文件夹">${ICONS.plus}</button>
          <button type="button" class="icon-btn sm act-sec-menu" title="分区操作">${ICONS.dots}</button>
        </div>
      `;

      hdr.addEventListener('click', (e) => {
        if (e.target.closest('.row-actions')) return;
        apiMutate({ action: 'toggleSection', sectionId: sec.id, collapsed: !sec.collapsed }).catch(() => {});
      });
      hdr.querySelector('.act-add-folder').addEventListener('click', (e) => {
        e.stopPropagation();
        promptAddVirtualFolder(sec);
      });
      hdr.querySelector('.act-sec-menu').addEventListener('click', (e) => {
        e.stopPropagation();
        showSectionMenu(e.currentTarget, sec, secIdx, sections.length);
      });

      secEl.appendChild(hdr);

      if (!secCollapsed) {
        const body = document.createElement('div');
        body.className = 'section-body';

        const visibleNodes = isSearching
          ? sec.nodes.filter((n) => n.sessions.length > 0)
          : sec.nodes;

        if (visibleNodes.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'section-empty';
          empty.textContent = '暂无项目（点击右上角 + 新建专题夹，或拖入项目）';
          body.appendChild(empty);
        }

        for (const node of visibleNodes) {
          const folderBlock = document.createElement('div');
          const nodeCollapsed = !isSearching && node.collapsed;
          folderBlock.className = `folder-block${nodeCollapsed ? ' collapsed' : ''}`;

          // Drop conversation onto folder
          folderBlock.addEventListener('dragover', (e) => {
            if (state.dragItem?.kind === 'conv') {
              e.preventDefault();
              e.stopPropagation();
              folderBlock.classList.add('drag-over');
            }
          });
          folderBlock.addEventListener('dragleave', () => folderBlock.classList.remove('drag-over'));
          folderBlock.addEventListener('drop', (e) => {
            folderBlock.classList.remove('drag-over');
            if (state.dragItem?.kind === 'conv') {
              e.preventDefault();
              e.stopPropagation();
              const convId = state.dragItem.id;
              const convOriginProj = state.dragItem.projectId;
              state.dragItem = null;
              const targetId = node.key === convOriginProj ? '' : node.key;
              apiMutate({
                action: 'assignConversationFolder',
                conversationId: convId,
                targetId,
              })
                .then(() => showToast(`已移至「${node.name}」`))
                .catch((err) => showToast(err.message));
            }
          });

          const folderRow = document.createElement('div');
          folderRow.className = 'folder-row';
          folderRow.draggable = node.nodeType !== 'outside';
          folderRow.title = node.subtitle || node.name;
          folderRow.innerHTML = `
            <div class="folder-left">
              ${node.nodeType === 'virtual' ? ICONS.virtualFolder : ICONS.folder}
              <span class="folder-name">${esc(node.name)}</span>
              ${node.sessions.length ? `<span class="folder-count">${node.sessions.length}</span>` : ''}
            </div>
            <div class="row-actions">
              <button type="button" class="icon-btn sm act-new-chat" title="在此项目下新建会话">${ICONS.plus}</button>
              <button type="button" class="icon-btn sm act-folder-menu" title="文件夹操作">${ICONS.dots}</button>
            </div>
          `;

          folderRow.addEventListener('dragstart', (e) => {
            state.dragItem = { kind: 'node', id: node.id, nodeType: node.nodeType };
            e.dataTransfer.effectAllowed = 'move';
          });
          folderRow.addEventListener('dragend', () => {
            state.dragItem = null;
          });

          folderRow.addEventListener('click', (e) => {
            if (e.target.closest('.row-actions')) return;
            apiMutate({ action: 'toggleNode', nodeKey: node.key, collapsed: !node.collapsed }).catch(() => {});
          });
          folderRow.querySelector('.act-new-chat').addEventListener('click', (e) => {
            e.stopPropagation();
            promptCreateSession(node);
          });
          folderRow.querySelector('.act-folder-menu').addEventListener('click', (e) => {
            e.stopPropagation();
            showFolderMenu(e.currentTarget, node, sections);
          });

          folderBlock.appendChild(folderRow);

          // Level 3: Sessions under folder
          if (!nodeCollapsed) {
            const listEl = document.createElement('div');
            listEl.className = 'session-list';

            const isExpandedAll = isSearching || state.expandedFolders.has(node.key);
            // Always keep currently active conversation visible even if beyond limit
            let shownSessions = isExpandedAll ? node.sessions : node.sessions.slice(0, limit);
            if (
              !isExpandedAll &&
              activeConvId &&
              !shownSessions.some((s) => s.id === activeConvId)
            ) {
              const activeInFolder = node.sessions.find((s) => s.id === activeConvId);
              if (activeInFolder) shownSessions = [...shownSessions.slice(0, limit - 1), activeInFolder];
            }

            if (shownSessions.length === 0) {
              const emptyChat = document.createElement('div');
              emptyChat.className = 'folder-empty-sessions';
              emptyChat.textContent = '暂无会话';
              listEl.appendChild(emptyChat);
            }

            for (const conv of shownSessions) {
              const row = document.createElement('div');
              const isActive = conv.id === activeConvId;
              const isRunning = conv.runState === 'RUN_STATE_RUNNING';
              row.className = `session-row${isActive ? ' active' : ''}${conv.archived ? ' archived' : ''}`;
              row.draggable = true;
              const relTime = formatRelativeTime(conv.updateTime);
              row.title = `${conv.title}${relTime ? ` · 更新于 ${relTime}` : ''}${conv.archived ? ' (已归档)' : ''}\n拖拽可移至其他项目或专题夹`;

              row.innerHTML = `
                <div class="session-main">
                  ${isRunning ? '<span class="run-dot" title="Agent 正在运行"></span>' : ''}
                  ${conv.pinned ? ICONS.pin : ''}
                  <span class="session-title">${esc(conv.title)}</span>
                </div>
                <div class="row-actions">
                  <button type="button" class="icon-btn sm act-conv-menu" title="会话操作">${ICONS.dots}</button>
                </div>
              `;

              row.addEventListener('dragstart', (e) => {
                e.stopPropagation();
                state.dragItem = { kind: 'conv', id: conv.id, projectId: conv.projectId };
                e.dataTransfer.effectAllowed = 'move';
              });
              row.addEventListener('dragend', () => {
                state.dragItem = null;
              });

              row.addEventListener('click', (e) => {
                if (e.target.closest('.row-actions')) return;
                switchConversation(conv.id);
              });

              row.querySelector('.act-conv-menu').addEventListener('click', (e) => {
                e.stopPropagation();
                showSessionMenu(e.currentTarget, conv, node, allNodes);
              });

              listEl.appendChild(row);
            }

            // Codex-style "展开显示" / "收起显示" toggle
            if (!isSearching && node.sessions.length > limit) {
              const hiddenCount = node.sessions.length - limit;
              const moreBtn = document.createElement('button');
              moreBtn.type = 'button';
              moreBtn.className = 'expand-more-btn';
              moreBtn.textContent = isExpandedAll ? '收起显示' : `展开显示 (${hiddenCount})`;
              moreBtn.addEventListener('click', () => {
                if (state.expandedFolders.has(node.key)) {
                  state.expandedFolders.delete(node.key);
                } else {
                  state.expandedFolders.add(node.key);
                }
                renderTree();
              });
              listEl.appendChild(moreBtn);
            }

            folderBlock.appendChild(listEl);
          }

          body.appendChild(folderBlock);
        }

        secEl.appendChild(body);
      }

      root.appendChild(secEl);
    });

    $('footer-stats').textContent = `${sections.length} 个分区 · ${state.data.projects.length} 个项目 · ${visibleTotal} 条会话`;
  }

  // ---------- Polling & Event Listeners ----------
  let fetchInFlight = false;
  async function refreshState(background = true) {
    if (fetchInFlight) return;
    if (background && (document.hidden || window.innerWidth === 0)) return;
    fetchInFlight = true;
    try {
      const activeId = getActiveConvId();
      const qs = activeId ? `?conversationId=${encodeURIComponent(activeId)}` : '';
      const next = await apiGet(`/api/state${qs}`, background);
      state.data = next;
      // Only re-render when user is not actively dragging or having context menu open
      if (!state.dragItem && $('ctx-menu').classList.contains('hidden')) {
        renderTree();
      }
    } catch (err) {
      if (!background) showToast(err.message);
    } finally {
      fetchInFlight = false;
    }
  }

  $('search-input').addEventListener('input', (e) => {
    state.search = e.target.value || '';
    renderTree();
  });

  $('btn-add-section').addEventListener('click', () => promptAddSection());

  $('btn-toggle-archived').addEventListener('click', () => {
    const cur = Boolean(state.data?.config?.showArchived);
    apiMutate({ action: 'setPrefs', showArchived: !cur })
      .then(() => showToast(!cur ? '已显示归档会话' : '已隐藏归档会话'))
      .catch((e) => showToast(e.message));
  });

  $('btn-refresh').addEventListener('click', () => {
    refreshState(false).then(() => showToast('已同步最新会话列表'));
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshState(true);
  });

  refreshState(false);
  state.pollTimer = setInterval(() => refreshState(true), POLL_INTERVAL_MS);
})();
