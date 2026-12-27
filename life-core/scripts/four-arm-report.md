# 四组最小验收（设计 v0.8 §9.1）

- embedder: **real-shim** (model=bge-small-zh-v1.5, dim=512, url=http://127.0.0.1:11434) — fakeEmbedder=false
- fixtures: tests/fixtures/recall-bench-30.json + tests/fixtures/four-arm-30.json; questions=30 (semantic 10 / exact 10 / temporal 10)
- repeat=3; itemBudget=3; benchmarkNow=2026-12-25T04:00:00.000Z; sleepNow=2026-12-25T15:40:00.000Z

## 每组指标

| 组 | 配置 | 最终注入命中 | 注入总数 | 错误注入数 | 错误注入率 | recall@3 | 延迟 p50 / p95 | tokens/题 |
|---|---|---|---|---|---|---|---|---|
| A | A 无记忆（地板） | 0/30 (0.0%) | 0 | 0 | 0.0% | 0.0% | 0.2 ms / 0.7 ms | 0.0 |
| B | B 仅 FTS | 12/30 (40.0%) | 12 | 0 | 0.0% | 63.3% | 2.7 ms / 5.1 ms | 17.8 |
| C | C 混合（FTS+向量） | 20/30 (66.7%) | 20 | 0 | 0.0% | 100.0% | 25.6 ms / 61.6 ms | 31.0 |
| D | D 整理后+重启 | 20/30 (66.7%) | 20 | 0 | 0.0% | 100.0% | 23.9 ms / 59.8 ms | 31.2 |

注：`错误注入率 = wrongInjections / injectedTotal`（`wrongInjections` = 被 gate 选中并进入注入、但不属于该题期望 episode/其证据/答案片段的条目数）。按题口径（至少 1 条错误注入的题数）：A=0/30，B=0/30，C=0/30，D=0/30。

各臂主纠正变体旧值复现（注入文本）：A=0/4，B=0/4，C=0/4，D=0/4。

### D 臂整理/重启明细

- sweep: status=succeeded ok=true modelCalls=1 archived=0 decay=20 loss=0 fallback=false entries 25 → 30
- new entries=5 (sleep-written false=0, rate=0) core=0 corePromotedThisRun=0 coreFalse=0 falsePromotionRate=null (no core)
- embedding after restart: status=ready coverage=1 counts={"episodes":30,"candidates":30,"memoryEntries":30,"embeddings":60}
- C embedding: status=ready coverage=1 backfill={"attempted":55,"embedded":55,"skipped":0,"failed":0,"switched":true,"status":"ready","errors":[]}

## 纠正场景（4 例，旧值不得进入最终注入）

| 变体 | 旧值复现（注入） | 旧值出现在 recall 命中 | 新值命中注入 | 说明 |
|---|---|---|---|---|
| A-no-memory | 0/4 | 0/4 | 0/4 | seed=false reembed=false sleep=false |
| B-fts | 0/4 | 0/4 | 1/4 | seed=true reembed=false sleep=false |
| C-hybrid-no-reembed | 0/4 | 0/4 | 1/4 | seed=true reembed=false sleep=false |
| C-hybrid-reembed | 0/4 | 0/4 | 1/4 | seed=true reembed=true sleep=false |
| D-reembed-sleep-restart | 0/4 | 0/4 | 1/4 | seed=true reembed=true sleep=true |

## 误提升对照（辅助探针：+2 个合成坏候选）

- D 式 sweep: status=succeeded, gated_out=2, 写入=5, 写入误提升=0 (rate=0)
- 直接 promote 全部候选: written=32, false=2 (rate=0.0625)

## 门槛

| 门槛 | 实测 | 结果 |
|---|---|---|
| C 最终注入命中 ≥ B | 0.6667 vs 0.4 | 通过 |
| C 错误注入率 ≤ B | 0 vs 0 | 通过 |
| B 纠正后旧值复现 = 0/4 | 0/4 | 通过 |
| D 纠正后旧值复现 = 0/4 | 0/4 | 通过 |
| D 误提升率 < 直接 promote 全部候选对照 | D(entry-level)=0 vs control=0.0625; D core-level=null (core=0) | 通过 |

**判定**: 通过


## gate 准入下限标定（§9.1）

`trust-gate.mjs` 导出 `GATE_ADMISSION_V1 = { minRelevance: 0.50 }`；`capture.js` 的注入 gate 与
`scripts/bench-four-arm.mjs` 传同一个常量。扫描在真 shim（bge-small-zh-v1.5 / 512d，repeat 1，
`/tmp` 副本把 floor 做成 `BENCH_FLOOR` 环境变量）上逐点跑：

| floor | B 命中/注入/错注/错误率 | C 命中/注入/错注/错误率 | 满足 `C.hits≥B.hits && C.wrongRate≤B.wrongRate` |
|---|---|---|---|
| 0.40 | 14/14/0/0 | 28/41/13/0.317 | 否 |
| 0.45 | 13/13/0/0 | 26/27/1/0.037 | 否 |
| 0.46 | 12/12/0/0 | 26/27/1/0.037 | 否 |
| 0.48 | 12/12/0/0 | 24/25/1/0.040 | 否 |
| **0.50** | 12/12/0/0 | 20/20/0/0 | **是（最小）** |
| 0.52 | 11/11/0/0 | 19/19/0/0 | 是 |
| 0.55 | 10/10/0/0 | 19/19/0/0 | 是 |

最小满足阈值 = **0.50**（已写入 `GATE_ADMISSION_V1`；本文件上表为 repeat 3 的最终数字）。

已知代价：floor 0.50 也把“纠正后的新值”过滤掉——纠正变体的「新值命中注入」由 4/4 降为
**1/4**（B/C/D 各 1）；「旧值复现」保持 0/4；5 条门槛仍全部通过（`verdict.pass=true`）。
