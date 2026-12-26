# Analysis Approval Scope 契约

本文件由 contracts 维护，是 `approval_scope` 自动批策略声明的唯一权威。

`approval_scope`（可选，自动批策略声明）：`{affected_repos[], affected_paths["<repo>:<路径>"], estimate{lines,files}, touches_contract, touches_permission_or_route, touches_data_or_migration, zero_behavior_change?, acceptance_criteria_present?}`——Analyst 据实申报，审批桥 policy 机器核验（路径 glob/阈值/一票否决）；**缺失或非法 = 自动批一律转人工门**（不明即不放行），不阻断人工审批流；申报须与 `conclusion.scope` 一致，不得为命中自动批而缩小声明。
