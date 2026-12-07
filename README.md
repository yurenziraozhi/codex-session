# Codex 分区会话 (codex-sessions)

在 Google Antigravity 右侧辅助面板（Auxiliary Side Pane）中提供 **Codex 桌面端风格的「分区 → 项目/专题夹 → 会话」三级树状管理与一键跳转**。

## 一键安装

### 方法 A：使用 Antigravity CLI
```bash
agy plugin install https://github.com/yurenziraozhi/codex-session
```

### 方法 B：使用 Git 克隆到全局插件目录（免重启自动热加载）
- **Windows (PowerShell)**：
  ```powershell
  git clone https://github.com/yurenziraozhi/codex-session "$env:USERPROFILE\.gemini\config\plugins\codex-sessions"
  ```
- **macOS / Linux**：
  ```bash
  git clone https://github.com/yurenziraozhi/codex-session ~/.gemini/config/plugins/codex-sessions
  ```

安装后，点击 Antigravity 右侧辅助面板顶部的 **`+`** 按钮，选择 **Codex 分区** 即可打开面板。

## 核心特性

1. **三级层次归类（完美还原 Codex 习惯）**
   - **第一层：分区（Section）** —— 如 `论文`、`项目与工程`、`个人学习`，支持自由新建、重命名、上下排序与折叠。
   - **第二层：项目 / 专题文件夹（Project / Folder）** —— 自动同步 Antigravity 本地所有的真实工作区项目（如 `XXZK-pi`、`锐明`），同时支持在任意分区下新建纯逻辑的**专题文件夹**（如 `📁 小论文`、`📁 大论文`），并可选择关联默认工作区。
   - **第三层：会话列表（Sessions）** —— 缩进展示该目录下的对话，支持一键切换当前窗口对话、显示运行中绿点指示、置顶、重命名与归档。
2. **超出自动折叠为「展开显示」**
   - 每个项目默认展示前 5 条活跃/置顶会话，其余自动折叠进底部的 **`展开显示 (N)`** 按钮，保持面板清爽不刷屏。
3. **直观拖拽归类 + 右侧快捷菜单**
   - **拖拽对话 → 任意文件夹**：把零散对话（包括未绑定工作区的全局对话）拖入 `📁 小论文` 等专题夹；
   - **拖拽项目/文件夹 → 任意分区标题**：调整项目所属的大分区；
   - 所有操作同样可通过右侧悬停的 `+` 与 `⋯` 菜单完成。
4. **自然语言联动整理**
   - 内置 `codex-sessions` 技能，你可以直接对 Agent 说：“*帮我把最近关于算法和绘图的对话都移到「论文 → 小论文」下面*”。
