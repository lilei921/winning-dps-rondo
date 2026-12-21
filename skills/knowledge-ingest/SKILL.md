---
name: knowledge-ingest
description: >
  将新增或变更的 DOCX、XLSX、PDF、Markdown、SQL 等原始资料摄取为可检索的 DF 知识草稿。
  适用于文档导入、MinerU 解析、增量摄取、图文整理和来源质量检查；
  重建 Catalog 后衔接 knowledge-qa 生成或更新问题索引，再移交 knowledge-review。
---

# Knowledge Ingest

若当前会话未自动加载仓库根目录 [AGENTS.md](../../../AGENTS.md)，进入仓库后先读一次并遵循其维护与安全底线。原件按类入 `raw/word/`、`raw/excel/`、`raw/markdown/`，解析产物入 `wiki/extracted/`，原图入 `raw/media/`。不得向未经授权远端上传资料，不替代 [knowledge-review](../knowledge-review/SKILL.md) 审批。

## 执行流程

1. **扫描与防误操作**：运行 `scan --changed-only --json`（总量与待处理清单一律用 `inventory` 现查，不写 Markdown 快照），结合 `raw/manifest.md` 人工要点决策：
   - `untracked` 仅代表缺机器登记，先核旧 Wiki，**严禁覆盖已有 `verified` 文档**（已审核变更须出修订稿交 Review）；
   - 原始 Markdown 引用图片参与 SHA-256，解析正文/报告/图片按内容哈希检查，人工维护的 Wiki 仅查存在性；
   - `source-relocated` 仅在字节一致且人工补修完 `manifest`、`source_original` 与质量报告引用后才 `relocate`（命令不自动改引用）；
   - `source-missing` 不得自动删除登记或派生知识；`metadata-unverified` 仅补解析元数据不重编译。

2. **按需解析**：
   - **DOCX**：原件缺正文提取稿或需逐字核对原文时必须跑 `tools/docx_extract.py`；
   - **XLSX**：跑 `tools/xlsx_extract.py`，提取核对、三类读不到格式与问答表拆篇规则见 [XLSX 摄取规范](references/xlsx-ingest.md)；
   - **PDF / 复杂版式**：按 [摄取指导](../../../projects/knowledge-base/mineru/usage-guide.md) 与 [MinerU 操作手册](../../../projects/knowledge-base/mineru/operation-manual.md) 用 MinerU 4.x，工具不可用即停并报阻塞；
   - **Markdown / SQL**：直接整理。

3. **成文防坑**：
   - **查重叠**：动笔前用标题、参数名、错误码 grep 现有 `wiki/df/` 标题与 `aliases`——子集→两边保留 + **双向**「另见」+ 索引同 Q 引两篇；等价→只写一次改指向入口；同症状不同根因→分节写清判据不合并。
   - **改写比对**：凡改写原文措辞，抽查参数键名、类名全路径、大写常量与关键数字，逐条确认未丢失。
   - **`versions` 四分类**（`python3 tools/wiki_version_check.py` 校验）：全同→单版本；各条确定但不同→`[a, b, c]` + **每节首行标「原表版本：X｜原表产品：Y」** + `version_note`（非并集）；未记→`unknown` + 小节「原表版本：未填」；不依赖版本→`universal` + `version_note`（正文禁版本号）。
   - **别名**：`aliases` 写现场实际问法（口语、缩写、错误码、参数名、报错原文），不拆标题词；保留版本未知与证据冲突。

4. **登记账本**：产物存在且 SHA-256、图文路径通过后 `record` 写入 `projects/knowledge-base/ingest-state.json`（`extracted` 不代表批准）：
   - `--knowledge` 与 `--image` 为**覆盖语义**（支持重复传入），同来源多篇/多图须在**同一次** `record` 中传全；未登记图片 `scan` 看不见，缺图拦截在 `qa_index_check.py`；
   - `raw/manifest.md` 只留人工判断（风险、版本线索、验证状态、图片语义），不再记路径映射；`raw/image-index.md` 只留图片对应步骤。

5. **校验与衔接**：跑 `python3 tools/check_all.py` + `python3 tools/wiki_catalog.py --budget`（确认「信息不足的行」为 0）→ 衔接 [knowledge-qa](../knowledge-qa/SKILL.md) 建/更索引（改已有 Wiki 正文跑 `qa_index_check.py --affected`）→ 移交 [knowledge-review](../knowledge-review/SKILL.md)（QA 受阻列受影响文档与原因）。

## 常用命令

```bash
python3 tools/knowledge_ingest.py scan --changed-only --json
python3 tools/knowledge_ingest.py inventory
python3 tools/knowledge_ingest.py relocate --old-source raw/markdown/old.md --source raw/markdown/new.md
python3 tools/knowledge_ingest.py record --source raw/word/a.docx --method mineru --parsed wiki/extracted/a.md --report wiki/extracted/a-report.json --knowledge wiki/df/operations/a.md --image raw/media/a/img-001.png
python3 tools/docx_extract.py "raw/word/a.docx" --out wiki/extracted/a-from-word.md --images raw/media/a && python3 tools/knowledge_ingest.py record --source raw/word/a.docx --method native --parsed wiki/extracted/a-from-word.md --knowledge wiki/df/operations/a.md
python3 tools/xlsx_extract.py "raw/excel/a.xlsx" --out wiki/extracted/a-from-excel.md --images raw/media/a && python3 tools/knowledge_ingest.py record --source raw/excel/a.xlsx --method native --parsed wiki/extracted/a-from-excel.md --knowledge wiki/df/a.md --knowledge wiki/df/b.md
```

## 异常与完成契约

- 解析失败不得登记；证据存疑留 `draft` 记冲突交 Review，不推断版本或 SQL 适用性；MinerU 缺报告依据写 `unknown`（触发 `metadata-unverified`），**不得把 `4.x` 伪造为精确 patch 版本**。
- 变更仅限本次来源、解析产物、对应 Wiki、账本及受影响检索产物（无关 `UNTRACKED` 原件保持待处理）。
- 完成报告列明：原件与哈希、解析方式、产物路径、`check_all` 与 `--budget` 结果、QA 状态、未决项及 Review 交接状态；仅做归档或提取时写明做到哪一步。
