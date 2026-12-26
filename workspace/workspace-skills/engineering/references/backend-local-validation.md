# Backend Local Validation 命令映射（DF 业务仓）

> **本文件为后端本地验证命令映射的唯一权威**。本表提供**命令映射**；填不出的项标 UNKNOWN，不虚构。
> repo-registry `validation` overlay 是已登记检查机器 argv/预算的唯一 Owner，本表不重复已登记值；当前无真实仓登记，以下手工命令仍适用。
> 当前映射对象：`repo_id = dataintegration`（`repo_path = winning-dps-df-dataintegration`）；仓库检出路径 `<runDir>/<repo_path>/`（平铺布局，与根仓同层）。
> 其他 `repo_key` / `repo_path` 以当前 config 的 registry 为准；未登记映射的仓标 UNKNOWN，不套用本表。

## 开工工具链预检（只读，优先于任何 build/test）

共同入口与调用顺序见 `engineering/SKILL.md`「验证入口」；本文件只定义后端处置：

- 预检只读探测 Java/Maven、`~/.m2/settings.xml`、`<localRepository>`、POM parent 与直接依赖，不改机器环境。
- `offline_ready` → 优先 `mvn -o` / `./mvnw -o`；`needs_online` → 已登记 `online_warmup` 时按 Skill 做一次有界预热，否则按本文件手工命令做同样一次有界恢复。超时立即停止，不后台悬挂/轮询。
- `missing_env`（Java/Maven/本地仓库/POM 缺失）或 `repo_not_checked_out` → 不临时修机器；交人工/运维或按 `next_command` 检出后重跑预检。

### 失败止损（M1）

- `dependency_unavailable`：由 preflight 或离线 Maven 输出确认；只做一次上述有界在线恢复，FAIL/UNKNOWN 停止交人工/运维，不自动重试或轮换离线/在线、Wrapper、`-llr` / Profile。
- `test_failed` 与 `baseline_failed` 分开记录测试、范围和证据；修复后只复跑失败项及必要回归，定向 PASS 不得冒充全量 PASS。
- `command_timeout` / `daemon_offline` 记 UNKNOWN，不改写为测试 FAIL/PASS；保留超时层、Run 和日志事实，交运维处理，不自动重跑整个 Run。
- 命令必须有界；同一原因不原样重试，基础设施故障修正后最多重试 1 次。记录命令、范围、退出码、耗时、超时层和脱敏日志；分类只用于诊断与回流，不扩展 Evidence Schema。

## 仓库覆盖状态

| repo_key | repo_path | 状态 |
|---|---|---|
| `dataintegration` | `winning-dps-df-dataintegration` | 已映射（见下表） |
| `winning-dps-df-dataservice-api` | 以 config registry 为准 | UNKNOWN——未验证命令映射；先 `dev preflight` + 仓内 README/任务声明，不虚构命令 |
| `winning-platform-monorepo` | 以 config registry 为准 | UNKNOWN——未验证命令映射；同上 |

## 工具链事实（dataintegration）

- Maven 多模块（父 POM packaging=pom），Java 8（`<java.version>1.8</java.version>`）；
- 仓内带 Maven Wrapper：`mvnw` / `mvnw.cmd`（Windows 用 `mvnw.cmd`）；
- JUnit 依赖存在于 `datasource-greenplum`、`task-df`、`task-http` 等模块（测试基础设施可用，但非全模块有测试）。

## 检查类型 → 命令映射

| 检查类型 | 命令（在业务仓检出根执行） | 说明 |
|---|---|---|
| Build / Compile | `./mvnw -q compile -DskipTests`（全量）或 `./mvnw -q -pl <module> -am compile -DskipTests`（定向） | 定向编译大幅省时；`-am` 带依赖模块 |
| Targeted Test | `./mvnw -pl <module> test -Dtest=<TestClass>` | 模块无测试时改用备选 Signal（见 feedback-signals） |
| Relevant Regression | `./mvnw -pl <module> -am test` | 按变更风险扩大范围（允许先窄后宽） |
| Lint / Static Check | Spotless 格式化：`mvn -o -B -pl <module> spotless:check '-DspotlessFiles=.*<类名>[.]java'`（调用纪律见下节） | 已配置 spotless-maven-plugin（`-Dspotless.skip=true` / `-Pskip-spotless` 可跳过） |
| Runtime / Contract Check | UNKNOWN——需任务级声明（如 API 契约测试的运行方式） | 按 `task_refs` 声明的验证方式执行 |

## Windows 构建/格式化调用纪律

> 以下为已验证可用形态，禁止重新试错。

### spotlessFiles 是 regex，不是 glob

- `-DspotlessFiles=**/EtlTextWriteBoundaryTest.java` → `Dangling meta character '*' near index 0`（glob 写法必败）。
- 正确形态：`-DspotlessFiles=.*<类名>[.]java`（`.*` 前缀 + `[.]` 转义点号）。

### PowerShell / cmd 引号传递

- PowerShell 下 `-D` 参数用**单引号**包裹：`'-DspotlessFiles=.*X[.]java'`。
- cmd /c 双引号下传长 alternation（`.*(A|B|C…)`）实测被拆坏（引号残留报错）；多文件**不要**拼单条组合表达式。

### 逐文件 vs 单批的选择

- 单文件：`mvn -o -B -pl <module> spotless:apply '-DspotlessFiles=.*<类名>[.]java'`。
- 多文件：PowerShell 循环逐文件执行：

  ```powershell
  foreach ($c in @('ClassA','ClassB')) { mvn -o -B -pl <module> spotless:apply "-DspotlessFiles=.*$c[.]java" }
  ```

- 定向测试（单引号传 `-D`）：

  ```powershell
  mvn -B -pl <module> test '-Dtest=<TestClass>' '-Dsurefire.failIfNoSpecifiedTests=false' '-Dspotless.skip=true' '-Djacoco.skip=true'
  ```

## 运维清单（发版/首次运行前，人工执行；Agent 不代办）

- Java / Maven 基线可用（`java -version`、`mvn -version`），版本与工程基线一致；
- `~/.m2/settings.xml` 存在且 mirror / `<localRepository>` 有效（或确认使用 `~/.m2/repository`）；
- 本地仓库目录存在可写，必需 parent/直接依赖已 `install`；首次在线补依赖必须有界并止于超时；
- 环境变更走运维工单：不临时修改机器 Java/Maven/settings/本地仓库；发版前对目标项目资源/工作区资产跑 sync + 回读核验。

## 墙钟纪律（减少无效编译/等待）

- **preflight 离线优先**：`offline_ready` 时所有 `mvn` / `mvnw` 均带 `-o`（`-pl <module> -am` 定向）；不要无 `-o` 触发远端依赖检查等待。
- **定向编译、避免重复全量**：改动仅涉及部分模块时用 `-pl <module> -am compile -DskipTests`；代码冻结后完整构建/测试各执行一次并引用其结果（Evidence 注明命令、退出码与日志位置），不交替反复跑相同命令；无源码变更不重跑同一命令（不要无故 `clean`）。
- **失败只重跑受影响模块**：测试/spotless 按改动模块与文件定位（`-Dtest=<TestClass>`、逐文件 spotless），修复后只重跑该模块。

## Evidence 五问与记录纪律

每项 Required Verification 的 Evidence 五问与通用记录纪律见 `engineering/references/development-evidence-contract.md`「Evidence 五问与记录纪律」。命令随仓演进失效时更新本表。
