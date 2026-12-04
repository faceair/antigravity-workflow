# oh-my-antigravity

[English](./README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

一套面向 [Antigravity](https://antigravity.google) 的自建工程插件组合，将其武装为有规范、有记忆、可操作真实浏览器与原生桌面的完整开发环境：

- **`workflow`** — 第一性原理工程规范、作用域隔离的 `worker` 子 Agent、独立只读 Codex 审查器与防早停守卫。
- **`memory`** — 跨会话项目记忆自动注入、回合末 Auto-Learn 捕获，以及定期记忆蒸馏与技能治理。
- **`learned-skills`** — 自动生成技能的独立隔离容器，绝不污染你手写或安装的第三方技能。
- **`runtime`** — 常驻 Python/JS `eval` 内核、真实 Chrome Relay 浏览器自动化与原生桌面控制（`runtime_eval`）。

> [!NOTE]
> 本仓库仅包含插件代码、安装脚本与定时任务模板，**不携带任何个人记忆数据 (`~/.gemini/memory`) 或已学习的技能 (`learned-skills/skills/*`)**，开箱即用、从零积累你自己的知识库。

---

## 一、整体架构与闭环

```mermaid
flowchart LR
    A["新会话开始<br/>PreInvocation Hooks"] -->|注入项目记忆 + 工程规范| B["主 Agent<br/>workflow + runtime_eval"]
    B -->|并发分片 + 自审| W["Worker 子 Agent<br/>agents/worker.md"]
    B -->|设计评审 / 交付前门禁| C["独立只读 Codex Reviewer<br/>reviewer_start / batch / resume"]
    C -->|P0-P1 缺陷反馈| B
    B -->|尝试结束时| D["Stop Hook 1<br/>未完成清单防早停"]
    D -->|步骤全清后| E["Stop Hook 2<br/>Auto-Learn 自动捕获"]
    E -->|事实与约定| F["~/.gemini/memory/<br/>learned.md & global"]
    E -->|可复用流程 playbook| G["learned-skills 插件<br/>自动托管技能容器"]
    H["定时任务 1 (每日)<br/>Memory Consolidate"] -->|双阶段蒸馏 + 清理失效项目| F
    I["定时任务 2 (每周)<br/>Skills Maintain"] -->|测开销 + 合并碎片 + 清空壳| G
```

| 插件 | 核心组件 | 解决的问题 |
| :--- | :--- | :--- |
| **`workflow`** | 顶层工程规则 Hook + `worker` 子 Agent + 只读 Codex Reviewer MCP + 防早停 Hook | 约束第一性原理设计与最小充分验证；子 Agent 改完代码独立自审，重大改动前再过只读 Codex 门禁；清单未清时阻止提前结束。 |
| **`memory`** | 首轮记忆注入 + 回合末 Auto-Learn + `learn`/`manage_skill` MCP + 离线维护技能 | 首轮自动回忆项目架构、踩坑记录与偏好；复杂任务结束后自动提炼长期经验与 playbook；离线定期蒸馏去噪。 |
| **`learned-skills`** | 自动托管技能空壳容器（`skills/`） | 与手写/第三方技能（`~/.agents/skills` 等）物理隔离，支持独立审计、合并或一键开关。 |
| **`runtime`** | 常驻 Py/JS `eval` 内核 + Chrome Relay (`browser`) + 原生桌面控制 (`computer`) + 生命周期 Hook | 按对话保留内存变量与句柄；免重启接管已登录的真实 Chrome 标签页；通过系统无障碍树（AX）、原生菜单栏与截图操控桌面应用。 |

---

## 二、四大插件详解

### 1. `workflow`（Workflow & Reviewer）

- **顶层工程规则（`hooks/inject_workflow.py` + `prompts/workflow_rules.md`）**
  - 仅在顶层用户会话首轮（`invocationNum == 0`）注入，避免重复注入子 Agent。覆盖第一性原理设计、实证探针、彻底切换、最小充分验证与 Reviewer 门禁。
- **独立编码子 Agent（`agents/worker.md`）**
  - 严格隔离工具权限（`read_file`、`edit_file`、`write_file`、`run_command`、`manage_task`、`search_web`），用于并发调研、按文件租约并行实现，以及实现后的独立自审回合（Post-Impl Self-Review，独立于是否触发 `reviewer`）。
- **独立只读 Reviewer MCP（`mcp/reviewer_server.py` + `mcp/reviewer_prompt.md`）**
  - 零第三方依赖的 Python stdio MCP 服务，暴露 `reviewer_start`、`reviewer_start_batch`（单次并发最多 6 个子系统/风险维度）、`reviewer_resume` 与 `reviewer_wait`（120s 同步快路径 + 轮询，绕开 Antigravity 3 分钟 MCP 超时限制）。
  - 通过 `codex exec -s read-only` 运行，关闭 Codex 宿主配置/记忆/插件/hooks，并直接从 `transcript.jsonl` 提取最近用户原始发言（`<user_history>`）核对真实意图。
- **防早停守卫（`hooks/stop_unfinished_steps.py`）**
  - `Stop` Hook：当 `fullyIdle=true` 但 `update_steps` 清单仍有 `in_progress` 或 `pending` 项时，注入继续指令（单回合上限 2 次）。

### 2. `memory`（Memory & Auto-Learn）

- **会话首轮注入（`hooks/session_start.py`）**
  - 顶层会话首轮触发，按 Git 根目录解析项目记忆目录（`~/.gemini/memory/projects/<project>/`），在约 5,000 tokens（18,000 字符）预算内注入 `memory_summary.md`（若无则截断 `MEMORY.md`）、`global/MEMORY.md` 和倒序的 `learned.md`，并记录会话到 `state/sessions.jsonl`。
- **Auto-Learn 自动捕获（`hooks/stop_autolearn.py`）**
  - 实质性回合结束时（默认有效工具调用 `>= 5`、本轮未调过 `learn`/`manage_skill`、无未完成步骤）触发简短捕获回合，由 Agent 保存有价值的长期信号或直接回复 `No new memory.` 结束。
  - 支持环境变量：`AUTOLEARN_AUTO_CONTINUE=false` 关闭、`AUTOLEARN_MIN_TOOL_CALLS=5` 调阈值。
- **记忆与技能存储 MCP（`mcp/memory_server.py`）**
  - `learn`：向项目 `learned.md` 或全局 `MEMORY.md` 原子写入单行精炼条目（倒序、去重、正则脱敏秘钥、上限 100 条）。
  - `manage_skill`：对 `learned-skills/skills/` 执行 `create` / `update` / `delete` / `list`，含路径穿越防护、秘钥脱敏、64 KB 体积上限及手写技能重名拦截。
- **内置维护技能（`skills/memory-consolidate`、`skills/skills-maintain`）**
  - 双阶段离线记忆蒸馏（**绝不覆盖 `learned.md`**）与自动技能瘦身合并（**绝不触碰用户手写技能**）。

### 3. `learned-skills`（Learned Skills）

- 仅含 `plugin.json` 和空 `skills/` 目录。所有由 `manage_skill` 生成的技能均落盘到 `~/.gemini/config/plugins/learned-skills/skills/<skill-name>/SKILL.md`，由 Antigravity 自动发现加载。

### 4. `runtime`（Eval、Browser Relay 与原生桌面控制 — MCP `runtime_eval`）

- **常驻双语言 `eval` 内核（`src/eval/`）**
  - 按 `conversationId` 隔离保留 **Python（`py`，常驻 `asyncio` 子进程）** 与 **JS（`js`，Bun Worker VM）** 内核，支持顶层 `await`、`%load`、`%pip install` / `%bun add`、`read`/`write`/`env`、多模态图片块回传及 120s 异步切片（`eval_wait`）。
  - Python 自动按 `VIRTUAL_ENV` → 项目 `.venv`/`venv` → 托管 venv → 系统 `python3` 解析环境（无 pip 时回退 `uv pip`），且工作目录严格等于当前工作区；JS 暴露 `cwd()` 与异步 `read()`/`write()` 以可靠访问工作区路径。
- **`browser` Prelude（`src/browser/` + `browser-relay-extension/`）**
  - 独立打包 MV3 Chrome 扩展与 Native Messaging 桥接，免重启驱动你已登录的真实 Chrome 标签页（`browser.open`、`observe`、`ariaSnapshot`、`evaluate`、CSS 像素截图、`tab.run`）；常规无状态网页预览仍交由 Antigravity 内置 `browser` subagent。
- **`computer` Prelude（`src/computer/` + `native/`）**
  - 独立 Rust N-API 原生扩展（`omp-desktop-natives`）：集成 `ScreenCaptureKit` 截图、macOS `SkyLight` 后台不抢焦点输入、`AXUIElement` 无障碍树（`[ref=eN]`）、原生菜单栏读写（`win.menu.items()`/`select()`）、按模型自动限幅防坐标漂移（Claude/auto 自动限幅 `1280×896`）与进程崩溃防卡键保护。
- **生命周期 Hook（`hooks/lifecycle.py`）**
  - 在 `PreInvocation` / `PreToolUse` 自动强制绑定 `conversationId`/`cwd`/`modelName` 实现多会话隔离，并在 `Stop` 时释放屏幕防休眠锁与桌面控制租约。

---

## 三、安装与配置

### 前置依赖

1. **Antigravity**（支持 `~/.gemini/config/plugins/` 插件与 `sidecars/` 定时自动化）。
2. **Python 3.9+**（所有 Hook 与基础 MCP 仅使用标准库）。
3. **Bun + Rust (`cargo`)**（仅编译安装 `runtime` 需要；缺失或传入 `--skip-runtime` 时会自动跳过）。
4. **Codex CLI**（仅 `workflow` Reviewer MCP 需要）：安装并完成 `codex` 登录认证（自动查找 `PATH`、`~/.local/bin/codex`、`/opt/homebrew/bin/codex`）。

### 快速安装

```bash
git clone https://github.com/faceair/oh-my-antigravity.git
cd oh-my-antigravity

# 安装全部插件（workflow / memory / learned-skills / runtime）
./install.sh

# 同时部署 Chrome Relay 扩展并注册 Native Messaging Host
./install.sh --with-browser-relay

# 同时安装两个定时自动化任务模板（可用 --tz 指定 IANA 时区）
./install.sh --with-automations --tz Asia/Shanghai
```

安装完成后插件位于 `~/.gemini/config/plugins/`，下一轮对话自动生效。可在 Antigravity 的 **Customizations** 页面分别查看或开关 `workflow`、`memory`、`learned-skills`、`runtime`。

### `runtime` 首次上手配置

#### 1. 加载 Chrome Relay 扩展（使用 `browser` 必需）

执行 `./install.sh --with-browser-relay` 后：
1. 在日常使用的 Chrome 中打开 `chrome://extensions`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择 `~/.gemini/omp-runtime/browser-relay/extension`。

#### 2. 授予 macOS 桌面权限（使用 `computer` 必需）

打开 **系统设置 → 隐私与安全性**，为 **Antigravity** 开启以下两项权限：
1. **屏幕录制与系统音频录制** — 勾选 Antigravity。
2. **辅助功能** — 列表默认不会自动出现 Antigravity，请点击左下角 **`+`** 手动选中 `/Applications/Antigravity.app` 添加并打开开关。
3. **完全退出并重启 Antigravity（`Cmd + Q`）** — macOS TCC 会缓存辅助功能状态，必须重启主程序后 `axPermission` 才会刷新生效。

#### 3. 安装自检

新开一个 Antigravity 对话，让 Agent 调用 `runtime_status`，确认以下三项均正常：
- `runtimes.js.available: true` 且 `runtimes.py.available: true`
- `browser.relayEndpoints[0].ready: true`（Chrome 已打开且扩展已加载）
- `computer.capabilities` 中 `capturePermission`、`inputPermission`、`axPermission` 全部为 `"granted"`

### 可选：自定义 Codex Reviewer

编辑 `~/.gemini/config/plugins/workflow/mcp_config.json` 中的 `env` 字段：

```json
{
  "mcpServers": {
    "reviewer": {
      "command": "sh",
      "args": [
        "-c",
        "exec python3 \"${PLUGIN_ROOT:-$HOME/.gemini/config/plugins/workflow}/mcp/reviewer_server.py\""
      ],
      "env": {
        "CODEX_BIN": "/path/to/codex",
        "REVIEWER_MODEL": "gpt-6.2-sol",
        "REVIEWER_EFFORT": "medium"
      }
    }
  }
}
```

> [!TIP]
> 请将 `REVIEWER_MODEL` 改为你本地 Codex CLI 支持的模型名。如不使用 Reviewer，可删除 `plugins/workflow/mcp_config.json` 或在 MCP 设置中关闭 `workflow_reviewer`。

---

## 四、日常使用

安装后绝大多数能力均**无感自动运行**：

- **工程开发与审查（`workflow`）**
  - 进入任意项目对话，工程规则自动约束设计与验证；复杂任务由主 Agent 委派 `worker` 并行实现并自审。
  - 方案对比用 `reviewer_start(mode="design")`，多文件重构或高风险改动交付前自动跑 `reviewer_start` / `reviewer_start_batch` + `reviewer_resume`，疑难 Bug 用 `reviewer_start(mode="triage")`。
- **记忆与技能沉淀（`memory` + `learned-skills`）**
  - 首轮自动注入项目历史摘要、全局偏好与 `learned.md`；实质性回合结束自动触发 Auto-Learn。
  - 也可随时显式指令：*"把这条坑记到项目记忆里"*（`learn`）、*"记住我全局偏好..."*（`learn(scope="global")`）、*"把刚才的流程沉淀成 skill"*（`manage_skill`）。
- **常驻脚本、真实浏览器与桌面操控（`runtime`）**
  - **Python `eval`**：大日志/CSV/JSON/SQLite/二进制分析、跨文件批处理，变量常驻内存免重复读盘（超过默认 30s 的长计算传 `timeout: 0` 即可自动 120s 切片并由 `eval_wait` 续等）。
  - **JS `eval` + `browser`**：在独立后台标签页中操作已登录的真实 Chrome 页面（`await browser.open({ name, url })`）。
  - **JS `eval` + `computer`**：通过无障碍树、原生菜单栏（`win.menu.select`）与截图操作 macOS 原生应用。

---

## 五、定时自动化任务（Scheduled Automations）

为保持长期记忆精炼、避免自动技能碎片化，建议开启两个定时后台任务（Sidecar Schedule）：

| 任务名称 | 默认周期 | 作用 |
| :--- | :--- | :--- |
| **Memory Consolidate** | 每日 `03:00` | 双阶段蒸馏未处理会话（空闲 `>= 1h`）到 `MEMORY.md` 和 `memory_summary.md`，清理 `/tmp` 或已删项目，**绝不覆盖 `learned.md`**。 |
| **Skills Maintain** | 每周日 `04:00` | 统计 `learned-skills` token 开销，清理空壳和已退役项目技能，合并同主题碎片簇（保留率 `>= 50%`），**绝不触碰用户手写技能**。 |

### 方式 A：脚本一键生成（推荐）

```bash
./install.sh --with-automations --tz Asia/Shanghai
```

脚本会将 [automations/memory-consolidate.sidecar.json](./automations/memory-consolidate.sidecar.json) 与 [automations/skills-maintain.sidecar.json](./automations/skills-maintain.sidecar.json) 渲染至 `~/.gemini/config/sidecars/`。打开 Antigravity 的 **Automations** 面板，检查最小权限声明（`agent_permissions.access_grants`）后开启开关即可。

> [!TIP]
> 如需为后台维护任务指定更轻量的模型，可在 `sidecar.json` 的 `args` 中 `"new-conversation"` 后追加 `"--model=<model-name>"`。

### 方式 B：用 `/automation` 交互创建

在 Antigravity 中输入 `/automation`，分别指向 `~/.gemini/config/plugins/memory/skills/memory-consolidate/SKILL.md` 与 `~/.gemini/config/plugins/memory/skills/skills-maintain/SKILL.md` 创建任务并在 **Automations** 面板中开启。

---

## 六、仓库结构

```text
.
├── LICENSE                                   # MIT 协议
├── THIRD-PARTY-NOTICES.md                    # 上游 oh-my-pi 版本基线与 MIT 声明
├── README.md                                 # 英文文档
├── README.zh-CN.md                           # 中文文档
├── install.sh                                # 一键安装脚本（--with-browser-relay / --with-automations / --skip-runtime）
├── automations/                              # Antigravity 定时自动化任务模板
│   ├── memory-consolidate.sidecar.json
│   └── skills-maintain.sidecar.json
└── plugins/
    ├── workflow/                             # 工程规则 Hook + worker 子 Agent + 只读 Codex Reviewer + 防早停
    │   ├── plugin.json
    │   ├── hooks.json
    │   ├── mcp_config.json
    │   ├── agents/worker.md
    │   ├── prompts/workflow_rules.md
    │   ├── hooks/
    │   │   ├── inject_workflow.py
    │   │   └── stop_unfinished_steps.py
    │   └── mcp/
    │       ├── reviewer_server.py
    │       └── reviewer_prompt.md
    ├── memory/                               # 项目记忆注入 + Auto-Learn + 离线整理与技能治理
    │   ├── plugin.json
    │   ├── hooks.json
    │   ├── mcp_config.json
    │   ├── hooks/
    │   │   ├── common.py
    │   │   ├── session_start.py
    │   │   └── stop_autolearn.py
    │   ├── mcp/memory_server.py
    │   └── skills/
    │       ├── memory-consolidate/
    │       │   ├── SKILL.md
    │       │   └── scripts/prepare_consolidation.py
    │       └── skills-maintain/
    │           └── SKILL.md
    ├── learned-skills/                       # Auto-Learn 自动技能隔离容器（空壳）
    │   ├── plugin.json
    │   └── skills/.gitkeep
    └── runtime/                              # 常驻 Py/JS Eval + Chrome Relay + 原生桌面控制运行时
        ├── plugin.json
        ├── hooks.json
        ├── mcp_config.json
        ├── package.json
        ├── rules/AGENTS.md
        ├── hooks/lifecycle.py
        ├── src/                              # MCP Server、Session Router、Eval/Browser/Computer 运行时
        ├── browser-relay-extension/          # 独立打包的 MV3 Chrome Relay 扩展
        └── native/                           # 独立剥离的 Rust N-API 桌面原生扩展
```

---

## 七、开源协议与上游致谢

- 本项目基于 **[MIT License](./LICENSE)** 开源。
- `plugins/runtime` 参考并适配了 **[oh-my-pi](https://github.com/can1357/oh-my-pi)**（MIT License），当前上游基线为 commit **`1daee4116c708ae4ec8e2e3669de139a9489adb8`**（`v19.4.1-829-g1daee4116c`，`2026-12-03`）。详细基线信息与本地定制差异见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。
