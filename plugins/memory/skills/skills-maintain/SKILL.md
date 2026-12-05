---
name: skills-maintain
description: "Audit and maintain ~/.agents/skills and workspace .agents/skills: measure description cost, merge fragmented clusters, clean dead shells, and keep global skills lean."
---

# Antigravity 技能库治理（Skill Management）

技能目录就是普通目录，上下文成本与路由风险都来自「条数」：system prompt 只注入 `name + description`，正文按需读取。**收敛靠减少条目（合并/清理），而不是删减正文细节。**

## 何时用

- 技能数膨胀、自动生成的 skill 碎片化、或想降低 description 索引占用。
- 定期巡检并整理 `~/.agents/skills`（全局）以及各工作区 `.agents/skills`。
- 清理缺 `SKILL.md` 的死壳目录或已退役项目的技能。
- 安装第三方技能包前，审计是否与现有技能触发词撞车。

## 核心判据与边界

1. **托管标记即唯一边界（无例外清单）**：
   - 全局通用技能位于 `~/.agents/skills`，项目/工作区专属技能位于 `<workspace>/.agents/skills`（通过 `~/.gemini/memory/projects/*/meta.json` 自动发现，不写死任何本地目录）。
   - **仅管理 `SKILL.md` frontmatter 中含 `metadata.managed-by: oh-my-antigravity` 的技能**；无此标记的技能（手写技能、第三方技能包、开源仓上游 tracked 技能）一律跳过，绝不修改或删除。
   - 合并重写后的新 `SKILL.md` 必须保留 `metadata:\n  managed-by: oh-my-antigravity`。
2. **Prompt 成本口径**：成本 ≈ `条数 × (name + description)`。正文不进入常驻上下文，不要用 `du` 体积判断删除收益。
3. **直接合并整理，不打 tarball 备份**：合并后直接删除被合并的原成员目录；不留 `archive/` 或 `references/` 第二份真相，避免正文漂移和悬空引用。
4. **判「死项目」严禁只看顶层目录名**：例如子项目 `foo` 可能嵌套在 `~/Developer/org/foo` 下而非顶层目录。必须从技能正文抽取真实绝对路径逐个 `test -e` 核验，确认全部失效后再清理。

## 流程

### 1. 盘点与测量（UTF-8 安全）

用 Python（`errors="replace"`）一次盘点全局 `~/.agents/skills` 与所有活跃工作区的 `.agents/skills`（全部从 `~/.gemini/memory/projects/*/meta.json` 自动发现），按 `managed-by: oh-my-antigravity` 区分托管技能与非托管技能，并统计描述近似 token（`chars / 3.6`）、前缀分布及空壳目录：

```bash
python3 - <<'EOF'
import json, re
from pathlib import Path
from collections import Counter

MANAGED_RE = re.compile(r"^\s*managed-by:\s*['\"]?oh-my-antigravity['\"]?\s*$", re.MULTILINE)
roots = [("global", Path.home() / ".agents/skills")]
seen = {roots[0][1].resolve()}

proj_mem = Path.home() / ".gemini/memory/projects"
if proj_mem.is_dir():
    for d in sorted(proj_mem.iterdir()):
        mf = d / "meta.json"
        if not mf.is_file():
            continue
        try:
            ws = json.loads(mf.read_text(encoding="utf-8")).get("workspace")
        except Exception:
            continue
        if isinstance(ws, str) and ws:
            sd = Path(ws).expanduser() / ".agents/skills"
            if sd.is_dir() and sd.resolve() not in seen:
                seen.add(sd.resolve())
                roots.append((d.name, sd))

for label, root in roots:
    if not root.is_dir():
        continue
    managed = unmanaged = chars = 0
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
        fm = txt.split("---", 2)[1] if txt.lstrip().startswith("---\n") and txt.count("---") >= 2 else ""
        is_managed = bool(MANAGED_RE.search(fm))
        m = re.search(r"^description:\s*(.+)$", fm, re.MULTILINE)
        desc = m.group(1).strip() if m else ""
        chars += len(d.name) + len(desc) + 20
        if is_managed:
            managed += 1
            prefixes[d.name.split("-")[0]] += 1
        else:
            unmanaged += 1
    print(f"[{label}] managed={managed}, unmanaged={unmanaged}, total_chars={chars} (~{round(chars/3.6)} tokens), shells={shells}")
    if managed >= 6:
        print("  managed top prefixes:", prefixes.most_common(8))
EOF
```

### 2. 直接合并同主题簇

1. 逐篇读完待合并成员的 `SKILL.md` 原文，确认判据、步骤与陷阱无遗漏。
2. **避开自引用陷阱**：若目标簇名本身是被合并成员之一，先把新内容写入临时目录或先写出内容再替换，避免原地移动目录报自引用错。
3. 重写为单一自洽的 `<cluster>/SKILL.md`：
   - frontmatter 保留 `name`（必须等于目录名）、`description`（≤ 120 字符，触发词具体、与其他技能区分明确）和 `metadata:\n  managed-by: oh-my-antigravity`；
   - 正文按「何时用 / 核心判据 / 流程 / 陷阱 / 验证」组织，重复命令只写一次。
4. **覆盖度校验**：检查 `len(new_body) / sum(old_bodies) >= 0.5`，过低说明压缩过狠，先补回步骤和边界条件再删旧目录。
5. 若被合并成员包含 `scripts/` 等辅助文件，一并搬入 `<cluster>/scripts/` 并更新正文中的相对路径。
6. 删除已被合并的原成员目录。

### 3. 清理空壳与退役项目技能

- 缺 `SKILL.md` 的空壳目录直接删除。
- 疑似退役项目的技能：从正文抽绝对路径逐个 `test -e` 核验，并全局 `grep -rl` 检查是否有其他技能引用。
- **无人值守定期运行时（仅操作含 `managed-by: oh-my-antigravity` 的技能）**：
  - **全局 `~/.agents/skills`**：清理空壳目录；合并明显重复/碎片化的托管簇；若托管技能实际属于某个本地项目，存在则迁入 `<repo>/.agents/skills/`，若引用的本地路径均已失效且无交叉引用则删除。
  - **项目级 `<workspace>/.agents/skills`**（通过 `manage_skill(scope="project", cwd=<workspace>)` 或目录操作）：清理空壳目录；对单工作区内托管技能条数较多（如 `>= 8` 条）且存在明显重复/碎片化的同主题簇直接合并（满足覆盖度 `>= 0.5` 且保留 `scripts/`）；清理已过时的一次性排障笔记。

### 4. 第三方技能包审计（手动场景）

1. 静默浅克隆取证：`git clone --depth 1 -q <url> /tmp/repo && find /tmp/repo -name SKILL.md`。
2. 逐条比对新包与本地已有 `description` 的触发词，避免路由撞车。
3. 按四档给出判定：**正面冲突**（同类交付物二选一）/ **交付物重叠但方法不同** / **净增量** / **互补**，输出最小安装集与需调整的 `description`。

### 5. 验证

1. 校验本次触及的全局 `~/.agents/skills` 与各项目 `<workspace>/.agents/skills` 下每个顶层目录：`name == 目录名`、`description` 非空、无嵌套 `SKILL.md`。
