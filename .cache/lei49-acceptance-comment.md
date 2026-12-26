[@PR Status Sync Agent](mention://agent/34986774-e980-4695-816b-4266a25a86c9)

本轮为「根仓切换方案」真实验收，允许执行完整收口（finalize prepare → TFS writeback → finalize complete）。

要求：
1. 使用最新 Skill/命令：根仓统一通过 `rondo delivery root-prepare --issue LEI-49 --config "<config-path>"` 准备。Rondo 会在 Task workdir 的受控子目录内调用平台 `multica repo checkout` 并切换到 `analysis.source.branch`（本 Issue 为 `main`），不要再执行全量 `git clone`。
2. 记录并报告 `root-prepare` 的耗时、返回的 `root_repo`、当前 HEAD 分支与 commit。
3. 按 `issue-closeout` Skill 顺序执行 Prepare、TFS Writeback、Complete；只有实际回写 `result=PASS` 后才结束。
4. 分组结束或根仓不再使用后，执行 `rondo delivery root-cleanup --root-repo "<root_repo>" --token "<cleanup_token>"` 释放所有权标记；不得删除平台 worktree 或 daemon 已检出的目录。
5. 最后简要报告：各阶段结果、根仓准备耗时、是否存在额外 Git clone、待处理事项。
