---
name: rondo-sync
description: Use when synchronizing Multica workspace assets — Skill、Agent、Squad、Project、Autopilot、MCP、workspace 仓库注册表、Project 仓库 Resource、Project Resource label — into the winning-* workspaces that the admin user belongs to, or into explicitly named workspaces. 触发词：同步 workspace、同步 agent 和 skill、把 skill 同步到 workspace、Multica 同步、provision workspace、设置 Project Resource label、补齐 Project 仓库资源、配置 Keeper、维护 RONDO_RUNTIME_POLICY、调整 Agent 主备 Runtime。
metadata:
  author: winning\li_lei
  version: 1.13.0
---

# Multica Workspace Sync

把仓内 `workspace-config/provisioning.json` 声明、由 `skills/` `agents/` `squads/` `mcps/` 承载的 Multica 资产供给到目标 workspace，并回读校验同步结果。

## 何时使用

- 需要把仓内 Skill / Agent / Squad / Project / Autopilot 同步到 admin 所属的 `winning-*` workspace。
- 需要把上述资产同步到个别指定 workspace。
- 需要确认某 workspace 的 Skill 文件与 Agent 绑定是否与仓内一致。
- 需要为 workspace 的 Agent 补齐 TFS 环境变量（TFS_URL / TFS_COLLECTION / TFS_PAT）。
- 需要按工作区分组补齐 WxP 构建和部署参数，独立核对各工作区的会话。
- 需要为指定 workspace 的 Keeper 查询、配置或调整 `RONDO_RUNTIME_POLICY`（见「Keeper 主备 Runtime 策略维护」，独立操作，不运行全量同步）。
- 需要为 workspace 供给 workspace 级仓库注册表（`multica repo add`，只增不维护）。
- 需要按 `provisioning.json` 的 `project.resources[].label` 对齐当前 Project 中仓库 Resource 的 label。
- 需要按 `provisioning.json` 的 `project.resources` 为 Project 补齐仓库 Resource（只增不删）。
- 需要回读校验一批 workspace 的 MCP / 仓库注册表 / Project / Project Resource label / Agent / Skill / Squad / Autopilot / runtime 绑定是否与 manifest 一致（`check_workspaces.py`，只读）。

不适用：修改仓内 Skill 内容本身（改 `skills/` 后再走本流程）、Issue 派发与交付流程（在 Multica 内由 Squad 与 Skill 负责）、业务子仓开发。

## 目标 workspace 的确定

默认目标 = **成员包含 admin、且 slug 以 `winning-` 开头的全部 workspace**。发现方式：

1. `multica workspace list` 取全部可见 workspace；
2. 按 slug 前缀筛选；
3. 逐个 `multica workspace member list`，命中成员 name 或 email 为 admin 的即为目标。

目标清单与成员角色以本次 CLI 查询为准，不沿用历史 workspace 数量。

指定 workspace 名称、成员或前缀时按参数覆盖：

| 参数 | 默认 | 用途 |
| --- | --- | --- |
| 位置参数 | 空 | 显式给出 workspace 名称，覆盖自动发现 |
| `--member` | `admin` | 按成员名或邮箱筛选；也可传 `ydx` 等同事账号 |
| `--prefix` | `winning-` | slug 前缀筛选；传空字符串关闭 |

## 前置条件

| 条件 | 不满足时 |
| --- | --- |
| `multica` CLI 已安装并 `multica login` | 停止，提示先登录 |
| 本机有 `npm`，且 `<repo>/rondo/package.json` 存在 | 同步脚本默认先打包并全局安装 rondo（见「执行」步骤 0）；缺失或失败会在写平台前停止 |
| Python ≥ 3.7 且当前解释器已安装 PyYAML | Windows 通常用 `python -m pip install PyYAML`，Linux 通常用 `python3 -m pip install PyYAML`；Rondo 复用启动同步脚本的解释器 |
| 目标 workspace 已存在且有 runtime | runtime 是 workspace 级对象，需先在该 workspace 启动 daemon 注册 |
| manifest 含 `mcp_servers` 时：当前账号在目标 workspace 为 owner/admin，或可按下文临时提权 | member 角色会在 MCP 供给处失败，见「MCP 供给权限」 |

## 执行

本 Skill 随仓分发在 `.claude/skills/rondo-sync/`。在 Windows 的 PowerShell 中，从仓库根目录执行：

```powershell
python .claude/skills/rondo-sync/scripts/sync_workspace.py
```

Linux 上将本页命令中的 `python` 替换为 `python3`。Skill 正文和附属文件使用 UTF-8 保存，同步时统一为无 BOM、LF 换行的文本。

同步默认以 **打包 → 全局安装 → 安装 OpenSpec Schema → 清理 shim** 开始，确保各 workspace 的 Agent 使用最新的全局 `rondo` 与全局 Schema：在 `rondo/` 执行 `npm pack --silent` 与 `npm install -g <tarball>`，执行 `rondo openspec install-schema`（把随包分发的 Schema 安装到用户全局目录），再用 `npm prefix -g` 定位全局目录并删除 `rondo.ps1`（仅 Windows，文件不存在则跳过；非 Windows 不执行删除）。前置步骤失败会在写平台前整体停止；`--dry-run` 只打印计划，不打包、不安装、不删除。脚本自身执行 provision / sync 时仍优先使用本仓 `rondo/dist/index.js`（打包经 `prepack` 会重新构建）。

仓库路径只在本次运行中确定，不要求用户配置全局变量：

1. 用户提供路径时，用 `--repo-root <仓库根目录>`；否则先从当前目录上溯，再尝试脚本目录上溯，以 `workspace-config/provisioning.json` 为标记。
2. 无法定位时，**询问用户仓库根目录路径**，收到后通过 `--repo-root` 传入；不要要求用户设置 `MULTICA_REPO_ROOT`。
3. 输入路径无效时提示重新输入，不回落到其他仓库。调用 Rondo 时以选定仓库为工作目录，并屏蔽子进程继承的旧 `MULTICA_REPO_ROOT`，不修改用户的环境变量。

显式输入路径的示例（也适用于 check / 仓库注册表脚本）：

```powershell
python .claude/skills/rondo-sync/scripts/sync_workspace.py winning-lfw --repo-root "D:/ai-project/winning-platform-rondo" --dry-run
```

常用参数：

| 参数 | 用途 |
| --- | --- |
| `--repo-root <路径>` | 本次使用的仓库根目录；路径未知时先询问用户 |
| `--member <name/email>` | 改用其他成员筛选 workspace |
| `--prefix <前缀>` | 改用其他 slug 前缀 |
| `--runtime-id <uuid>` | 固定 runtime；缺省时沿用该 workspace 既有 Agent 的绑定，无既有绑定时在在线 runtime 中随机取一个 |
| `--disable-runtime-skills <auto\|always\|never>` | 禁用 runtime 继承 Skill 的策略，默认 `auto`（对所有绑定 workspace 内 runtime 的 Agent 执行，含同事机器） |
| `--discovery-timeout <秒>` | runtime skill 发现超时，默认 120 秒 |
| `--skip-workflow` | （默认开启）provision 跳过 workflow 检查与状态供给；97 服务端无 workflow API，必须保持跳过 |
| `--with-workflow` | 恢复 workflow 检查与状态供给；仅在服务端支持 workflow API 时使用 |
| `--skip-tfs-env` | 跳过默认的 Agent TFS 环境变量补齐步骤 |
| `--skip-wxp-env` | 独立跳过 WxP 环境变量补齐 |
| `--skip-repos` | 跳过默认的 workspace 仓库注册表供给步骤 |
| `--skip-project-resources` | 跳过默认的 Project 仓库 Resource 补齐步骤 |
| `--skip-resource-labels` | 跳过默认的 Project Resource label 对齐步骤 |
| `--dry-run` | 只预演，不打包/安装、不写平台与仓内 overlay |

执行同步前先完成一次全局前置步骤（面向所有 workspace，失败则整体停止）：

0. **打包、全局安装 rondo 与安装 OpenSpec Schema** — 在 `rondo/` 执行 `npm pack --silent` 与 `npm install -g <tarball>`，执行 `rondo openspec install-schema` 把随包分发的 Schema 安装到用户全局目录，并通过 `npm prefix -g` 定位全局目录、删除 `rondo.ps1`（仅 Windows）。

每个 workspace 依次执行下列步骤，任一步失败即停止该 workspace 并计入失败数，其余 workspace 继续：

1. **provision**（`rondo workspace provision`，默认带 `--skip-workflow`）— 供给 Skill / Agent / Squad / Project / Autopilot 对象，并把解析到的对象 ID 写入 `workspace-config/workspaces/<name>.json` overlay。Rondo 按 workspace slug 在内存中合并分组 Project / MCP 配置，不改写共享 manifest。TFS Sync Agent 缺少 `RONDO_PROJECT_TITLE` 时按分组 `project.title` 补齐，已有值（含空字符串）及其他环境变量保留。
2. **sync**（`rondo workspace sync-skills`）— 按 Workspace overlay 渲染 TFS 同步配置，upsert Skill 文件并逐文件回读校验。`auto-dev/templates/products.yaml` 是各 workspace 自行维护的真实产品配置，不参与仓内镜像删除，远端必须保留。
3. **绑定 Agent runtime**（仅当显式传入 `--runtime-id`）— provision 只在**新建** Agent 时使用 `--runtime-id`，已存在的 Agent 保留原 runtime；显式指定 runtime 时额外改绑其他 Agent，Keeper 保留固定服务器 Runtime。
4. **禁用 runtime skills** — 关闭 Agent 从 runtime 继承的本地 Skill，避免与仓内 Skill 重复暴露；覆盖所有绑定 workspace 内 runtime 的 Agent（含同事机器），先预览再落盘。是否执行见下节。
5. **补齐 Agent TFS 环境变量**（`provision_agent_tfs_env.py`）— 为需要使用 TFS 的 Agent 补齐 `TFS_URL` / `TFS_COLLECTION` / `TFS_PAT`，只增不改；manifest 中 `tfs_env: false` 的 Agent（Keeper）整段跳过 TFS 写入，改为只处理其 `runtime_policy_key`：平台已有策略不覆盖；缺失时以 workspace overlay 的 `runtime_policy` 作为首次写入来源并校验主备 Runtime，overlay 也为空则输出 `[WARN]` 提示由用户逐个提供。规则见下节。`--dry-run` 会透传给该步骤；`--skip-tfs-env` 可整体跳过。
6. **补齐 Agent WxP 环境变量**（`provision_agent_wxp_env.py`）— 仅处理登记过的工作区与声明 `wxp_env: true` 的 Agent，透传 `--dry-run`，不受 TFS 开关影响。
7. **供给 workspace 仓库注册表**（`provision_workspace_repos.py`）— 按 manifest 的 `workspace_repos` 段执行 `multica repo add`，只增不维护；`--dry-run` 会透传；`--skip-repos` 可整体跳过。
8. **补齐 Project 仓库 Resource**（`provision_project_resources.py`）— 按 manifest 的 `project.resources`（分组 `project` 覆盖顶层，显式 `[]` 表示该组不挂）为目标 Project 补齐缺失的 `github_repo` Resource，只增不删、不改 ref/分支/label/position，写入后回读；`--dry-run` 会透传；`--skip-project-resources` 可整体跳过。
9. **对齐 Project Resource label**（`provision_project_resource_labels.py`）— 按 manifest 的 `project.resources[].label`（分组 `project` 覆盖顶层）设置目标 Project 中匹配仓库的 `github_repo` Resource；全量对齐、写入后回读；`--dry-run` 会透传；`--skip-resource-labels` 可整体跳过。

同步不再设置 `RONDO_WORKSPACE_PATH` 和 `RONDO_WORKSPACE_BRANCH`，也不主动删除 Agent 已有的这两个配置。

## Keeper 主备 Runtime 策略维护

按需独立执行，不运行全量同步，不打包 Rondo，不触发 Agent Run。全量同步与 `check_workspaces.py` 会校验 `RONDO_RUNTIME_POLICY`：平台已有策略一律保留；首次缺失时从 `workspace-config/workspaces/<name>.json` 的 `runtime_policy` 段写入，该段也为空则只输出 `[WARN]`。主备 Runtime 由用户逐个提供后存入 overlay，Claude 不代为选择。模板及配置说明见 [config/runtime-policy.json.example](config/runtime-policy.json.example) 与 [config/runtime-policy.md](config/runtime-policy.md)。

1. **定位目标**：使用用户明确指定的 workspace；未指定时询问，不使用全量默认目标。用 `multica workspace list --output json` 核实唯一 workspace ID，再执行：

   ```bash
   multica agent list --workspace-id <workspace-id> --output json
   multica runtime list --workspace-id <workspace-id> --output json
   ```

   精确匹配唯一 Keeper 与待维护 Agent Name，按用户指定的主备设备或 Runtime ID 匹配真实 Runtime。缺失、重名或存在歧义时报告并询问，不猜测。
2. **读取现状**：执行 `multica agent env get <keeper-id> --workspace-id <workspace-id> --output json`，获取完整 `custom_env`。当前 CLI 如默认脱敏，使用其原生 `--show-values` 读取实际值（先检查命令 help）；不得在回复或日志中展示其他环境变量值。若无法获得安全的完整配置则停止写入。解析已有 `RONDO_RUNTIME_POLICY` 字符串；首次配置才参考模板，不能用模板覆盖已有策略；非法 JSON 先确认修正内容。
3. **维护 JSON**：按用户要求新增、修改或删除对应 Agent 的 JSON 节点，其他节点保持不变。确认两个不同的 Runtime ID 属于目标 workspace；Provider 可不同，不要求一致。不配置 Keeper。列出本次拟变更的 Agent 与主备 Runtime；查询或预览请求不写入。策略不完整或用户未明确主备选择时，只给出候选，不代选。
4. **写入环境变量**：明确要求保存或修改时，重新读取当前完整 `custom_env`，仅将 `RONDO_RUNTIME_POLICY` 替换为新策略的 JSON 字符串（其余键和值原样保留），将合并后的完整环境变量 JSON 通过 UTF-8 stdin 传给：

   ```bash
   multica agent env set <keeper-id> --workspace-id <workspace-id> --custom-env-stdin --output json
   ```

   不将凭据作为命令行参数，不打印完整环境变量；只有主备 Runtime ID 允许写入 workspace overlay，完整 `custom_env` 与凭据不入仓。若读取后发现策略已发生并发修改，重新核对本次变更，不覆盖他人的修改。权限不足时由 Agent Owner 或 Workspace Owner/Admin 处理，不绕过原生授权。
5. **回读确认**：再次执行 env get（按需使用 --show-values），解析策略 JSON，核对本次目标配置以及其他环境变量未被改写；仅报告 workspace、Agent 主备变更及验证结果，不输出凭据。不一致则报告未确认，不盲目重试。

首次启用 Keeper 时，由管理员完成固定服务器绑定、Max Concurrent Tasks=1 及 [黑灯计划](../../../02-multica-delivery-lifecycle-design.md#runtime-reconcile) 要求的 PoC，再启用 Autopilot Trigger。维护策略本身不改绑任何 Agent，不触发 Run，不创建或启用 Trigger；后续 Keeper Run 按新策略协调。普通 rondo-sync 供给不主动覆盖 `RONDO_RUNTIME_POLICY`。

### workspace overlay 中的首次策略

首次配置时由用户逐个给出受管 Agent 的 primary / fallback Runtime ID，按 [config/runtime-policy.json.example](config/runtime-policy.json.example) 的 JSON 结构写入 `workspace-config/workspaces/<name>.json` 的 `runtime_policy` 段（示例）：

```json
"runtime_policy": {
  "Engineer": {
    "primary_runtime_id": "<本机 Runtime UUID>",
    "primary_runtime_name": "Claude (lileipc)",
    "fallback_runtime_id": "<服务器 Runtime UUID>",
    "fallback_runtime_name": "Claude (vayne)"
  }
}
```

同步时仅当平台 `RONDO_RUNTIME_POLICY` 缺失才用该段写入并回读；写入前校验每个 ID 属于目标 workspace 且主备不同（Provider 可不同），附带的 `*_runtime_name` 与 ID 对应，Keeper 自身不纳入策略。平台已有策略永远不覆盖；后续调整走上面的 Keeper 策略维护流程，并同步更新 overlay 作为本地记录。overlay 无 `runtime_policy` 时只输出 `[WARN]`，不猜主备。

## workspace 分组

`provisioning.json` 的 `workspace_groups` 段按 workspace slug 分组，决定各组的**默认 Project** 与**仓库注册表**：

- `df`：winning-lilei / lnn / lbs / ydx / dengkai / dangbo / lfw / lwm / lintao。Project `winning-platform-monorepo`，仓库为同名 monorepo（分支 main）。df 即顶层默认值，组内不再重复声明。
- `bi`：winning-heyan / zqa / hxg / wangyue / lyf5。组内覆盖 Project `winning-base-winex-bi-monorepo` 与同名仓库（分支 main）。
- 未分组 workspace 的 Project 和仓库注册表回落顶层默认（df）。WxP 部署参数仅适用于明确登记的分组。

生效机制：

- **Project**：Rondo provision 以 `--slug`（未传时用 `--workspace`）匹配分组，将组 `project` 覆盖到顶层默认；未覆盖的 `workspace_branch` 等字段继续继承。共享 manifest 全程不改写。旧版遗留的 `provisioning.json.group-swap.bak` 在正式同步启动时恢复；`--dry-run` 遇到该备份会停止并提示先恢复，保持零写入。
- **MCP**：组 `mcp_servers` 替换顶层清单，组条目的 `connection_file` 替换模板默认连接引用；显式 workspace overlay 的连接引用优先级最高。连接仍从 `mcps/connections/*.local.json` 读取，工具白名单与批准策略仍由共享模板决定。
- **仓库注册表**：`provision_workspace_repos.py` 按 slug 解析分组，组的 `workspace_repos` 覆盖顶层默认，只增不维护。

## workspace 仓库注册表供给

主同步流水线的默认步骤（每个 workspace 最后执行）；也可单独按需执行：

```bash
python .claude/skills/rondo-sync/scripts/provision_workspace_repos.py [workspace] [--dry-run]
# 默认目标 winning-admin
```

规则：

- **只增不维护**：URL 已存在于 workspace 仓库注册表（`multica repo list`）时视为已配置，一律保留原描述不更新、不改动；仅补注册表中不存在的 URL。纠错场景先 `multica repo remove` 再重跑本步骤。
- **声明来源**：`workspace-config/provisioning.json` 的 `workspace_repos` 段（顶层默认，即 df 组）与 `workspace_groups.<组>.workspace_repos`（组覆盖，如 bi）；两者都缺或为空则整步跳过，向后兼容。
- 命令通过 `MULTICA_WORKSPACE_ID` 定向目标 workspace，不改动 CLI 默认工作区。
- 写入后回读 `multica repo list` 校验 URL 已进入注册表。
- **`multica repo add` 与 `workspace mcp add` 同为 owner/admin 级操作**：同事 workspace 里 admin 只有 member 角色时会被 403（`You do not have permission...`），处置方式与「MCP 供给权限」节相同（owner 本人执行，或临时提权后立即还原）。

## Project 仓库 Resource 供给

主同步流水线在「仓库注册表」之后、「label 对齐」之前执行；也可单独按需执行：

```bash
python .claude/skills/rondo-sync/scripts/provision_project_resources.py winning-lilei
python .claude/skills/rondo-sync/scripts/provision_project_resources.py winning-lilei --dry-run
# 默认目标 winning-admin
```

规则：

- **声明来源**：`provisioning.json` 的 `project.resources`（`url` 必填，`default_branch_hint`、`label` 可选）；分组 `project` 覆盖顶层默认，显式 `resources: []` 表示该组不挂仓库资源（如 bi 组）。
- **label 口径**：label 直接写在 `project.resources[].label`，挂载与对齐共用同一份声明；原 `project-resources.yaml` 已并入 manifest。
- **按 workspace 覆盖**：`workspace-config/workspaces/<slug>.json` 若声明 `project_resources`（同结构数组），则整体覆盖 manifest 的 `project.resources`，用于每个人特有的仓库/label；未声明时完全沿用 manifest。
- **只增不删**：URL 精确匹配（忽略首尾空白与尾部 `/`）已挂载的 `github_repo` Resource 即视为已配置；不改 ref、`default_branch_hint`、label、position，也不删除多余资源；新建时按清单传入 `default_branch_hint` 与 `label`。
- **Project 定位**：按分组 `project.title` 在目标 workspace 内精确匹配；项目不存在则停止（先由 provision 创建），不新建项目。
- 写入后回读一次校验 URL 已挂载；label 由后续「Project Resource label 供给」步骤按 manifest 优先口径对齐。
- **`project resource add` 为 owner/admin 级操作**，权限不足时按「MCP 供给权限」节处理。

## Project Resource label 供给

主同步流水线的默认步骤（每个 workspace 最后执行）；也可单独按需执行：

```bash
python .claude/skills/rondo-sync/scripts/provision_project_resource_labels.py winning-lilei
python .claude/skills/rondo-sync/scripts/provision_project_resource_labels.py winning-lilei --dry-run
# 默认目标 winning-admin
```

规则：

- **声明来源**：manifest 的 `project.resources[]`（分组覆盖顶层）；overlay 的 `project_resources` 存在时整体覆盖。结构错误、缺 `url`/`label` 或同一 URL 对应不同 label 时停止该步骤，不猜测。
- **Project 定位**：按 workspace slug 解析 `provisioning.json` 的分组 `project.title`（组覆盖顶层默认），在目标 workspace 内按标题精确匹配；项目不存在则停止（先由 provision 创建），不新建项目。
- **匹配范围**：仅 `resource_type=github_repo` 且 `resource_ref.url` 与 `repo_url` 精确相等（仅忽略首尾空白与尾部 `/`）的 Resource；非仓库类型或 URL 未命中者只 `[INFO]`，不改。
- **全量对齐**：label 与清单不一致即执行 `multica project resource update <project-id> <resource-id> --label <label>`，包含覆盖已有手写 label；一致则 `[SKIP]`。不新增/删除 Resource，不改 `ref`、`default_branch_hint`、`position`。
- 写命令不重试；有写入时统一回读 `multica project resource list` 一次校验，未命中记 `[FAIL]` 并使该步骤退出码非零（主流水线按 per-workspace 失败计数）。
- **`project resource update` 与 `repo add` 同为 owner/admin 级操作**；同事 workspace 权限不足时按「MCP 供给权限」节处理，不要盲目重试。
- 业务语义知识的唯一维护源仍是 codebase-explorer 的 `references/repository-context.md`，label 只是仓库清单的确定性摘要，不承载额外语义契约。

## Agent TFS 环境变量供给

主同步流水线的默认步骤（每个 workspace 最后执行）；也可单独按需执行：

```bash
python .claude/skills/rondo-sync/scripts/provision_agent_tfs_env.py [workspace] [--dry-run]
# 默认目标 winning-admin
```

规则：

- **manifest 排除**：`agents[]` 中 `tfs_env: false` 的 Agent（Keeper）整段跳过 TFS 写入（含 `--force-tfs-pat`）；若声明 `runtime_policy_key`，则按 overlay 首次写入该策略键（已有不覆盖），overlay 为空时输出 `[WARN]`。
- **只增不改**：TFS 键一旦在 Agent `custom_env` 中存在（无论值是什么，包括空字符串），即视为用户已配置，一律保留原值不改动，仅补不存在的键；三键都存在的 Agent 直接 `[SKIP]`。既有非 TFS 键不受影响。纠错场景用 `--force-tfs-pat` 仅重写 TFS_PAT 为策略值，需明确意图。
- **取值来源**：
  - `TFS_URL` = `http://tfs2018-web.winning.com.cn:8080/tfs`（base，不含 collection）
  - `TFS_COLLECTION` = `WN_Data_Platform`
  - `TFS_PAT` 按 workspace 区分：先查本机 `config/tfs-pat.yaml` 的 `pats` 表，按 `winning-<owner>` 取该 owner 自己的 PAT（非标准 slug 仅按脚本中的显式别名映射）；未登记时，`winning-admin` / `winning-lilei` 回退本机 Git extraheader，其他 workspace 用占位值 `not config`。
- **凭据红线**：不得把本机 Git PAT 下发到同事 workspace；不使用 Multica 登录 token 冒充 TFS PAT。真实值仅从本机不入库的 PAT 配置或 Git 凭据读取，经 `--custom-env-stdin` 管道传递，不打印、不进命令行、不写 overlay。
- 写入后逐 Agent 回读校验，只比对键与值是否生效，不输出值。
- 权限与 `env set` 一致（agent owner 或 workspace owner/admin）；同事 workspace 遇 403 时按「MCP 供给权限」节的提权/转交思路处理，不要盲目重试。

## WxP 构建会话与默认值

从 [配置模板](config/wxp.yaml.example) 复制到同目录受 Git 忽略的 `wxp.yaml`。按 Multica 返回的工作区 slug 匹配 `provisioning.json` 的 `workspace_groups.<组名>.workspaces`，再读取 `wxp.yaml` 的同名分组。成员只在清单中维护。未分组或未配置时跳过，重复归组时停止。

- `df` 配置为 DF 应用开发 96 环境。`bi` 的产品、版本分支、运维分组和服务器暂时留空。四项均为空时跳过，补齐后启用。部分填写时提示缺项，不继承其他组的配置。
- 构建站点由 wxp-build 和 ssh-deploy 各自 config/defaults.json 的 apiHost 固定，运维站点由 ssh-deploy 的 opsBaseUrl 固定。两个 apiHost 必须一致。旧地址变量仅用于迁移核对，匹配时可通过 `--prune-defaults` 清理，不再回填。
- Build 仅需 WXP_PRODUCT_NAME、WXP_PRODUCT_BRANCH、WXP_TENANTSESSION。Deploy 再加 WXP_GROUP_NAME、DEPLOY_SERVER、WXP_COOKIE。两个会话在各工作区的 Multica Agent 中独立维护，严禁写入分组配置。旧版 `owners` 登记仅兼容独立文件，不能与分组混用。
- 常规同步仅补齐工作区缺失参数，已配置的变量不覆盖。原登记中的 WXP_ITERATION、WXP_APP_PREFIX、WXP_MODULE_BRANCH 不再自动补齐。非敏感默认值由 wxp-build/config/defaults.json 和 ssh-deploy/config/defaults.json 提供，保留显式覆盖。旧登记的构建会话轮换仅用于兼容已单独授权的工作区。
- 迁移前核实无进行中的任务，先同步默认文件和对应脚本并回读。为 Deploy 设置完整 WXP_COOKIE，也可通过 `--cookie-stdin` 从受控标准输入直接写入。仅限与 Skill 固定运维站点一致的目标。更新后逐键回读，不输出值。禁止从评论取 Cookie 或路径。
- 仅定向执行 `--prune-defaults` 时清理等价默认值。不同的自定义值、其他环境变量和共享状态路径保留。确认直接会话可用后移除对应旧文件变量。必须先确认 Runtime 与执行账户的默认状态目录一致。常规同步不清理。最后独立执行只读查询/预演核验凭据与目标，避免执行实际构建或部署。

```powershell
# 已在 Multica 配置直接会话后，按指定工作区预演并清理
python .claude/skills/rondo-sync/scripts/provision_agent_wxp_env.py winning-lilei --prune-defaults --dry-run
python .claude/skills/rondo-sync/scripts/provision_agent_wxp_env.py winning-lilei --prune-defaults
# 再次预演，确认未回填已清理的默认项
python .claude/skills/rondo-sync/scripts/provision_agent_wxp_env.py winning-lilei --dry-run
```

## MCP 供给权限

manifest 登记 `mcp_servers` 时，provision 会自动按模板供给 workspace MCP 并绑定到 Agent（同事 workspace 配什么 MCP 不逐个问）。两个前提：

- 模板在 `mcps/*.json`，连接凭据在 `mcps/connections/*.local.json`；后者不进 Git，必须在执行机上预先备齐。
- **`workspace mcp add` 是 owner/admin 级操作**。同事 workspace 里 admin 只有 member 角色，MCP 供给会被服务端 403 拒绝，且 rondo 会脱敏报成 `UNKNOWN: MCP <name> 创建 结果未知`。看到该报错先手动重跑对应 `multica workspace mcp add` 确认真实原因，不要盲目重试。

处置方式二选一：

1. **由 workspace owner 本人执行**：把 `mcps/connections/*.local.json` 交给 owner，在其账号下跑 `rondo workspace provision --workspace <name> --mcp-only`。
2. **临时提权**（有平台 DB 访问权、且在本机即服务端时）：把执行账号在目标 workspace 的角色提为 `admin`，供给完成后**立即还原为 member 并回读确认**：

```bash
# 提权 / 还原（role 取值 admin ↔ member）
psql -U multica -h 127.0.0.1 -d multica -c \
  "update member set role='<role>' where workspace_id=(select id from workspace where slug='<workspace>')
   and user_id=(select id from \"user\" where email='<执行账号邮箱>') returning role;"
```

DB 口令从服务端进程环境取（`POSTGRES_PASSWORD`）。提权窗口只覆盖本次供给，不得留作常态；无 DB 权限时走方式 1，不要绕过。

## runtime 归属与禁用范围

Agent 绑定的是**某台机器的** runtime，workspace 里可同时存在多台同事机器的 runtime。禁用 runtime skills 作用于各 Agent 实际绑定的 runtime，不是本次选中的那个——某台机器上装了几百个本地 Skill 时，禁用数量会随之放大。

**不区分 runtime 所在设备**：同事机器上的本地 Skill 同样会与仓内供给的 Skill 重复暴露，因此在 Agent 侧统一禁用；该操作只改 Agent 的禁用列表，不删改 runtime 机器上的文件。按 `--disable-runtime-skills auto`（默认）：

| Agent 绑定的 runtime 所在设备 | 是否禁用 |
| --- | --- |
| 本机（hostname 相同） | 执行 |
| 其他同事的机器 | 执行 |
| 全部绑定均已从 workspace 消失 | 跳过禁用，并打印 `[WARN]`；单个失效绑定由禁用脚本自行跳过 |

跳过时输出形如 `[SKIP] 禁用 runtime skills：Agent 绑定的 runtime 均已不在该 workspace，跳过禁用`。

**跳过声明**：`workspace-config/provisioning.json` 的 `runtime_skill_exclusions` 按 Agent 名称或 ID 声明不参与禁用的 Skill（当前为 Mika / Yaki / Mika-wsl 保留 `ego-browser`，Weekly Reporter 保留 `summarize-ai-work-week`）。同步脚本读取后以 `--exclude AGENT:SKILL` 透传给 `disable_runtime_skills.py`；命中时输出 `[SKIP] 排除 <skill>`，其余 Skill 与 Agent 仍按上表处理。该声明只影响禁用动作，不改动机器上的 Skill 文件。

需要无条件执行或彻底关闭时用 `--disable-runtime-skills always|never`。

同理，缺省不改动既有 Agent 的绑定；确需批量换绑时显式传 `--runtime-id`，Keeper 除外。

## 状态校验（check）

`check_workspaces.py` 把「校验」节的全部人工核对项自动化，只读回读、不写平台与仓内文件；
发现口径与主同步一致（缺省 = 成员含 admin 的 `winning-*`，支持位置参数 / `--member` / `--prefix`）：

```bash
python .claude/skills/rondo-sync/scripts/check_workspaces.py                # 全部目标 workspace
python .claude/skills/rondo-sync/scripts/check_workspaces.py winning-lfw    # 指定 workspace
```

校验维度与基准（`provisioning.json`，组覆盖优先于顶层默认）：

- **MCP**：`multica workspace mcp list` 与 manifest `mcp_servers`（组 `mcp_servers` 覆盖顶层）名称一致。
- **仓库注册表**：manifest `workspace_repos` 声明的 URL 均在 `multica repo list` 中；多余项只 `[INFO]`（只增不维护，不视为失败）。
- **Project**：分组 `project.title` 对应项目存在，且资源命中声明仓库——git URL 精确匹配，或 `local_directory` 的 label / local_path 含仓库名（本地路径资源判 OK，类型不符判 `[WARN]`，无资源判 `[FAIL]`）。
- **Project Resource label**：命中 manifest `project.resources[].label`（分组覆盖顶层）URL 的 `github_repo` 资源，label 必须与清单一致；不一致判 `[FAIL]`，未命中清单的资源不要求有 label。
- **Agent**：manifest `agents[]` 齐全、各 Agent Skill 绑定与 manifest 一致；非 `tfs_env: false` 的 Agent 要求 `custom_env_key_count` ≥ 3（TFS 三键），声明 `runtime_policy_key` 的 Agent 改为回读校验该键存在。声明 `wxp_env: true` 的 Agent 按 Build 三项、Deploy 六项独立检查直接环境变量，旧凭据路径会告警。
- **runtime**：绑定失效（runtime 已不在 workspace）判 `[FAIL]`；绑定 runtime 离线、全部 Agent 未绑定判 `[WARN]`。Agent 分散绑定多个 runtime 属允许状态（主备策略、同事机器），不告警。
- **Skill**：`managed_skills` 均在册；多余（如历史残留的 `workitem-analysis`）只 `[INFO]`。
- **Squad**：`Delivery Squad` 存在且成员数 = `squad.members` + leader。
- **Autopilot**：manifest `autopilots` 均在且 active；无 trigger 属 MG-5 设计，不报警。

分级语义：`[OK]` 一致；`[INFO]` 多余项（owner 自有资产，不回滚）；`[WARN]` 可用性风险（runtime 离线、TFS 键不足、Runtime 策略键缺失、Squad 成员数不符）；`[FAIL]` 与 manifest 不一致。任一 `[FAIL]`/`[ERROR]` 该 workspace 计入失败，退出码非零，结尾汇总失败 / 仅告警 / 全通过清单。

## 校验

同步后回读目标 workspace，与其他已同步 workspace 对齐（以下逐项已由 `check_workspaces.py` 自动化，见「状态校验（check）」节）：

- Agent 数量与 `workspace-config/provisioning.json` 的 `agents[]` 一致，且 Skill 绑定数一致。
- Agent 绑定有效的 workspace runtime；Keeper 固定服务器 Runtime，受管 Agent 按各自主备策略绑定，不要求全部 Agent 绑定同一 runtime。
- workspace Skill 数量与 `managed_skills` 一致。
- `Delivery Squad` 存在，成员数与 `squad.members` + leader 一致。
- Project 标题符合分组：bi 组 workspace 为 `winning-base-winex-bi-monorepo`，其余（含未分组）为顶层默认 `winning-platform-monorepo`；同步期间共享 manifest 保持原文（不生成 `.group-swap.bak`）。
- manifest 含 `mcp_servers` 时：`multica workspace mcp list <name>` 数量与 manifest 一致；MCP 完整配置只写不可回读，overlay 中的 `mcp_servers` ID 是唯一本地记录。
- TFS 环境变量步骤输出无 `[FAIL]`：除 manifest 中 `tfs_env: false` 的 Agent（Keeper）外，全部 Agent 的 `TFS_URL` / `TFS_COLLECTION` / `TFS_PAT` 三键均已配置（`[SKIP]` 或 `[OK  ]`）；Keeper 不配置 TFS 三键，其 `runtime_policy_key` 缺失时输出 `[WARN]`，按「Keeper 主备 Runtime 策略维护」另行配置。
- 仓库注册表步骤输出无 `[FAIL]`：manifest `workspace_repos` 声明的 URL 均在 `multica repo list` 中（`[SKIP]` 或 `[OK  ]`）。
- Project 仓库 Resource 步骤输出无 `[FAIL]`：manifest `project.resources` 声明的 URL 均已挂载到目标 Project（`[SKIP]` 或 `[OK  ]`）。
- Project Resource label 步骤输出无 `[FAIL]`：manifest 声明的已挂载 `github_repo` 资源 label 与 `project.resources[].label` 一致。

overlay 文件是仓内唯一记录平台对象 ID 的位置，随同步产生的新 overlay 必须提交。

## 边界

- 只写目标 workspace 的平台对象与仓内 overlay；不回滚已完成的步骤。
- 不删除 Project Resource；仅按 `project.resources` 补齐缺失项，不改 `ref` / `default_branch_hint` / position；label 更新按 manifest 全量对齐。
- 不修改业务子仓代码，不改仓内 Skill 内容，不触发 Agent Run。
- runtime 必须在目标 workspace 内；跨 workspace 使用别处的 runtime id 会被拒绝。
- 未显式指定 `--runtime-id` 时不改绑既有 Agent 的 runtime，只在新建 Agent 时使用选中的 runtime；显式批量改绑也排除 Keeper。
- 禁用 runtime skills 只影响目标 Agent 自身绑定关系，不修改 runtime 机器上的文件；同事机器的 runtime 同样在禁用范围内。
- `skipped_unregistered` 中的 Skill（如 `tfs-writeback`）不在 `managed_skills` 清单内，不供给、不报错。

## 本地验证

修改本 Skill 或同步命令后运行：

```powershell
python -X utf8 -m unittest discover -s .claude/skills/rondo-sync/tests
cd rondo
npm run build
node --test test/workspace-root-layout.test.mjs test/workspace-environment.test.mjs test/workspace-mcp.test.mjs test/d1-analysis-skills.test.mjs dist/clients/required-statuses.test.js
```

这些回归使用临时目录与模拟 CLI，不访问真实平台。用户只要求维护同步能力时，先完成本地验证；实际发布按其指定的 workspace 范围执行。

TFS Record Agent 创建父项需要目标 `TFS_PROJECT`。同步前在当前 shell 显式设置该环境变量，`provision_agent_tfs_env.py` 仅为该 Agent 补齐缺失键；已配置值保留，未指定则告警，不从 Multica Project Title 推断。
