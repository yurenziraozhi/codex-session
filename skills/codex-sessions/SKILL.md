---
name: codex-sessions
description: >-
  Manage and open the Codex-style 3-level Section -> Project/Folder -> Session
  navigator panel (codex-sessions plugin). Activate when the user asks to open
  the Codex session/partition panel, organize projects into sections (分区),
  group conversations into topic folders (专题文件夹, such as 论文 / 小论文),
  or manage their Codex session hierarchy.
---

# Codex Sessions Navigator Skill

The `codex-sessions` plugin provides a sidecar-backed Auxiliary Pane UI implementing OpenAI Codex Desktop's 3-level organization hierarchy:

1. **Section（分区）**: Logical top-level categories (e.g., `论文`, `项目与工程`, `实习`).
2. **Project / Topic Folder（项目 / 专题文件夹）**: Either real Antigravity Projects (`~/.gemini/config/projects/*.json`) or custom virtual folders (e.g., `小论文`).
3. **Session（会话）**: Individual Antigravity conversations, supporting one-click switching (`window.sidecar.ui.toggleConversation`), pinning, renaming, archiving, and collapsing extra items under `展开显示`.

## 1. Opening the Panel in Chat

Whenever the user wants to view, open, or interact with their Codex-style session tree, emit this clickable pill link (only when `codex-sessions` is enabled):

```markdown
[Codex 分区](sidecar://codex-sessions/navigator/)
```

## 2. Batch-Organizing via `sections.json`

The plugin stores its hierarchy state at:

```text
<appDataDir>/plugin_data/codex-sessions/sections.json
```

Schema:

```json
{
  "version": 1,
  "defaultVisibleCount": 5,
  "showArchived": false,
  "sections": [
    { "id": "sec-paper", "name": "论文", "collapsed": false }
  ],
  "virtualFolders": [
    { "id": "vf-small-paper", "name": "小论文", "sectionId": "sec-paper", "projectId": "" }
  ],
  "projectSectionMap": {
    "<antigravity-project-uuid>": "sec-paper"
  },
  "conversationFolderMap": {
    "<conversation-uuid>": "vf-small-paper"
  },
  "collapsedNodes": {},
  "nodeOrder": {}
}
```

When the user asks you in chat to batch-organize their projects or conversations:
1. List conversations via `ConversationService/ListConversations` (see the `conversations` skill) and inspect projects in `~/.gemini/config/projects/*.json` (skipping entries with `.sidecar`).
2. Read `<appDataDir>/plugin_data/codex-sessions/sections.json` (creating it if absent), update `sections`, `virtualFolders`, `projectSectionMap`, or `conversationFolderMap`, and write the JSON back cleanly.
3. Remind the user that the open **Codex 分区** side pane refreshes automatically within ~3.5 seconds (or immediately upon clicking `刷新`).
