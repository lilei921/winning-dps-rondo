[@PR Status Sync Agent](mention://agent/34986774-e980-4695-816b-4266a25a86c9)

【只读验证任务，禁止任何写入】本次仅验证一个技术方案的可行性。请不要执行 PR 状态同步、交付收口、TFS 写回、Issue 状态变更、metadata 写入或任何 Git push/commit。只执行命令、报告结果。

背景：拟把收口根仓来源从 `rondo delivery root-clone`（全量 clone 395MB / 396 秒）改为平台 `multica repo checkout`（daemon bare cache，约 22 秒），并把根仓 HEAD 切到 master 后再走现有收口流程。需要你在真实 daemon task 环境里验证这条链路是否成立。

请按顺序执行并报告：

**第 1 步：确认 task 凭证可用（只报告是否非空，不要输出 token 值）**
```powershell
"daemon_port=" + [bool]$env:MULTICA_DAEMON_PORT
"token=" + [bool]$env:MULTICA_TOKEN
```

**第 2 步：在临时子目录验证平台 checkout 能否在 task 内调用**
```powershell
$v = Join-Path (Get-Location) "verify-checkout"
New-Item -ItemType Directory -Force $v | Out-Null
Push-Location $v
multica repo checkout 'http://tfs2018-web.winning.com.cn:8080/tfs/WN_Data_Platform/DP-01-%E6%95%B0%E6%8D%AE%E4%BB%93%E5%BA%93/_git/winning-platform-monorepo'
"exit=" + $LASTEXITCODE
Get-ChildItem -Force $v | Select-Object -ExpandProperty Name
Pop-Location
```
报告：退出码、返回的 checkout 路径、返回文本中的分支名。

**第 3 步：对第 2 步得到的 checkout 路径（若失败则用 workdir 下已有的 `winning-platform-monorepo`）执行**
```powershell
$p = "<checkout-path>"
git -C $p fetch origin refs/heads/master:refs/remotes/origin/master
git -C $p switch -c master origin/master
git -C $p rev-parse --abbrev-ref HEAD
git -C $p rev-parse --short HEAD
git -C $p merge-base --is-ancestor 5e804cffe8a6594b5f92aca42756c4a80bba2fd0 HEAD
"ancestor_exit=" + $LASTEXITCODE
git -C $p ls-tree --name-only HEAD:openspec/changes/archive | Select-String 'variable-value-scope-query-267307'
```

报告每步退出码和结果摘要（分支名、commit 短 SHA、归档目录名即可），不要粘贴大段日志。

**验证目标**：确认「平台 checkout 可在 task 内调用 → 可切换 HEAD 到 master → 批准 commit `5e804cf…` 与归档 `2026-11-21-variable-value-scope-query-267307` 均在 master 历史中」这条链路成立。

再次强调：只读验证，不修改任何仓库、Issue 或平台状态。
