---
name: skills-maintain
description: "Audit and maintain learned-skills: measure description cost, directly merge fragmented clusters without backups, clean dead shells, and check third-party packs."
---

# Antigravity 技能库治理（Skill Management）

技能目录就是普通目录，上下文成本与路由风险都来自「条数」：system prompt 只注入 `name + description`，正文按需读取。**收敛靠减少条目（合并/清理），而不是删减正文细节。**

## 何时用

- 技能数膨胀、自动生成的 skill 碎片化、或想降低 description 索引占用。
- 定期巡检并整理 `~/.gemini/config/plugins/learned-skills/skills`。
- 清理缺 `SKILL.md` 的死壳目录或已退役项目的技能。
- 安装第三方技能包前，审计是否与现有技能触发词撞车。

## 核心判据与边界

1. **双集合隔离**：
   - 手写/第三方技能位于 `~/.agents/skills`、`~/.gemini/config/skills` 及其他插件；
   - 自动托管技能仅位于 `~/.gemini/config/plugins/learned-skills/skills`。
   - **只整理 `learned-skills`，绝不修改或删除用户手写/第三方技能。**
2. **Prompt 成本口径**：成本 ≈ `条数 × (name + description)`。正文不进入常驻上下文，不要用 `du` 体积判断删除收益。
3. **直接合并整理，不打 tarball 备份**：合并后直接删除被合并的原成员目录；不留 `archive/` 或 `references/` 第二份真相，避免正文漂移和悬空引用。
4. **判「死项目」严禁只看顶层目录名**：例如子项目 `foo` 可能嵌套在 `~/Developer/org/foo` 下而非顶层目录。必须从技能正文抽取真实绝对路径逐个 `test -e` 核验，确认全部失效后再清理。

## 流程

### 1. 盘点与测量（UTF-8 安全）

用 Python（`errors="replace"`）统计 `learned-skills` 与 `~/.agents/skills` 的条数、description 总字符/近似 token（`chars / 3.6`）、前缀分布及缺 `SKILL.md` 的空壳目录：

```bash
python3 - <<'EOF'
import re
from pathlib import Path
from collections import Counter

for label, root in [
    ("learned-skills", Path.home() / ".gemini/config/plugins/learned-skills/skills"),
    ("user-agents", Path.home() / ".agents/skills"),
]:
    if not root.is_dir():
        continue
    total = chars = 0
    shells = []
    prefixes = Counter()
    for d in sorted(root.iterdir()):
        if not d.is_dir():
            continue
        sm = d / "SKILL.md"
        if not sm.is_file():
            shells.append(d.name)
            continue
        txt = sm.read_text(encoding="utf-8", errors="replace")
        m = re.search(r"^description:\s*(.+)$", txt, re.MULTILINE)
        desc = m.group(1).strip() if m else ""
        total += 1
        chars += len(d.name) + len(desc) + 20
        prefixes[d.name.split("-")[0]] += 1
    print(f"[{label}] count={total}, raw_chars={chars} (~{round(chars/3.6)} tokens), shells={shells}")
    print("  top prefixes:", prefixes.most_common(12))
EOF
```

### 2. 直接合并同主题簇

1. 逐篇读完待合并成员的 `SKILL.md` 原文，确认判据、步骤与陷阱无遗漏。
2. **避开自引用陷阱**：若目标簇名本身是被合并成员之一，先把新内容写入临时目录或先写出内容再替换，避免原地移动目录报自引用错。
3. 重写为单一自洽的 `<cluster>/SKILL.md`：
   - frontmatter 仅保留 `name`（必须等于目录名）和 `description`（≤ 120 字符，触发词具体、与其他技能区分明确）；
   - 正文按「何时用 / 核心判据 / 流程 / 陷阱 / 验证」组织，重复命令只写一次。
4. **覆盖度校验**：检查 `len(new_body) / sum(old_bodies) >= 0.5`，过低说明压缩过狠，先补回步骤和边界条件再删旧目录。
5. 若被合并成员包含 `scripts/` 等辅助文件，一并搬入 `<cluster>/scripts/` 并更新正文中的相对路径。
6. 删除已被合并的原成员目录。

### 3. 清理空壳与退役项目技能

- 缺 `SKILL.md` 的空壳目录直接删除。
- 疑似退役项目的技能：从正文抽绝对路径逐个 `test -e` 核验，并全局 `grep -rl` 检查是否有其他技能引用。
- **无人值守定期运行时**：
  - 清理空壳目录；
  - 合并明显重复/碎片化的簇；
  - 若 `learned-skills` 中某个项目专属技能正文明确引用了本地项目路径（如 `~/Developer/...` 或 `/Users/.../Developer/...`），且**所有**引用的本地仓库路径均已 `test -e` 失败、且无其他技能交叉引用，可直接删除；
  - 绝不删除通用技能（未引用特定本地仓库路径），绝不触碰 `learned-skills` 之外的用户手写技能。

### 4. 第三方技能包审计（手动场景）

1. 静默浅克隆取证：`git clone --depth 1 -q <url> /tmp/repo && find /tmp/repo -name SKILL.md`。
2. 逐条比对新包与本地已有 `description` 的触发词，避免路由撞车。
3. 按四档给出判定：**正面冲突**（同类交付物二选一）/ **交付物重叠但方法不同** / **净增量** / **互补**，输出最小安装集与需调整的 `description`。

### 5. 验证

1. 校验 `learned-skills/skills` 下每个顶层目录：`name == 目录名`、`description` 非空、无嵌套 `SKILL.md`。
2. 可通过 Language Server `GetAllPlugins` RPC 确认 `learned-skills` 实际加载条数与目录数一致。
