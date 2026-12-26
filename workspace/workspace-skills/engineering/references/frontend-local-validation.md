# Frontend Local Validation 命令映射（DF 业务仓）

> **本文件为前端本地验证命令映射的唯一权威**。本表提供**命令映射**；填不出的项标 UNKNOWN，不虚构。
> repo-registry `validation` overlay 是已登记检查机器 argv/预算的唯一 Owner，本表不重复已登记值；当前无真实仓登记，以下手工命令仍适用。
> 映射对象：DF 前端 Vue 2 + vue-cli-service（webpack 4）业务仓；仓库检出路径 `<runDir>/<repo_path>/`（平铺布局，与根仓同层）。当前明确映射 `repo_id = dataintegration-web`（`repo_path = winning-dps-df-dataintegration-web`）；其余历史 key 按现仓核实，不在 repo-context 中不自动映射。
> 包管理器全面切 pnpm（钉版 `pnpm@12.5.1` 经 corepack；落地方案见根仓 `docs/architecture/Multica前端仓库pnpm落地方案.md`，契约见根仓 AGENTS.md），禁止 npm/yarn。共享执行机**禁止 `nvm use`**（详见下方 Node 版本处置）。

## 工具链事实（DF web 仓同构）

- Vue 2（^2.6.x）+ vue-cli-service + babel；无 TypeScript（无 tsconfig.json）；
- `package.json` scripts（三仓一致）：`serve` / `build` / `WXPserve` / `WXPbuild` / `lint`；
- **无单元测试框架**（无 jest / 无 `test` script）；依赖安装：`pnpm install --frozen-lockfile --prefer-offline`（禁止 npm/yarn）。

## pnpm 止损（M1）

- 开工预检共同入口见 `engineering/SKILL.md`「验证入口」。`ready` 复用安装；`install_required` 才按本文执行一次有界安装；其余状态按输出分类处置，不在 Run 内修全局工具链。
- 保持默认或显式 isolated，安装后 `.modules.yaml` 须为 `nodeLinker: isolated`；禁止 hoisted、共享/软链其他 worktree 的 `node_modules`。Store 只用预检核对同卷，Run 内禁止全量扫描/prune。
- `pnpm exec` 应直接复用本地 ESLint；若再次准备 Corepack、安装依赖或迁移布局，按环境异常处理，不记为“lint 慢”或靠延长超时继续。
- 诊断分类：`shim_corepack` / `store_link` / `dependency_install` / `validation_failed` / `command_timeout` / `daemon_offline`。后两项记 UNKNOWN；环境异常交运维，验证失败按诊断修复。分类只用于诊断与回流，不扩展 Evidence Schema。
- 命令必须有界并记录退出码、耗时、超时层和脱敏日志；同一原因不原样重试，基础设施故障修正后最多重试 1 次。禁止无界后台/轮询及自动重跑整个 Run。

## 检查类型 → 命令映射（在业务仓检出根执行）

| 检查类型 | 命令 | 说明 |
|---|---|---|
| Build / Compile | `pnpm build`（Node 16 下执行，或按处置 A） | 即 `vue-cli-service build --mode prod`；Node 版本处置按下方「Node 版本与 OpenSSL 兼容」 |
| Lint / Static Check | `pnpm exec eslint <改动文件>` | 判定按下方「Lint 基线债判定规则」；**不执行全仓 `pnpm lint`** |
| Targeted Test | UNKNOWN——仓内无测试运行器 | 行为验证走浏览器观察（见 feedback-signals），不虚构；任务级 `ui-verify.spec.json` 经通用 Ego runner 执行时属补充证据，不等于仓内测试框架 |
| Relevant Regression | UNKNOWN——同上 | 受影响页面的浏览器抽查 + 既有 Lint/Build PASS；可复用的回归流程写成任务 spec 复用 |
| Runtime / Contract Check | `pnpm serve` 起本地开发服务器后人工/浏览器验证；或构建 `dist` 后由通用 Ego runner 按任务 spec mock 验证 | 任务声明的运行时验收按此路径；接口契约核对依赖后端联调环境，mock 结果不冒充真实联调 |

## Node 版本与 OpenSSL 兼容

- Vue 2 + webpack 4 仓在 **Node ≥17** 下执行 `pnpm build` 必现 `error:0308010C: digital envelope routines::unsupported`（OpenSSL 3 与 webpack 4 的 md4 hash 不兼容）。这是工具链事实，不是代码缺陷，不得转向诊断源码。
- **先判定运行环境，再选处置（不确定时按共享执行机处理）**：
  - **共享执行机**（multica daemon/agent 运行时——机器上还有其他 agent/人的进程依赖本机 PATH）：
    - **禁止** `nvm use` / `nvm install` / `nvm on/off` 及一切"换全局软链、写注册表 PATH"的版本切换。机理：nvm-windows 的 `nvm use` 重指 `C:\Program Files\nodejs` 软链且需管理员权限；无提权 `nvm use` 曾撕毁软链，导致整机 `node` / `rondo` / `claude` 从 PATH 蒸发、daemon 新 run 全部启动失败。
    - **处置 A（无需 Node 16 在场，通常够用）**：直接用下方 `--openssl-legacy-provider` 备选形态，零版本切换。
    - **处置 B（确需真 Node 16）**：解析版本管理器的版本目录，**单条命令级 PATH 前置**——作用域只有这一条命令，零全局副作用。**契约不写机器路径**，解析顺序：版本枚举确认目标版本已装（nvm-windows `nvm list`）→ 定位版本目录（nvm-windows 为 `<nvm根>\v<版本号>\`，POSIX nvm 为 `$NVM_DIR/versions/node/v<版本号>/bin`）→ bash 单命令形态：

      ```bash
      PATH="<版本目录>:$PATH" pnpm build
      ```

      执行前验证生效：`PATH="<版本目录>:$PATH" node -v` 应回 `v16`；不回则目录推错，禁止猜测重试其他全局操作。
  - **独占开发本机**（确认无 daemon/他人进程依赖本机 PATH）：允许 `nvm use` 直接切版本；仍建议构建完成后切回主版本再交付。
- **备选处置**（运行时无 Node 16，或共享执行机按处置 A）：仅当 `node -v` 主版本 ≥17 时，构建/验证命令前置 `NODE_OPTIONS=--openssl-legacy-provider`（POSIX shell / bash 形态；agent 运行时均走 bash）：

  ```bash
  NODE_OPTIONS=--openssl-legacy-provider pnpm build
  ```

  Node 22 / 24 实测有效。该选项 Node 17 才引入；**Node ≤16 视为未知选项、进程启动即失败，无需且不可加**。
- **Node 分工**：`pnpm install` 用系统默认 Node（pnpm 本体要求 ≥18.12）；构建在 Node 16 下执行（切法按上节分级，共享执行机不得用 `nvm use`）。install 与 build 的 Node 版本不要求一致。
- 适用范围：datamodel-web、devops-web 已实证；其余 DF web 仓按同构推断，首跑验证后回填本表。

## Lint 基线债判定规则

- 仓内存在全仓级既有 lint 债务（如 datamodel-web 全仓 lint 曾实测 ~838 errors）。**全仓 lint 结果不作为判定依据，不执行全仓 `pnpm lint`**。
- 只对**本次改动文件**执行 `pnpm exec eslint <改动文件>`；仅 `git diff` 触及行上的**新增**错误判 FAIL，文件内既有错误忽略。
- 不做 stash / 临时检出对比来自证「债是既有的」——建立改动前基线属被禁止行为；既有债不判 FAIL，亦无需证明。

## 验证深度分级

- **纯展示/隐藏类变更**（仅模板/样式增删，不改交互逻辑、事件与数据流）：开发侧 Required Verification = 改动文件 lint + `pnpm build` + 受影响代码的代码级回归核对；页面人工核查属 Human 验收环节，Engineer 不起浏览器 / `pnpm serve` 环境。
- **行为逻辑变更**（事件、数据流、接口交互有实质变化）：行为与回归验证按上表走浏览器观察路径。
- 无法判定归属时按行为逻辑变更处理，不自行降档。

## 墙钟纪律（减少无效安装/构建等待）

- **安装复用**：以 `dev preflight` 为准；`ready` 跳过安装，`install_required` 才执行 `pnpm install --frozen-lockfile --prefer-offline`，其他状态先按预检分类处置，不靠反复重装试探。
- **一次冻结后批量验证**：代码冻结后对全部改动文件执行一次 `pnpm exec eslint <改动文件>` + 一次 `pnpm build`；源文件未变时复用同一次结果（Evidence 注明命令、退出码与日志位置），不重复执行相同命令。
- **失败只重跑受影响项**：eslint 只针对新增/修改文件；build 失败修复后重跑一次；不要交替反复跑 lint 与 build。

## UI 行为验证（Ego）

仅当按 `frontend-feedback-signals.md` 判定需要浏览器行为证据时使用。分支 `dist` 构建、任务 spec、runner 命令、负向自检、退出码、证据落位与安全边界统一见 `frontend-ui-verification-playbook.md`，本文件不复制第二份执行流程。

## Evidence 五问与记录纪律

每项 Required Verification 的 Evidence 五问与通用记录纪律见 `engineering/references/development-evidence-contract.md`「Evidence 五问与记录纪律」。浏览器行为验证另须记录操作步骤、路由、观察点与截图/记录引用。命令随仓演进失效时更新本表。
