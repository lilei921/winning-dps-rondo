# Multica Doc 团队知识共享与 Agent 引用方案

> 状态：方案草稿，尚未实施或进行端到端验证。2026-12-24。
> 范围：团队规则、业务知识、环境准备说明在每人一个 Workspace 的前提下统一发布，并由 Agent 按需引用。

## 1. 结论

可以使用 Multica Doc 承载这类长期知识，但需要区分三个动作：

1. **统一维护**：集中维护受管文档，避免每个人各写一份。
2. **Workspace 下发**：将文档发布到每个人的 Workspace，供成员和 Agent 使用。
3. **Agent 引用**：Agent 在适用任务中显式读取目标 Workspace 内的文档，记录实际使用的 Doc ID 和 revision。

**不同 Workspace 创建的 Doc 使用不同 Doc ID。** 如果共享 Agent Instructions 直接写死某一个 Doc ID，确实需要逐 Workspace 替换；目标方案不允许每个人手工修改，而是由供给工具根据当前 Workspace 的 ID 映射生成 Agent Instructions。

除 ID 外，每个 Workspace 的 Doc 正文也是独立副本，因此必须同时解决正文统一更新，不能只解决 ID 替换。

## 2. 已核实现状

- `multica doc create` 支持 `--visibility workspace`，适合共享 Runbook、政策和长期参考文档。
- `multica doc get <doc-id> --output json` 可读取当前正文和 revision；`doc history --version <n>` 可读取历史版本。
- `doc update` 支持 `base-revision`、并发修改保护和变更说明；`doc search` 支持标题、正文检索，多词为 AND 语义。
- Agent Run 的 Doc 搜索默认范围为当前 Workspace，不自动获得其他 Workspace 的文档。
- [Distill Agent](agents/distill-agent/instructions.md) 已具备 Issue 内容查重、沉淀、更新和回读 Docs 的资产说明。
- 当前 [rondo-sync](.claude/skills/rondo-sync/SKILL.md) 和 [provision.ts](rondo/src/commands/workspace/provision.ts) 管理 Skill、Agent、Squad、Project 等对象，**尚无 Doc 供给、Doc ID Overlay 或 Instructions 模板变量能力**。
- 当前 Overlay 已保存各 Workspace 的 Skill、MCP 等对象 ID，可复用相同的映射思路，但不能直接用于 Doc，仍需开发。
- 尚未验证 Agent 对 `mention://doc/<id>` 的自动展开能力；本方案不依赖该行为，统一使用显式 `multica doc get`。

## 3. 推荐架构：Git 发布源 + Doc 分发 + Workspace Overlay

对于需要“一次修改、下发所有人”的受管文档，推荐：

```text
仓内受管 Markdown（发布源）
          │
          ▼
rondo workspace provision / rondo-sync
          │
          ├── 在 Workspace A 创建或更新 Doc ── 记录 Doc ID A
          ├── 在 Workspace B 创建或更新 Doc ── 记录 Doc ID B
          └── 在 Workspace C 创建或更新 Doc ── 记录 Doc ID C
                                      │
                                      ▼
                    按 Overlay 渲染并发布各 Workspace Agent
                                      │
                                      ▼
                    Agent 按 ID 读取当前 Workspace 的最新 Doc
```

此模式下：

- **Git 是受管团队文档的唯一发布源**，统一评审、修改和下发。
- **Multica Doc 是 Workspace 内的阅读与 Agent 消费入口**，不是另一份可独立维护的权威正文。
- 普通成员直接修改受管 Doc 会造成漂移；下一次同步不得静默覆盖，应先检测并报告，由维护者回收修改或明确接受覆盖。
- Distill Agent 从个人 Issue 沉淀的草稿默认属于**非受管知识**；需要进入团队统一文档时，先经审核合入仓内发布源，再由同步工具分发。不得让同步工具把所有个人草稿自动互相覆盖。

> 若坚持“某个中心 Workspace 的 Doc 才是正文权威”，可另做中心 Doc → 目标 Doc 的复制发布，但需额外处理跨 Workspace 读取权限、目标副本漂移、源 revision 与同步状态，复杂度高于复用现有 Git 供给链路。第一阶段不采用双权威或双向同步。

## 4. 仓内团队知识存储格式

### 4.1 知识范围与团队边界

| 层级 | 仓内位置 | 发布对象 | 典型内容 |
| --- | --- | --- | --- |
| 共享知识 | `docs/team-knowledge/shared/` | 全部受管 Workspace | 通用协作规则、安全底线、公共术语 |
| 团队知识 | `docs/team-knowledge/teams/<team>/` | 指定团队的全部 Workspace | DF / BI 业务知识、团队规则、环境准备 |
| 个人知识 | 不进入受管发布目录 | 仅个人 Workspace | 个人笔记、临时草稿、未评审经验 |

第一阶段只管理“需要统一评审、统一下发”的长期知识。个人 Docs 保持原状，不同步到其他 Workspace，也不因团队文档发布而删除或覆盖。`winning-df-ask-service` 等现有专业知识库继续保持原有权威归属，本方案不批量复制其 Wiki、案例或原始材料。

### 4.2 推荐目录

```text
docs/team-knowledge/
├── README.md                         # 编写规范，不参与发布
├── shared/
│   ├── rules/
│   │   └── collaboration.md
│   └── business/
│       └── glossary.md
└── teams/
    ├── df/
    │   ├── rules/
    │   ├── business/
    │   │   └── synchronization.md
    │   └── environment/
    │       └── development.md
    └── bi/
        ├── rules/
        ├── business/
        └── environment/
```

约束：

- 一篇文档一个主题，文件为 UTF-8、LF、无 BOM 的 Markdown。
- 文件路径可以调整，稳定身份由 front matter 的 `key` 决定；改路径不得导致重复建 Doc。
- `shared/` 与 `teams/<team>/` 是发布边界，不允许通过 `../` 引用另一团队的正文形成隐式共享。
- 不在目录中建立 `winning-lilei`、`winning-ydx` 等个人目录；个人 Workspace 是部署目标，不是知识分类。
- `README.md`、模板、测试 fixture 不参与发布；工具只扫描约定目录中的受管 Markdown。

### 4.3 Markdown front matter

每篇受管文档自描述发布对象和治理信息，不再维护一份重复的标题、Owner、团队清单。以下仅示意结构：

```markdown
---
key: df.development-environment
title: "DF 开发环境准备"
audience:
  groups: ["df"]
category: environment
status: active
owner: df-maintainers
reviewed_at: "2026-12-24"
applies_to:
  products: ["DF"]
  versions: ["<明确产品版本或版本范围>"]
consumers:
  - agent: Engineer
    when: "执行开发环境准备前"
    required: true
  - agent: Bug Fix Agent
    when: "修复任务需要准备本地环境时"
    required: false
---

## 适用范围

正文……

## 前置条件

正文……

## 准备步骤与只读验证

正文……
```

字段约定：

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `key` | 是 | 全局唯一逻辑键，共享文档采用 `shared.<topic>`，团队文档采用 `<team>.<topic>`；创建后不改名 |
| `title` | 是 | Multica Doc 标题，直接表达主题，不含人员名或 Workspace 名 |
| `audience.groups` | 是 | 发布到哪些团队；共享文档使用 `["*"]`，团队文档使用明确组名 |
| `category` | 是 | `rules` / `business` / `environment`，必须与目录一致 |
| `status` | 是 | `draft` / `active` / `deprecated` |
| `owner` | 是 | 负责维护的团队或角色，不要求填写个人姓名 |
| `reviewed_at` | `active` 必填 | 最近评审日期，不代表所有现场均已验证 |
| `applies_to` | `active` 必填 | 产品、项目、版本等适用边界；未知必须明确写未知，禁止外推 |
| `consumers` | 否 | 哪些 Agent 在何时读取，以及是否强制；不表示自动注入正文 |

状态规则：

- `draft`：新文档默认不发布，不生成 Agent 强制引用。
- `active`：允许发布；必须具有完整治理头和明确适用范围。
- `deprecated`：保留 Doc 与历史，正文醒目标记废止，移除 Agent 强制引用，不自动物理删除。
- 已发布文档从 `active` 直接改为 `draft` 不作为撤回手段；需要停止使用时走 `deprecated` 或明确撤回流程。

### 4.4 仓内校验

发布前执行确定性校验：

1. front matter 可解析，必填字段、枚举、日期和 `key` 格式合法。
2. `key` 全局唯一；`shared/` 只能使用 `groups: ["*"]`，`teams/df/` 只能发布到 `df`，防止配置错误造成跨团队扩散。
3. `audience.groups` 必须存在于 `workspace-config/provisioning.json` 的 `workspace_groups`，或等于 `*`。
4. `consumers.agent` 必须存在于受管 Agent 清单；同一 Agent 的强制读取条件不重复、不矛盾。
5. 不引用本机绝对路径，不包含真实凭据或敏感信息；相对链接、图片和附件按第 5.4 节处理。
6. `active` 文档必须有正文、适用范围、Owner 和评审日期；空标题、只有模板占位符的文档不得发布。

## 5. 同步到 Multica Doc 的格式

### 5.1 字段映射

| 仓内字段 | Multica Doc |
| --- | --- |
| `key` | 不写入标题；保存在受管标记和 Workspace Overlay，用于稳定识别 |
| `title` | Doc 标题 |
| `audience.groups` | 决定发布到哪些 Workspace，不作为 Doc 内的权限表达式 |
| `category` + 团队 | 决定 Doc Folder 路径 |
| `status` / `owner` / `reviewed_at` / `applies_to` | 渲染为正文开头的人类可读治理头 |
| `consumers` | 用于生成 Agent Instructions，不混进业务正文 |
| Markdown 正文 | 保留标题、列表、表格、代码块等标准 Markdown |
| Git 来源路径 | 页尾来源说明和同步 change message，便于追溯 |

Doc 统一使用 `visibility=workspace`。这里的可见性仅表示当前 Workspace 内共享；团队隔离依靠**只向目标团队 Workspace 发布**实现，不能把它理解为跨 Workspace 的细粒度 ACL。

### 5.2 Doc 正文渲染模板

仓内 front matter 不原样展示为 YAML，而渲染为可读格式：

```markdown
<!-- rondo-managed:key=df.development-environment -->
# DF 开发环境准备

> 状态：已生效
> 适用团队：DF
> 适用范围：产品 DF ｜ 版本 <明确范围>
> Owner：df-maintainers ｜ 最近评审：2026-12-24
> 本文档由 Rondo 统一发布，请勿直接修改；修订请提交仓内来源文档。

---

<仓内 Markdown 正文>

---

来源：`docs/team-knowledge/teams/df/environment/development.md`
```

- HTML 受管标记是辅助识别信息；**Overlay 中的 Doc ID 才是同步主键**。
- 标题、Owner、状态变更通过同一渲染流程更新，不能由 Agent 只改其中一处。
- `deprecated` 文档在标题下方增加醒目废止说明，不修改历史 revision。
- `multica doc create / update` 均填写 change message，例如 `rondo-sync: df.development-environment @ <source-sha>`。

### 5.3 每个 Workspace 的目录结构

```text
团队知识库/                         visibility=workspace
├── 共享/
│   ├── 团队规则/
│   └── 业务知识/
├── DF/                             # 仅 DF 组成员的 Workspace
│   ├── 团队规则/
│   ├── 业务知识/
│   └── 环境准备/
└── BI/                             # 仅 BI 组成员的 Workspace
    ├── 团队规则/
    ├── 业务知识/
    └── 环境准备/
```

`multica doc folder create` 已支持 `--parent` 和 `--visibility`，可实现上述层级。文件夹按“父 ID + 标题”复用，不能仅凭不同父目录下的相同短标题复用。成员属于多个团队时，同一 Workspace 可同时存在 DF、BI 目录。

### 5.4 链接、图片与附件边界

- 第一阶段以纯 Markdown 为主，不自动转换仓内相对图片、附件或仓库相对链接。
- 发现相对链接时发布失败并指出位置，避免在 Multica Doc 中形成失效链接。
- 必须保留的外部引用使用经批准的绝对链接；不得为发布文档把内部资料上传到未经授权的外部服务。
- 图片和附件确有需求时再单独设计 Workspace 内上传、权限和引用校验，不以 base64 大图塞进正文。

## 6. 团队与个人 Workspace 的发布解析

### 6.1 团队归属唯一来源

直接复用 [provisioning.json](workspace-config/provisioning.json) 的 `workspace_groups`：

- `df`：当前登记 DF 团队成员的个人 Workspace；
- `bi`：当前登记 BI 团队成员的个人 Workspace；
- 后续新增团队时先登记新的组及其 Workspace，再添加 `teams/<team>/` 文档。

知识 front matter 只声明 `groups`，**不重复登记人员或 Workspace 列表**。新增人员时将其 Workspace 加入相应组，下一次同步自动获得共享知识和本团队知识。

### 6.2 目标文档集合

对每个目标 Workspace 独立计算：

```text
应发布文档 = 全部 groups=["*"] 的 active 文档
           ∪ audience.groups 与该 Workspace 所属团队相交的 active 文档
           ∪ 已在该 Workspace 发布、现在需要展示废止状态的 deprecated 文档
```

示例：

| Workspace 所属组 | 共享知识 | DF 知识 | BI 知识 |
| --- | --- | --- | --- |
| `["df"]` | 发布 | 发布 | 不发布 |
| `["bi"]` | 发布 | 不发布 | 发布 |
| `["df", "bi"]` | 发布 | 发布 | 发布 |
| 未登记团队 | 发布 | 不发布 | 不发布，并报告无团队归属 |

- 试点通过现有 `--workspace <name>` 限定目标，不在文档中增加个人白名单。
- 每个 Workspace 每篇目标文档只保存一份；多个 Agent 共用同一个 Doc ID，不按 Agent 复制。
- 同一 `key` 在一次解析中出现两次即失败，不采用“后一个覆盖前一个”。
- 所有解析均使用当前 Overlay 的 Workspace ID、环境 profile 和服务地址，禁止跨 Multica 环境复用 ID。

### 6.3 每个 Workspace 的 Overlay

```json
{
  "workspace_id": "<现有字段>",
  "doc_folders": {
    "团队知识库": "<folder-id>",
    "团队知识库/DF": "<folder-id>",
    "团队知识库/DF/环境准备": "<folder-id>"
  },
  "docs": {
    "df.development-environment": {
      "id": "<当前 Workspace 的 Doc UUID>",
      "folder_id": "<当前 Workspace 的 Folder UUID>",
      "published_revision": 3,
      "source_sha256": "<规范化仓内源文件摘要>",
      "rendered_sha256": "<实际发布 Doc 正文摘要>",
      "synced_at": "<ISO 8601 时间>"
    }
  }
}
```

- `source_sha256` 用于判断仓内文档是否变化。
- `rendered_sha256` 与 `doc get` 回读正文比较，用于识别目标 Doc 是否被人工修改。
- `published_revision` 用于审计和并发核对，不用于猜测他人是否编辑。
- Overlay 只保存对象 ID 和同步元数据，不保存正文副本、成员隐私或任何凭据。
- 团队展示名到 `workspace_groups` 组名的映射集中维护，避免 `DF`、`df`、`DataFactory` 等同义名称生成多个目录。

### 6.4 人员变动、组变更与个人扩展

- **新增成员**：加入组后增量发布缺失文档和 Agent 引用，无需其他人重新同步正文。
- **成员换组**：重新计算目标集合，移除不再适用的 Agent 强制引用；遗留 Doc 默认标记为“停止受管”并报告，不自动删除。
- **文档移出发布范围**：不得继续保留有效 Agent 引用。是否物理删除、撤回或保留历史需单独处理。
- 当前 CLI 没有 Doc 删除命令；移动和可见性调整也有权限限制。因此本方案**不承诺通过同步自动完成机密内容撤回**。已发布内容应按可能被 Workspace 成员及其历史版本继续查看来评估敏感度。
- **个人补充**：写入自己的非受管 Doc，不修改团队受管副本。需要团队共享时经评审合入 Git；不让个人文档自动覆盖共同规则。

## 7. Agent 引用方式

共享 Agent Instructions 中只写读取条件和逻辑引用，供给时渲染成当前 Workspace 的真实 ID：

```markdown
# Workspace Knowledge

执行开发环境准备前，必须读取 `DF 开发环境准备`：
`multica doc get <当前 Workspace 的 Doc ID> --output json`

仅采用状态为“已生效”且产品、项目、版本与当前任务匹配的内容。
文档不可读、未生效或适用范围不明确时，停止受影响步骤并请求确认。
交付记录中保存实际使用的 Doc ID 和 revision。
```

实现时最小扩展 `provision`：解析当前 Workspace 目标文档 → 完成 Doc 和 Folder 供给 → 登记 Overlay → 渲染 `consumers` 对应的 Agent Instructions → 更新 Agent。缺少目标 Doc ID 或占位符未解析时失败，禁止发布引用其他 Workspace UUID 的 Agent。

同一任务同时适用共享和团队文档时，不因团队文档存在而省略共享规则。两者冲突时停止受影响工作并提交裁决，不能由 Agent 自行选择“更具体的一份”覆盖另一份。个人非受管 Docs 只能作为线索，不能自动提升为团队强制规则。

### 7.1 强制知识与可选知识

- **强制知识**：`required: true`，固定 Doc ID，在 `when` 描述的任务阶段读取；不能只靠关键词搜索。
- **可选知识**：`required: false`，需要时按 ID 读取；发现其他资料可用 `doc search`，再 `doc get` 完整正文。
- 不把所有 Docs 全量注入 Agent Instructions，避免上下文膨胀、冲突和过期信息。
- 普通任务读取最新版并记录 revision；审计或严格复现场景可通过 `doc history --version <n>` 固定版本。

## 8. 文档治理与安全

每篇受管文档至少包含：

```markdown
> 状态：已生效 / 草稿 / 已废止
> 适用范围：产品、项目、版本、Workspace
> Owner：负责团队
> 生效日期：YYYY-MM-DD
> 最近验证：YYYY-MM-DD
> 冲突处理：与已批准 OpenSpec 或仓内工程规范冲突时停止并提请裁决
```

- 环境准备写明前置条件、步骤、只读验证、失败处理和不适用版本。
- 不保存真实密码、Token、私钥、连接串凭据、患者或个人敏感信息；仅写安全获取方式与占位符。
- Doc 不替代已批准 OpenSpec、代码仓 `AGENTS.md` / `CLAUDE.md`、CI 检查或 PR 审批。
- 强制规则尽量有确定性工具校验；文档说明不能代替 Gate。
- 业务知识区分已验证事实、历史案例和待确认结论，不把单个现场参数泛化为团队规则。

## 9. 同步与漂移处理

建议同步行为：

1. 按逻辑键查 Overlay；有 ID 时先 `doc get` 核实目标文档仍存在且标题、身份符合。
2. 无 ID 时按目录和精确标题查重；唯一匹配需人工确认是否纳管，多个匹配则停止，不静默任选。
3. 新建后记录 ID、revision 和发布源摘要；更新时使用当前 revision 和 `base-revision`。
4. 目标 Doc 与上次发布内容不一致时标记 `DRIFTED`，默认不覆盖；维护者选择将修改合回 Git，或明确批准按 Git 重新发布。
5. 写后 `doc get` 回读标题、正文、revision，再更新 Overlay；失败时保留已获得的 ID，支持断点续作。
6. 再渲染并更新 Agent，回读确认 Instructions 只引用当前 Workspace 的 Doc ID。
7. `rondo-sync --dry-run` 应预览新建、更新、漂移和 Agent 变更，不写平台或 Overlay。

不自动删除未受管 Doc，不将不同标题的文档按模糊搜索合并，不跨 Workspace 复用 Doc UUID。

## 10. 分阶段实施与验收

### 第一阶段：最小闭环

- 一个试点 Workspace；
- 一篇环境准备文档、一个 Engineer；
- 完成 Doc 创建、Overlay 登记、Instructions ID 渲染和读取验证。

### 第二阶段：两个以上 Workspace

- 验证同一逻辑键对应不同 UUID；
- 验证一次仓内修改可发布到多个 Workspace；
- 验证 Agent 不读取其他 Workspace 的文档；
- 验证新增 Workspace 无需成员手工配置。

### 第三阶段：治理与推广

- 验证 Doc 更新后新 Run 读取新 revision，无需手工修改 Agent；
- 验证文档缺失、草稿、版本不适用时停止受影响工作；
- 验证目标 Doc 漂移不会被静默覆盖；
- 验证成员可见性、编辑权限、敏感信息检查和 revision 追溯；
- 通过后再扩大文档与 Agent 范围。

## 11. 非目标

- 第一阶段不开发 Doc 自动注入、向量检索、RAG 或双向同步。
- 不把任务级研究报告、临时分析、会话记录默认创建为团队 Doc。
- 不通过复制大量正文到 Agent Instructions 绕过 Doc 引用。
- 不在未验证前宣称现有 rondo-sync 已支持 Doc 下发或跨 Workspace ID 自动映射。
