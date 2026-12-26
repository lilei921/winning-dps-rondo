# Frontend UI Verification Playbook（通用 Ego runner + 任务级 spec）

> **本文件为前端 Ego UI 验证流程的唯一权威**。执行前先读 `frontend-local-validation.md` 与 `frontend-feedback-signals.md`。通用引擎/runner 受管于 `engineering/scripts/ui-verify/`；**不再维护逐页 `packs/` 场景包**，任务只提供一份声明式 `ui-verify.spec.json`（任务产物，不进入平台 Skill 资产、不随 Skill 同步）。

## 1. 分层：通用引擎与任务规格分离

| 层 | 位置 | 职责 |
|---|---|---|
| 通用引擎 | `engineering/scripts/ui-verify/engine.ego.mjs` | 隔离 TaskSpace、页面、Fetch mock、origin 守卫、声明式 DSL 执行、断言、截图、报告与泄漏扫描；**不得含任何业务页面/路由/选择器/品牌硬编码** |
| 单入口 runner | `engineering/scripts/ui-verify/run.mjs` | 参数与 spec 严格校验、静态 `dist` 服务、调用 `ego-browser nodejs`、超时/重试、报告校验、负向故障门槛、单行 JSON stdout |
| 校验器/Schema | `engineering/scripts/ui-verify/helpers/spec-validator.mjs`、`engineering/scripts/ui-verify/schema/ui-verify.spec.schema.json` | 纯 JSON 白名单校验、选择器/模板归一化、截图覆盖与故障引用检查、sha256 specHash |
| 任务 spec | `<任务证据目录或临时目录>/ui-verify.spec.json` | 本次任务的 baseUrl、mock、选择器、集合、场景步骤、断言、截图点、负向故障；从已批准契约/验收条件推导，不由当前实现倒推 |

**禁止**：在 Skill 内为本任务新增页面脚本、pack 目录、可执行业务代码；修改受管引擎/runner 只能作为独立 Skill 变更评审并重新同步。

## 2. 前置：宿主托管的隔离 Ego

- 仅非 headless GUI 的 Ego lite（无 MCP server）；浏览器实例由**宿主/运维预启动**，Agent 不在一次 Run 内启停 Ego 或清理其 profile。
- 必须使用独立隔离 profile（试点为 `D:/ego-pilot/profile`，不得删除/清空，否则需重新 onboarding）和唯一 `--ego-server-name`；不得触碰默认/个人浏览器 profile、默认服务、个人 Local State。
- 先用宿主约定确认隔离服务可用（好用的健康检查由宿主负责）；服务不可用、无桌面会话或端口被占时**停止并回退**，不得隐式 PASS、不得自行拉起或无限重试。
- runner 固定使用 `ego-browser nodejs --session ...` 驱动该命名服务，`run.mjs` 结束时会清理自己创建的 TaskSpace（非 PASS 时另做兜底清理）。

## 3. 何时使用 Ego（按任务类型）

| 任务类型 | 验证策略 | Ego/spec |
|---|---|---|
| 纯展示/样式/文案小改 | lint + build + 代码核对；人工核查 | 不强制；不新增 spec |
| 表单/校验/弹窗/列表/筛选/权限可见性等行为 | mock 接口 + 关键路径断言 + 截图 | 条件可用时使用任务 spec；当前需基于前端分支工作树构建的 `dist` |
| 新页面/新流程 | 先尝试最小任务 spec 覆盖关键用户路径 | 表达不了则回退 Chrome/CDP 或人工验收，不编造 pack |
| Bug 修复/复现 | 尽量用 spec 固定复现断言 | 条件允许时保留修复前 FAIL / 修复后 PASS；不可复现如实说明局限 |
| 视觉/布局/响应式 | 进入关键状态截图 + 人工/视觉确认 | 默认不做像素级硬门禁 |
| 富文本/Canvas/拖拽/文件上传等复杂控件 | 通用动作能表达则写 spec | 不能表达时回退组件 adapter/其他浏览器路径，不写临时脚本绕过 |
| 前后端契约/多仓 | Ego 只验前端分支在契约 mock 下的行为 | 后端测试、契约检查与真实联调另走各自流程；mock 结果不得冒充真实联调 |
| Ego 不可用/无桌面/服务异常 | 回退 Chrome/CDP 或人工，并如实记录 | 标记回退原因，不伪造 PASS |

**不是所有任务都要 Ego**：若现有 lint/build/测试或代码核对已足够证明本次改动行为，按 `frontend-feedback-signals.md` 选最小可靠信号，不为了走流程而写 spec。

## 4. 工作流（与 rondo/Multica 对齐）

1. **开工与分诊**：沿用 `rondo dev brief` / `rondo dev start`；确认任务 `task_refs`、工作树与改动范围。按上表判定是否需要 Ego；需要时阅读本 playbook。
2. **构建前端分支产物**：在任务对应的前端仓分支/worktree 构建 `dist`（命令与 Node/OpenSSL 处置见 `frontend-local-validation.md`），记录实际 `git branch` 与 `git rev-parse HEAD`。Ego 只读取该 `dist`，不执行任何 git 写操作。
3. **编写任务 spec**：从已批准契约/验收条件推导期望；放在任务证据目录或临时目录（不得写入受管 Skill、不得包含真实凭据/PAT/cookie）。spec 必须纯 JSON，符合白名单（见下节）。至少包含关键正向断言；涉及可注入故障/高风险场景时同时声明负向故障与 `expectedFailedScenarios`。
4. **单入口执行**：在本任务工作目录执行一条命令（路径以 `dev brief`/`delivery next` 输出的 `skill_root` 为准，不扫描 `find /`、不读 `node_modules`）：

   ```bash
   node "<skill_root>/scripts/ui-verify/run.mjs" \
     --spec "<任务 spec 绝对路径>" \
     --serve-dir "<前端分支工作树 dist 目录>" \
     --ego-server-name "<宿主预启动的隔离 Ego 服务名>" \
     --branch "<实际前端分支>" \
     --commit "<实际 HEAD SHA>" \
     --out-dir "<证据/临时输出目录>"
   ```

   - `--base-url` 可覆盖 spec 中的本地地址（需要与静态服务匹配时）；未传 `--serve-dir` 时假定目标已由宿主/本地 dev server 提供。
   - 正向模式为默认；负向自检追加 `--mode negative --negative-fault <spec 中声明的 fault 名>`。
   - `--timeout-ms` 默认 120000（10000–300000）；`--max-retries` 仅允许 0 或 1，默认 1，仅有界重试**基础设施 ERROR**，断言 FAIL 绝不重试。
   - 默认只允许 localhost/`127.0.0.1`/`[::1]`；确需额外本地主机时用 `--allow-host`（逗号分隔），不得外连未知地址。

5. **只消费 stdout 单行 JSON**：关注 `verdict`、`failedScenarios[].key/failedChecks`、`specId/specHash`、`reportPath`、`screenshotsDir`、`logPath`、`attempts`、`durationMs`。退出码：`0 PASS`、`1 FAIL`、`2 ERROR`。
   - `FAIL`：业务断言未通过；在预算内修复业务代码后重跑（同一次修复只做必要重跑，不无限循环）。
   - `ERROR`：输入/schema/spec 校验、环境、引擎/报告有效性问题；按 `error` 定位，基础设施类可重试至多 1 次，spec/输入/负向门槛类不可重试。
   - **负向模式**：仅当实际失败场景集合与 `expectedFailedScenarios` 完全一致、整体 verdict 为 `FAIL` 才算自检通过（runner 会把它转为正常验收结果）；不匹配或未 FAIL 一律 `ERROR`（退出码 2），视为验证失效，停止并上报，不得当作 PASS。
6. **证据落位**：将实际命令、退出码、耗时、`specId/specHash`、分支/commit、报告/截图/日志引用写入 `local_validation` 与 Evidence（字段契约见 `development-evidence-contract.md`）；报告/截图/日志目录不得提交到业务仓。spec 如按评审策略需入库存档，另行管理，不属于 Skill 同步范围。
7. **清理**：runner 成功后自行 `task.finish({keep:[]})` 清理 TaskSpace；失败路径尽量清理并在报告注明。隔离 Ego 实例、profile 与端口由宿主统一管理，Agent 不杀全局进程、不清空 profile。

## 5. spec 白名单与安全约束

- **纯 JSON、严格 schema**：字段、动作、选择器、断言和故障类型以 `engineering/scripts/ui-verify/schema/ui-verify.spec.schema.json` 与校验器为唯一机器定义；未知项一律 `ERROR`，禁止 `eval`、任意 JS、`require`/`import`、脚本 URL、模板块嵌套或 key 注入。本文件不维护第二份字段清单。
- **URL/访问边界**：baseUrl 与绝对跳转仅允许本地或显式白名单 HTTP(S) 主机，禁止 URL 内嵌凭据；baseUrl 不以 `/` 结尾或带 query/hash 时按校验错误处理。越界请求记录在 `requests.blocked`。
- **mock-only**：接口由 spec `mocks[]` 声明；`secrets[]`、`initialStorage` 只放测试值。报告与日志执行泄漏扫描，发现真实凭据或 Bearer/JWT/PAT 样式内容即 `ERROR`。
- **可维护规格**：复杂选择器沉淀到 spec 的 `selectors` 字典复用；使用声明式等待而非固定 sleep。每个故障必须声明 `expectedFailedScenarios`，且场景 key 必须存在。
- **截图**：`screenshots` 声明的每个文件名必须且只能被一个 `screenshot` 步骤捕获；截图必须真实落盘且有有效字节。

## 6. 报告与自动验收门（runner + 引擎）

每次运行输出目录包含 `report.json`、`verify.log`、`screenshots/`、`server.log`、`ego-attempt-N.log`、`spec.effective.json`。stdout 摘要与报告字段以 runner 实际输出与报告校验结果为准，本文不复制报告字段清单。

引擎自动检查至少覆盖：

- `task.finish({keep:[]})` 实际被调用且返回 `ok=true`；
- 被守卫拦截的越界请求列表为空；
- 所有声明的截图均已捕获、文件存在且字节数有效；
- mock 无错误且 mock 命中数大于 0；
- 负向模式下声明的故障已实际注入（CSS 类故障有样式标记，请求类故障有 `faultCalls` 记录）；
- 统一 JSON 报告结构完整、可回读，且不含测试凭据/真实凭据样式内容（报告与日志双向扫描）。

`verdict` 只有 `PASS`（所有场景与自动检查通过）、`FAIL`（存在业务断言失败）、`ERROR`（spec/环境/引擎/报告有效性/负向门槛问题）三种。任何 FAIL 或 ERROR 都不得记为 PASS。

## 7. 常见错误与修复方向

| 现象 | 处理 |
|---|---|
| spec 校验 `ERROR`，未知字段/动作/模板 token/外部 URL | 修正 spec；严禁绕过校验器或改 runner 放宽白名单 |
| 负向门槛 `ERROR`：实际失败集合与 expected 不一致 | 检查故障选择器/注入是否覆盖目标；先修 spec 或引擎缺陷（需评审），不得直接改 expected 迁就结果 |
| `blocked` 非空 | 检查页面是否请求了外部域名；补 mock/改本地资源，不放宽 white list 除非确有授权 |
| 凭据泄漏扫描失败 | 立即停止，确认 spec 中 `secrets`/`initialStorage` 是否含真实凭据或 mock 值进入报告/日志；清理后重跑 |
| 请求未被 mock/断言超时 | 先看 `requests.apiCalls` 与 `mocked` 判断路径/方法匹配；缺少 mock 端点优先补 spec，而不是关闭 Fetch |
| Ego 服务不可用/超时 | 回退 Chrome/CDP 或人工路径并记录原因；不自行启动/重启宿主隔离服务、不触碰个人 profile |
| 业务断言 FAIL | 区分是契约理解错误还是实现缺陷；按已批准契约修正实现或 spec，重跑一次并更新证据 |

## 8. 记录纪律

- Evidence 必须可复核：命令、退出码、`specHash`、分支/commit、报告与截图路径；没有实际执行的步骤不得写成已验证。
- 工具预算：目标 UI 验证阶段 ≤8 分钟、≤15 次工具调用；不探查 `node_modules` 内部实现，不重复读取已取得的命令输出（摘要用 `--compact` 等既有方式）。
- 负向自检可按风险选择；新增模板/高风险改动建议至少声明一个通用故障，并同时记录正向与负向执行证据。
