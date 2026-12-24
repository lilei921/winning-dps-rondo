# Multica Doc 团队知识共享与 Agent 引用方案

> 2026-12-24 · 设计草稿。仓内编写约定见 [knowledge/README.md](knowledge/README.md)。Doc 分发、索引生成和 Agent 引用尚未实现或进行端到端验证。

## 1. 目标

团队在 Git 统一维护知识，每个 Workspace 获得一份适用文档和一个稳定的索引入口。Agent 根据当前任务选择文档。常规知识更新保留索引入口，新增角色无需逐篇修改知识。

以 DF 前端构建为例，Engineer 先从当前 Workspace 的索引查找环境准备入口。确认项目已接入 `rondo-env` 后，再按需读取 Node 环境说明。Maven 专用说明留给后端任务。这个示例描述目标行为，仓内草稿尚未生效。

## 2. 已核实现状

- `multica doc create` 支持 `--visibility workspace`，适合共享 Runbook、政策和长期参考文档。
- `multica doc get <doc-id> --output json` 可读取当前正文和 revision；`doc history --version <n>` 可读取历史版本。
- `doc update` 支持 `base-revision`、并发修改保护和变更说明；`doc search` 支持标题、正文检索，多词为 AND 语义。
- Agent Run 的 Doc 搜索默认范围为当前 Workspace，不自动获得其他 Workspace 的文档。
- [Knowledge Curator](agents/knowledge-curator/instructions.md) 负责从 Issue 提炼 SOP / QA 草稿，查重、更新并回读 Multica Docs。
- 当前 [rondo-sync](.claude/skills/rondo-sync/SKILL.md) 和 [provision.ts](rondo/src/commands/workspace/provision.ts) 管理 Skill、Agent、Squad、Project 等对象，**尚无 Doc 供给、Doc ID Overlay 或 Instructions 模板变量能力**。
- 当前 Overlay 已保存各 Workspace 的 Skill、MCP 等对象 ID，可复用相同的映射思路，但不能直接用于 Doc，仍需开发。
- 尚未验证 Agent 对 `mention://doc/<id>` 的自动展开能力；本方案不依赖该行为，统一使用显式 `multica doc get`。

## 3. 维护与分发职责

| 对象 | 职责 |
| --- | --- |
| [knowledge/](knowledge/README.md) | 作为受管知识的唯一发布源，维护正文、适用边界、评审状态和出处 |
| [Workspace 配置](workspace-config/provisioning.json) | 维护团队成员关系，决定团队知识可分发到哪些 Workspace |
| Rondo CLI | 校验、选择目标文档、解析链接、发布并核验 Doc，生成索引，保存当前 Workspace 的映射 |
| Multica Docs | 供成员和 Agent 阅读该 Workspace 的受管副本和索引 |
| Agent | 依据专业职责、任务与项目选择文档，判断适用性和冲突。明确的必读条件由对应角色的 Instructions 维护 |
| Skill | 提供可复用的操作方法。环境要求、版本限制和适用条件由知识维护，避免在两处复制同一流程 |

[Knowledge Curator](agents/knowledge-curator/instructions.md) 从个人 Issue 提炼的 SOP / QA 默认留在个人 Workspace。需要团队共享的内容可提请评审，合入 Git 并达到发布条件后再分发。同步只管理明确纳管的文档，保留个人笔记和专业知识库（如 `winning-df-ask-service`）的维护边界。

## 4. 仓内团队知识存储格式

### 4.1 知识范围与团队边界

| 层级 | 仓内位置 | 发布对象 | 典型内容 |
| --- | --- | --- | --- |
| 共享知识 | `knowledge/shared/` | 全部受管 Workspace | 通用协作规则、安全底线、公共术语 |
| 团队知识 | `knowledge/<team>/` | 指定团队的全部 Workspace | DF / BI 业务知识、团队规则、环境准备 |
| 个人知识 | 不进入受管发布目录 | 仅个人 Workspace | 个人笔记、临时草稿、未评审经验 |

### 4.2 从目录解析发布范围与分类

按[知识编写约定](knowledge/README.md)读取 `knowledge/<scope>/<category>/<topic>.md`。例如，[DF 项目环境准备入口](knowledge/df/environment/overview.md) 的发布范围是 `df`，分类是 `environment`。路径决定分发范围，`applies_to` 帮助读者判断当前项目能否采用。文档移动或改名时保留 `key`。

### 4.3 Markdown front matter

下面是 DF 项目环境准备入口的实际文档头。它可以参加仓内检查，仍处于草稿状态。

```yaml
---
key: df.environment-overview
title: "DF 项目环境准备入口"
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["winning-platform-monorepo 中已接入 rondo-env 的前端和 Maven 子项目"]
  versions: ["以目标项目受版本控制的 .dev-env.json 等声明为准"]
source:
  repository: winning-platform-monorepo
  path: docs/conventions/rondo-env.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---
```

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `key` | 是 | 全局唯一、稳定的逻辑键，建议用 `<scope>.<topic>` 命名。不得从键前缀推断当前分发范围 |
| `title` | 是 | 能直接识别主题的 Doc 标题 |
| `status` | 是 | `draft`、`active` 或 `deprecated` |
| `owner` | 是 | 负责评审与维护的团队或角色 |
| `applies_to` | 生效前 | 通过 `products`、`scopes`、`versions` 说明产品、项目或模块及版本依据。未知边界应标明，不得外推 |
| `reviewed_at` | 生效前 | 最近一次实际评审日期，格式为 `YYYY-MM-DD`。具体环境、验证日期和结果按需写入正文 |
| `source` | 否 | 迁移来源的 `repository`、`path` 和 `commit`。仓内移动时保留原值 |

### 4.4 仓内校验

- 校验目录层级、范围、分类、文档头、状态和全局键唯一性。未知组名、重复键、重复定义目录信息或按 Agent 绑定的字段均报告文件位置。未知组不得按共享范围处理。
- 对草稿校验引用键是否存在，允许引用尚在评审的草稿。对生效文档还要核对非空正文、适用范围、负责人、真实评审日期和第 5.4 节的发布条件。纯占位内容不得生效。
- 只检查受管主题 Markdown。README、示例模板和测试样例不参与发布。

## 5. 发布到 Multica Docs

### 5.1 状态与可见范围

| 状态 | 处理方式 | 团队知识索引 |
| --- | --- | --- |
| `draft` | 仅供仓内评审，不创建 Doc，不产生必读要求 | 不收录 |
| `active` | 在目标 Workspace 创建或更新，回读确认 | 仅收录已核验版本 |
| `deprecated` | 仅对已有受管副本标记废止，保留历史，不向新成员分发 | 移除 |

已发布内容应显式废止或撤回。直接删除文件或退回草稿时报告异常，停止列为有效知识，保留旧副本待核对。不得把文件消失当成删除远端 Doc 的授权。

### 5.2 Doc 正文渲染

使用 `title` 作为 Doc 标题。以下仅示意 [DF 项目环境准备入口](knowledge/df/environment/overview.md) 将来通过评审后的版式，日期从实际文档头读取。

```markdown
<!-- rondo-managed:key=df.environment-overview -->
# DF 项目环境准备入口

> 状态：已生效
> 分发范围：DF
> 适用范围：DF ｜ winning-platform-monorepo 中已接入 rondo-env 的前端和 Maven 子项目
> 版本依据：以目标项目受版本控制的 .dev-env.json 等声明为准
> Owner：df-maintainers ｜ 最近评审：<reviewed_at>
> 本文由 Rondo 统一发布，修订请提交至仓内来源文档。

<解析知识链接后的正文>

来源：`knowledge/df/environment/overview.md`
```

治理信息只从文档头和路径生成。`source` 保留迁移出处，页尾展示当前维护路径。受管标记辅助识别，映射以当前 Workspace 的 Overlay 为准。

### 5.3 每个 Workspace 的目录结构

在「团队知识库」根目录下放置一篇「团队知识索引」。按范围与分类按需建立子目录，例如「团队知识库 / DF / 环境准备」。`shared` 显示为「共享」，`rules`、`business`、`environment` 分别显示为「团队规则」「业务知识」「环境准备」。按父目录 ID 与标题复用文件夹。

Doc 和目录均采用 `visibility=workspace`。隔离依靠发布目标选择，Workspace 内成员可阅读本 Workspace 的副本。

### 5.4 跨文档引用

主题正文使用 Markdown 链接和逻辑键，示例取自 [DF 后端架构与实现规范](knowledge/df/rules/backend-architecture.md)。

```markdown
[DF SQL 目录与命名规范](knowledge:df.sql-conventions)
```

1. 仅解析正文中链接目标为 `knowledge:<key>` 的 Markdown 链接。保留链接文字，不改代码块、行内代码和普通文本。
2. 共享知识只引用共享知识。团队知识可引用共享或本团队知识，避免同一文档在不同成员的 Workspace 中出现跨组依赖。
3. 按当前 Workspace 的目标集合检查引用。目标必须已生效或在本批次具备发布条件。缺失、草稿、废止或越界时报告来源路径、目标键及原因，暂停受影响文档的发布，不借用其他 Workspace 的 ID。
4. 先取得当前 Workspace 的文档 ID 映射，再将逻辑链接渲染为 `[标题](/<workspace_slug>/docs/<doc_id>)`。核验目标可读后才将引用方列入索引。目标退出或 ID 改变时重新检查引用方，即使其源文件未改。
5. 暂不转换仓库相对路径、图片和附件。遇到无法分发的相对链接时指出位置并停止该篇发布。外部链接只使用获准的绝对地址，不向外部服务上传内部资料。

## 6. 团队与个人 Workspace 的发布解析

### 6.1 团队归属

复用 [provisioning.json](workspace-config/provisioning.json) 中的 `workspace_groups`。知识发布按目标 Workspace 的 slug 收集**全部匹配组**，取共享范围和各匹配组的生效文档并集，按 `key` 去重。

[provision.ts](rondo/src/commands/workspace/provision.ts) 当前为 Project 和 MCP 选取首个匹配组。知识发布单独计算集合，保持原有 Project 和 MCP 选择行为。新增成员只需维护 Workspace 归属。

### 6.2 分发示例

| 所属组 | 可发布范围 |
| --- | --- |
| DF | 共享、DF |
| BI | 共享、BI |
| DF 和 BI | 共享、DF、BI，同一篇文档只发布一次 |
| 未登记 | 仅共享，同时报告无团队归属 |

试点沿用 `--workspace <name>` 选择目标。只有草稿且从未发布时，计划中应有零篇待发布文档，不创建空目录、空索引或 Agent 引用。已有索引失去最后一篇有效文档时清空条目，移除对应的有效引用。

### 6.3 每个 Workspace 的 Overlay

以下是发布后新增映射的示意，已有 Skill、MCP 等字段照常保留。

```json
{
  "workspace_id": "<workspace-id>",
  "doc_folders": {
    "团队知识库": "<root-folder-id>",
    "团队知识库/DF": "<df-folder-id>",
    "团队知识库/DF/环境准备": "<environment-folder-id>"
  },
  "docs": {
    "df.environment-overview": {
      "id": "<doc-id>",
      "published_revision": 3
    }
  },
  "knowledge_index": {
    "id": "<index-doc-id>",
    "published_revision": 2
  }
}
```

- 校验服务地址、环境 profile 与 Workspace ID。不同 Workspace 各有一份 `key → Doc ID` 映射，一个 Workspace 内所有角色共用同一份索引。
- 只在内容回读核验通过后记录 `published_revision`。首次创建后若中断，保存已确认的 ID，缺少已发布 revision 表示待核对，不能视作发布成功。
- 先用回读内容和 revision 比较，无需预存多份摘要与时间戳。Overlay 不保存正文、成员隐私或凭据。

### 6.4 调组、移动与废止

- 成员调组或知识移出原范围时，更新受影响 Workspace 的索引和正文引用。未核实的遗留副本报告给维护者处理，不自动删除或视作仍然适用。
- 改名或移动文档后，仍在目标范围的 Workspace 按原 `key` 查找已有 Doc。无法安全移动到目标目录时报告冲突，避免重复创建。扩大范围前重新评审可见性。
- 撤下索引无法消除已分发的副本和历史版本。涉及敏感内容时单独处理访问权限和撤回，不能依赖索引完成保密。

## 7. 知识发现与 Agent 引用

### 7.1 一个 Workspace 一篇团队知识索引

索引由 Rondo CLI 生成，来源是当前 Workspace 中已核验的有效 Doc。按范围、分类和 `key` 稳定排序，列出键、标题、适用范围、当前 Workspace 的文档链接、Doc ID 与发布 revision。适用范围直接取自 `applies_to`。仓内 README 的迁移清单只供维护者追溯。

例如，假设三篇 DF 环境说明均已评审发布，以下节选两条索引记录。实际生成时填入真实 ID、链接和版本。

| 分类 | 知识键 | 标题 | 适用范围 | Doc ID | revision |
| --- | --- | --- | --- | --- | --- |
| DF / 环境准备 | `df.environment-overview` | [DF 项目环境准备入口](knowledge/df/environment/overview.md) | 已接入 rondo-env 的前端和 Maven 子项目 | `<overview-id>` | 3 |
| DF / 环境准备 | `df.frontend-environment` | [DF Node 前端环境准备与验证](knowledge/df/environment/frontend-runtime.md) | 已接入 frontend 适配器的 DF 前端项目 | `<frontend-id>` | 2 |

表中标题链接指向仓内原文，发布时按第 5.4 节生成站内链接。更新知识时原位更新索引，保持索引 ID 稳定。索引本身不收入索引。

### 7.2 Agent 按任务选择知识

需要使用团队知识的角色在 Instructions 中声明读取场景。供给时只渲染当前 Workspace 的索引 ID。以下为角色指令示例，尚未写入运行配置。

```markdown
涉及团队规则、业务口径或环境准备时，先读取团队知识索引。
执行 `multica doc get <当前 Workspace 的索引 ID> --output json`。
结合任务、项目和版本选择适用条目，用 `multica doc get <Doc ID> --output json` 读取原文。
只采用已生效、适用且与索引发布 revision 一致的正文，记录实际采用的 Doc ID 与 revision。
```

- **必读要求**由角色声明触发条件和稳定键。例如，某角色明确要求为已接入 rondo-env 的 DF 项目准备环境前读取 `df.environment-overview`，则应从索引按键定位。缺少必读条目、文档不可读或版本无法确认时，停止受影响步骤并说明原因。
- **按需参考**由 Agent 判断。可选条目缺失时跳过，不阻断无关任务。不得把个人笔记、搜索命中或未评审的远端修改当作正式依据。
- 同时适用的共享知识和团队知识均需考虑。出现冲突时说明具体差异并提请裁决。需要复核历史内容时可按已记录的 revision 使用 `multica doc history`。

### 7.3 供给一致性

创建 Agent、比较远端 Instructions 和更新 Agent 都使用同一份渲染结果，避免下次普通供给把已生成的索引入口覆盖掉。索引 ID 和角色指令均未变化时，增删或修订知识只更新相关 Doc 和索引。索引新建、重建或失效时才重新核对入口。必读条件已启用却无有效入口时报告配置缺口，不发布空占位符。

## 8. 文档治理与安全

- 按第 4.3 节维护一份文档头，按第 5.2 节生成展示信息。评审日期只反映实际评审。环境命令应分别注明适用条件、已验证结果、尚待验证之处和失败处理。
- 不保存真实密码、Token、私钥、连接串凭据、患者或个人敏感信息，只说明安全获取方式。区分业务事实、历史个案和待确认结论。
- 遵守获批 OpenSpec、目标仓库规范、CI 和 PR 审批要求。可通过工具验证的硬性条件由相应 Gate 执行，文档不能授予操作权限。

## 9. 同步顺序与异常处理

在 `rondo workspace provision` 中扩展知识发布。`rondo-sync` 复用该能力。以下顺序适用于每个目标 Workspace。

1. **预检。** 解析路径、状态、分组和逻辑引用，计算目标集合及移出项。通过 `--dry-run` 预览文档、索引、入口变化和冲突，不写平台或 Overlay。
2. **核对现有映射。** 按 ID 回读 Doc 和索引，核对 Workspace、身份、目录和版本。远端 revision 已偏离上次发布且内容与本次期望不符时，标记 `DRIFTED`，不静默覆盖。由维护者将修改合回 Git 或明确批准重新发布。无 ID 时按目录与精确标题查重，同名候选须确认后纳管，多个匹配时停止。
3. **取得 ID。** 复用已确认的 ID。新文档需要先取得 ID 才能解析互链时，使用明确标注“待完成”的临时正文并记录 ID。待完成文档不进入索引。创建结果不明时先查重核实，避免重复创建。
4. **渲染和核验。** 按本 Workspace 的映射解析链接，比较期望的标题、目录与正文。无差异则跳过写入。创建和修改均填写变更说明，修改时带当前 `base-revision`，遇并发冲突先回读。写后核验标题、正文、链接目标和 revision。失败时保留已取得的 ID，报告待恢复项，禁止发布含未解析引用的正文。
5. **更新索引。** 仅收录已核验且引用目标有效的文档。废止、移出范围或引用失效时，移除相应索引条目并报告。回读索引后登记 revision。若索引写入失败，报告同步未完成，不宣称旧入口已撤回。
6. **核对 Agent 入口。** 按第 7.3 节处理适用角色，回读确认入口指向当前 Workspace。相同输入再次同步时，Doc、索引和 Agent 应均无写入。

## 10. 分阶段实施与验收

| 阶段 | 实施内容 | 验收重点 |
| --- | --- | --- |
| 一、仓内知识 | 完成目录、字段、引用与编写规范整理 | 9 篇迁移草稿逐篇可解析，键唯一，3 处逻辑引用可定位。草稿不形成发布任务 |
| 二、文档分发 | 试点 Workspace 的 Doc 发布、映射、互链及增量同步 | 用评审通过的样本或隔离测试数据验证创建、回读、无变化重跑、失败恢复、并发冲突和漂移保护 |
| 三、知识发现 | 自动生成索引，验证角色按需读取 | 在两个 Workspace 核验同键不同 ID、DF 与 BI 隔离、多组并集。调整正文后新 Run 读取已发布版本，Agent 入口保持不变 |
| 四、治理与推广 | 根据试点结果补充确有必要的必读条件 | 验证必读项缺失与可选项缺失的不同处理、人员调组、文档废止、空索引及历史追溯 |

## 11. 非目标

本阶段不建设双向同步、向量检索或 RAG，不把全部知识正文注入 Agent Instructions，不自动发布个人笔记、临时分析或未评审草稿。
