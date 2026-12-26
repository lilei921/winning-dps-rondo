执行一次工作日晚间 TFS 补标。读取 `<本 Agent platform-sync Skill 目录>/config/sync-config.json`，配置分支、WIQL、停止与报告规则见 `platform-sync/references/tag-batch.md`。

```bash
rondo query --wiql "<按补标 reference 渲染的 WIQL>"
rondo tfs tag-batch --ids <查询命中的逗号分隔 id 清单> --add "<tag_batch.tag>"
```

仅在 reference 允许写入时执行第二条命令；结果与残留按该 reference 如实汇报。
