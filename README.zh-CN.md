# Antigravity Workflow Plugins

[English](./README.md) | **简体中文**

一套面向 [Antigravity](https://antigravity.google) 的自建工程插件组合，包含 **工程工作流与独立只读 Reviewer (`workflow`)**、**跨会话记忆与自学习 (`memory`)**、**自动技能隔离容器 (`learned-skills`)** 以及 **常驻双语言 Eval + 真实 Chrome Relay + 原生桌面控制运行时 (`omp-runtime`)**。

> [!NOTE]
> 本仓库仅包含插件本体、安装脚本与定时任务模板，**不携带任何个人记忆数据 (`~/.gemini/memory`) 或已学习的技能 (`learned-skills/skills/*`)**，开箱即用、从零积累你自己的知识库。

---

## 一、这套插件能带来什么效果？

单个对话里的 Agent 往往有三个痛点：**容易顺着旧代码打补丁或漏测交付**、**换个会话就忘掉项目约定和踩过的坑**、**自动生成的技能越积越碎且污染手写技能**。这三个插件配合两个定时任务，形成一个完整的工程闭环：

```mermaid
flowchart LR
    A["新会话开始<br/>PreInvocation Hook"] -->|注入 summary / global / learned| B["主 Agent 执行任务<br/>workflow 工程规则"]
    B -->|设计评审 / 交付前门禁| C["独立只读 Codex Reviewer<br/>reviewer_start / batch / resume"]
    C -->|P0-P1 缺陷反馈| B
    B -->|尝试结束时| D["Stop Hook 1<br/>未完成清单防早停"]
    D -->|步骤全清后| E["Stop Hook 2<br/>Auto-Learn 自动捕获"]
    E -->|项目事实 / 约定| F["~/.gemini/memory/<br/>learned.md & global"]
    E -->|可复用流程 playbook| G["learned-skills 插件<br/>自动托管技能容器"]
    H["定时任务 1 (每日)<br/>Memory Consolidate"] -->|双阶段蒸馏 + 清理失效项目| F
    I["定时任务 2 (每周)<br/>Skills Maintain"] -->|测开销 + 合并碎片 + 清空壳| G
```

| 插件 | 核心能力 | 实际效果 |
| :--- | :--- | :--- |
| **`workflow`** | 工程规范规则 + 独立只读 Codex Reviewer MCP + 未完成步骤防早停 Hook | 让 Agent 遵循第一性原理开发与验证；重大改动前自动拉起独立只读的 Codex 进行设计/代码/排障审查；清单没做完时阻止提前停工。 |
| **`memory`** | 会话首轮记忆注入 + 回合末 Auto-Learn 捕获 + `learn`/`manage_skill` MCP + 维护技能 | 自动记住项目架构、环境坑点与个人偏好；复杂任务结束后自动提炼可复用的排障/运维 playbook；支持离线定期蒸馏与去噪。 |
| **`learned-skills`** | 自动托管技能的独立空壳插件 | 与你手写或安装的第三方技能（`~/.agents/skills` 等）物理隔离，避免自动生成的技能污染手写库，并可一键整体开关。 |
| **`omp-runtime`** | 常驻 JS/Py `eval` 内核 + Chrome Relay 扩展桥接 (`browser`) + 原生桌面控制 (`computer`) | 按对话保留内存变量的 JS/Python 脚本环境；免重启接管你已登录的真实 Chrome 标签页；后台不抢焦点操作原生桌面窗口、无障碍树（AX）与截图。 |

---

## 二、四大插件详解

### 1. `workflow`（Workflow & Reviewer）

- **工程规则 (`rules/AGENTS.md`)**
  - 强调第一性原理、核心路径简洁、先探针取证再重构、彻底切换不留兼容垫片、按最小充分成本验证。
  - 规范 Subagent 并发分片委派（主 Agent 把控设计与契约，子 Agent 按文件租约并行实现）与 Reviewer 门禁触发条件。
- **独立只读 Reviewer MCP (`mcp/reviewer_server.py` + `mcp/reviewer_prompt.md`)**
  - 零第三方依赖的 Python stdio MCP 服务器，暴露三个工具：`reviewer_start`、`reviewer_start_batch`（单次并发启动最多 6 个子系统/风险维度审查）、`reviewer_resume`（携带上下文复审修复结果）。
  - 通过 `codex exec -s read-only` 运行独立只读审查，强制关闭 Codex 宿主配置、记忆、插件与 hooks，并自动从 Antigravity `transcript.jsonl` 提取最近用户原始发言（`<user_history>`），防止主 Agent 总结偏差掩盖真实需求。
- **防早停守卫 (`hooks/stop_unfinished_steps.py`)**
  - 监听 `Stop` 事件：当 Agent 在 `fullyIdle=true`（无后台任务/子 Agent/定时器）状态下试图结束，但 `update_steps` 清单里仍有 `in_progress` 或 `pending` 项时，自动注入继续指令（同一用户回合最多提醒 2 次，避免死循环）。

### 2. `memory`（Memory & Auto-Learn）

- **会话首轮注入 (`hooks/session_start.py`)**
  - 监听 `PreInvocation` 事件：仅在顶层用户会话首轮触发，自动按 Git 根目录解析项目记忆目录（`~/.gemini/memory/projects/<project>/`），在约 5,000 tokens（18,000 字符）预算内依次注入 `memory_summary.md`（若无则截断 `MEMORY.md`）、全局 `global/MEMORY.md` 和倒序的 `learned.md`，同时记录会话元数据到 `state/sessions.jsonl`。
- **Auto-Learn 自动捕获 (`hooks/stop_autolearn.py`)**
  - 监听 `Stop` 事件：当单轮完成实质性工作（默认有效工具调用次数 `>= 5`、本轮未调用过 `learn`/`manage_skill`、且无未完成步骤）时，触发一次简短的捕获回合，由 Agent 自行判断是否有值得沉淀的长期信号；若无则直接回复 `No new memory.` 结束。
  - 支持环境变量微调：`AUTOLEARN_AUTO_CONTINUE=false` 可关闭自动捕获；`AUTOLEARN_MIN_TOOL_CALLS=5` 可调整触发阈值。
- **记忆与技能存储 MCP (`mcp/memory_server.py`)**
  - `learn`：向项目 `learned.md` 或全局 `MEMORY.md` 写入单行精炼条目（倒序排列、自动去重、正则脱敏私钥/API Key/Bearer Token、上限 100 条、原子写入）。
  - `manage_skill`：对 `learned-skills/skills/` 执行 `create` / `update` / `delete` / `list`，内置路径穿越防护、秘钥脱敏、64 KB 体积上限，并拒绝与用户手写技能重名。
- **内置维护技能**
  - `skills/memory-consolidate`：两阶段离线记忆蒸馏（提取单会话信号 → 合并进 `MEMORY.md` / `memory_summary.md` / `raw_memories.md`，自动清理 `/tmp` 或已删除目录的项目记忆，**绝不覆盖 `learned.md`**）。
  - `skills/skills-maintain`：审计 `learned-skills` 的 description 上下文开销、清理空壳及已退役项目专属技能、直接合并碎片化同主题技能簇（校验保留率 `>= 0.5`）。

### 3. `learned-skills`（Learned Skills）

- 仅包含 `plugin.json` 和一个空的 `skills/` 目录。
- 所有通过 `manage_skill` 自动生成的技能都会落盘到 `~/.gemini/config/plugins/learned-skills/skills/<skill-name>/SKILL.md`，Antigravity 会自动发现并加载它们。

### 4. `omp-runtime`（Eval, Browser Relay & Computer Use）

- **常驻双语言 `eval` 内核（`src/eval/`）**
  - 按 `conversationId` 隔离保留 **Bun Worker VM (`js`)** 与 **常驻 `asyncio` Python 内核 (`py`)**，支持跨调用保留内存变量、顶层 `await`、`%load`、`%pip install` / `%bun add`、`read`/`write` 以及原生多模态图片块回传。
  - 超长任务自动按 120s 切片返回 `job_id`，通过 `eval_wait` 续等，避开 Antigravity 3 分钟 MCP 调用超时。
- **`browser` Prelude（纯 Chrome Relay 扩展模式，`src/browser/` + `browser-relay-extension/`）**
  - 内置独立打包的 MV3 Chrome 扩展与 Native Messaging 桥接服务，免重启直接驱动你已登录的真实 Chrome 标签页（支持新建后台专属标签页、`omp` 标签组自动归集、`observe` / `ariaSnapshot`、CSS 像素截图对齐及 `tab.run` 批处理脚本）。常规无状态网页预览仍交由 Antigravity 内置 `browser` subagent 处理。
- **`computer` Prelude（原生桌面控制，`src/computer/` + `native/`）**
  - 独立剥离的 Rust N-API 原生扩展（`omp-desktop-natives`）：macOS 下集成 `ScreenCaptureKit` 截图、`SkyLight` 后台不抢焦点键鼠投递、`AXUIElement` 无障碍树（`[ref=eN]`）、按模型自动限幅防坐标漂移（Claude 系列自动限幅 `1280×896`）、物理 `Esc` 全局急停与防卡键守护进程。
- **生命周期 Hooks 协同（`hooks/lifecycle.py`）**
  - `PreInvocation` 与 `PreToolUse` 自动强制绑定会话 `conversationId`、`cwd`、`modelName`，并在新用户回合解除 `Esc` 急停锁；运行期任何抢占前台焦点或打开原生菜单的桌面操作均强制弹出系统确认框；`Stop` 在回合空闲时自动释放屏幕防休眠锁与桌面控制租约。

---

## 三、安装与配置

### 前置依赖

1. **Antigravity**（支持 `~/.gemini/config/plugins/` 插件与 `sidecars/` 定时自动化）。
2. **Python 3.9+**（所有 Hook 与基础 MCP 脚本均使用标准库，零第三方依赖）。
3. **Bun + Rust (`cargo`)**（仅编译安装 `omp-runtime` 需要；若机器未安装或传入 `--skip-omp-runtime`，安装脚本会自动跳过 `omp-runtime`，不影响其余插件）。
4. **Codex CLI**（仅 `workflow` 的 Reviewer MCP 需要）：确保已安装 `codex` 并完成登录认证（默认自动查找 `PATH`、`~/.local/bin/codex`、`/opt/homebrew/bin/codex`）。如果暂不使用 Reviewer，也可以先装好插件，需要时再配置。

### 快速安装

```bash
git clone https://github.com/faceair/antigravity-workflow.git
cd antigravity-workflow

# 安装全部插件（workflow / memory / learned-skills / omp-runtime）
./install.sh

# 同时部署 Chrome Relay 扩展并注册 Native Messaging Host（之后在 chrome://extensions 加载 ~/.gemini/omp-runtime/browser-relay/extension）
./install.sh --with-browser-relay

# 或者同时安装两个定时自动化任务模板（默认时区 Asia/Shanghai）
./install.sh --with-automations --tz Asia/Shanghai
```

安装完成后，三个插件会位于 `~/.gemini/config/plugins/` 下，Antigravity 会在下一轮对话自动加载，无需重启。你也可以在 Antigravity 的 **Customizations** 页面分别查看或开关 `workflow`、`memory`、`learned-skills`。

### 可选配置：自定义 Reviewer 模型或路径

编辑 `~/.gemini/config/plugins/workflow/mcp_config.json` 中的 `env` 字段即可调整模型、推理强度或指定 `codex` 路径：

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
> 请将 `REVIEWER_MODEL` 改为你本地 Codex CLI 实际支持的模型名称（例如 `gpt-5.4`、`o3` 或你自定义的模型别名）。如果不需要 Reviewer，可以直接删除 `plugins/workflow/mcp_config.json` 或在 MCP 设置中关闭 `workflow_reviewer`。

---

## 四、日常怎么使用？

安装启用后，绝大多数能力都是**无感自动运行**的：

1. **打开项目开始对话**：`memory` 会自动注入该项目历史摘要与踩坑记录，`workflow` 规则自动约束设计与验证方式。
2. **复杂任务与重构**：
   - 当你在权衡多个架构方案时，Agent（或你直接要求）可调用 `reviewer_start(mode="design")` 让独立的 Codex 从第一性原理挑战方案。
   - 多文件重构、核心逻辑或高风险改动交付前，Agent 会自动调用 `reviewer_start` / `reviewer_start_batch` 做只读审查，修复 `P0–P1` 缺陷后再调用 `reviewer_resume` 复审闭环。
   - 遇到卡住的疑难 Bug，可调用 `reviewer_start(mode="triage")` 做独立排障分诊。
3. **显式沉淀记忆或技能**：
   - 除了回合末自动触发的 Auto-Learn，你也可以随时直接告诉 Agent：
     - *"把这条构建命令的坑记到项目记忆里"* → 触发 `learn`（项目级）。
     - *"记住我全局偏好用中文回复、不自动 push"* → 触发 `learn(scope="global")`。
     - *"把刚才这套发布排查流程沉淀成一个 skill"* → 触发 `manage_skill`。
4. **手动触发整理**：
   - 随时可以在对话里说 *"运行 memory-consolidate 整理最近的会话记忆"* 或 *"运行 skills-maintain 审计一下 learned-skills"*。

---

## 五、如何建立自动化任务（Scheduled Automations）

为了让记忆不会越积越乱、已学习的技能不会无限膨胀，强烈建议在 Antigravity 中配置以下两个定时后台任务（Sidecar Schedule）：

| 任务名称 | 默认周期 | 作用 |
| :--- | :--- | :--- |
| **Memory Consolidate** | 每日 `03:00` | 扫描 `sessions.jsonl` 中尚未处理的新会话（跳过 1 小时内仍活跃的会话），双阶段蒸馏出项目级 `MEMORY.md` 和精简版 `memory_summary.md`；自动清理 `/tmp` 或本地目录已被删除的失效项目记忆；**绝不覆盖 `learned.md`**。 |
| **Skills Maintain** | 每周日 `04:00` | 统计 `learned-skills` 的条数与 description token 占用，清理缺 `SKILL.md` 的空壳目录，清理所引用本地仓库路径均已不存在的退役项目技能，并将碎片化同主题技能簇直接合并收敛；**绝不触碰用户手写技能**。 |

### 方式 A：使用脚本一键生成模板（推荐）

1. 运行安装脚本并加上 `--with-automations`（可用 `--tz` 指定你的 IANA 时区，如 `Asia/Shanghai`、`America/New_York`）：

   ```bash
   ./install.sh --with-automations --tz Asia/Shanghai
   ```

   脚本会将 [automations/memory-consolidate.sidecar.json](./automations/memory-consolidate.sidecar.json) 和 [automations/skills-maintain.sidecar.json](./automations/skills-maintain.sidecar.json) 中的占位符替换为你的真实 `$HOME`、`python3` 路径和时区，写入：
   - `~/.gemini/config/sidecars/memory-consolidate/sidecar.json`
   - `~/.gemini/config/sidecars/skills-maintain/sidecar.json`

2. 打开 Antigravity 的 **Automations** 面板，找到 **`Memory Consolidate`** 和 **`Skills Maintain`**，检查其最小权限声明（`agent_permissions.access_grants`）后手动开启开关即可。

> [!TIP]
> 如果想为后台定时任务指定较轻量的模型（节省额度），可以在对应 `sidecar.json` 的 `"args"` 中 `"new-conversation"` 后面追加 `"--model=<model-name>"`。

### 方式 B：在 Antigravity 中用 `/automation` 交互式创建

如果你更希望通过对话引导创建、自定义运行时间或让 Agent 先试跑一次验证权限，直接在 Antigravity 中输入 `/automation`，按提示分别创建两个任务即可：

1. **Memory Consolidate**（建议每日凌晨 3:00）：
   - 任务指令参考：
     > 读取并执行 `~/.gemini/config/plugins/memory/skills/memory-consolidate/SKILL.md`。先运行 `python3 ~/.gemini/config/plugins/memory/skills/memory-consolidate/scripts/prepare_consolidation.py --min-idle-hours 1 --prune-missing` 清理失效/临时项目记忆并收集待整理会话；若无待处理会话则简要汇报并停止；否则完成 Phase 1 和 Phase 2，更新各受影响项目的 `MEMORY.md`、`memory_summary.md`、`raw_memories.md`（脱敏秘钥，绝不覆盖 `learned.md`），最后执行 `--mark-done <maxMtime>` 推进水位。
2. **Skills Maintain**（建议每周日凌晨 4:00）：
   - 任务指令参考：
     > 读取并执行 `~/.gemini/config/plugins/memory/skills/skills-maintain/SKILL.md`，巡检并维护 `~/.gemini/config/plugins/learned-skills/skills`（不打 tarball 备份，绝不修改用户手写技能）。测量 description 开销、删除空壳目录、清理引用的本地仓库路径全部不存在的项目专属技能（保留通用技能）、直接合并明显碎片化的同主题簇（校验 `body_bytes/source_bytes >= 0.5` 并保留 `scripts/`），校验 frontmatter 完整性并输出简短摘要。

创建完成后，同样在 **Automations** 面板中开启对应任务。

---

## 六、仓库结构

```text
.
├── README.md                                 # 英文文档
├── README.zh-CN.md                           # 中文文档
├── install.sh                                # 一键安装脚本（支持 --with-automations）
├── automations/                              # Antigravity 定时自动化任务模板
│   ├── memory-consolidate.sidecar.json
│   └── skills-maintain.sidecar.json
└── plugins/
    ├── workflow/                             # 工程工作流规则 + 只读 Codex Reviewer MCP + 防早停 Hook
    │   ├── plugin.json
    │   ├── hooks.json
    │   ├── mcp_config.json
    │   ├── rules/AGENTS.md
    │   ├── hooks/stop_unfinished_steps.py
    │   └── mcp/
    │       ├── reviewer_server.py
    │       └── reviewer_prompt.md
    ├── memory/                               # 项目记忆注入 + Auto-Learn + 离线整理与技能治理
    │   ├── plugin.json
    │   ├── hooks.json
    │   ├── mcp_config.json
    │   ├── rules/AGENTS.md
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
    └── omp-runtime/                          # 常驻 JS/Py Eval + Chrome Relay + 原生桌面控制运行时
        ├── plugin.json
        ├── hooks.json
        ├── mcp_config.json
        ├── rules/AGENTS.md
        ├── hooks/lifecycle.py
        ├── src/                              # MCP Server、Session Router、Eval/Browser/Computer 运行时
        ├── browser-relay-extension/          # 独立打包的 MV3 Chrome Relay 扩展
        └── native/                           # 独立剥离的 Rust N-API 桌面原生扩展
```
