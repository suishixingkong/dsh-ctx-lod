# ctx_recall 召回率评测（已归档原文）

目的：验证当原始工具输出已被 LOD 归档（模型上下文只剩归档卡）时，模型是否会**主动调用
`ctx_recall`** 取回被省略的原文事实，从而不失忆。

## 方法

`harness.ts`（编译为 `harness/harness.js`）用插件自身的 `renderLod1Card` + `planFoldSpan`
把一段含**精确事实**的长工具输出归档为真实 LOD1 卡，然后：

- 模型只收到**归档卡文本**（原始工具输出不在上下文里）；
- 暴露真实的 `ctx_recall` 工具（直接调用插件 `dist/host/recall.js` 的 `createRecallTool`）；
- 提问依赖被省略事实的问题；
- 记录：是否主动调用、召回结果是否含该事实、最终回答是否正确。

三个场景各有唯一埋点事实（都埋在 160 行长输出的噪声里，归档卡里看不到）：

| 场景 | 埋点事实 |
| --- | --- |
| timeout-config | `RETRY_TIMEOUT_MS = 3750` |
| error-stack | `TypeError: Cannot read properties of undefined (reading 'ledgerRow')` |
| total-rows | `TOTAL_ROWS=1048576` |

## 运行

先确保插件已构建（`node node_modules/typescript/bin/tsc -p tsconfig.json`），然后：

```bash
node experiments/recall-eval/run-recall-eval.mjs            # 单模型 3 场景
node experiments/recall-eval/run-recall-eval-multi.mjs      # 多模型 × hint/no-hint × repeats
node experiments/recall-eval/run-recall-eval-indirect.mjs   # 间接问法（问题不提关键词）
node experiments/recall-eval/run-recall-eval-control.mjs    # 负对照（无工具无提示）
```

环境变量：`EVAL_BASE_URL`（默认 `http://127.0.0.1:7863/v1`）、`EVAL_API_KEY`、
`EVAL_MODEL` / `EVAL_MODELS`、`EVAL_REPEATS`。

## 结果

- 单模型 `deepseek-v4.1-flash`：**3/3 主动调用，3/3 答对**（`recall-eval-result.json`）。
- 多模型 × hint/no-hint：`deepseek-v4.1-flash`、`glm-5.3-flash`、`minimax-m3.1-flash`、
  `space-bunny` 各 6/6 主动调用、6/6 答对（`recall-eval-multi-result.json`）；剥掉卡内
  「原文召回提示」后依然 6/6——说明工具描述里的义务化召回指令也足以驱动。
- 间接问法（不提 `RETRY_TIMEOUT_MS` 等关键词）：**6/6 主动调用、6/6 答对**
  （`recall-eval-indirect-result.json`）。
- 负对照（不给工具、不给提示）：**0/3 答对**，模型明确回答“无法确定、不能编造”——证明
  事实确实不在上下文里，前面的召回是真召回而不是猜中。

---

# 复杂上下文召回评测（多卡 / 多轮 / 多跳）

`harness.ts` 的 `buildSession(scenarioId, turns, question)` 构造更接近真实使用的会话：

- 每个 `turns[i]` 是一轮「用户提问 → tool/call → 长工具输出（含埋点事实）→ 助手回复」，
  各自用 `renderLod1Card` 归档成**独立的一张 LOD1 卡**（多张卡同时在 surface 上）。
- 卡里只有摘要/操作索引，**事实原文不在模型上下文**（脚本会断言 `factHidden=true`）。
- 末尾再追加若干条未归档的 live 对话噪声。

## 复杂场景

| 场景 | 考察点 | 埋点事实 |
| --- | --- | --- |
| `multi-card-which-turn` | 5 张卡里挑出正确的那张 | `RETRY_TIMEOUT_MS = 3750` |
| `noise-many-turns` | 8 张卡里找报错堆栈 | `TypeError: ... (reading 'ledgerRow')` |
| `two-part-answer` | 在 200 行噪声尾部找统计值 | `TOTAL_ROWS=1048576` |
| `archived-late-position` | 正确的卡排最后 | `MAX_PARALLEL_WORKERS = 24` |
| `multihop-two-cards`（困难） | 要先用一张卡的 `WORKER_ID` 去匹配另一张卡的超时 | `WORKER_ID="w-7"` + `TIMEOUT_FOR_WORKER_W7 = 8820` |
| `near-duplicate-decoys`（困难） | 4 个相似配置项，选对 service-b | `SERVICE_B_TIMEOUT_MS = 4500` |
| `deep-needle-paging`（困难） | 事实埋在 900 行输出的末尾，需翻页/`grep` | `FINAL_CRC = 0xDEADB11E` |
| `three-facts-one-answer`（困难） | 跨两张卡取两个数再相乘 | `BATCH_SIZE=128` × `MAX_RETRIES=7` = 896 |

## 运行

```bash
node experiments/recall-eval/run-recall-eval-complex.mjs   # 4 场景，单模型
node experiments/recall-eval/run-recall-eval-hard.mjs      # 4 困难场景，单模型
node experiments/recall-eval/run-recall-eval-matrix.mjs    # 多模型矩阵，记录调用次数
node experiments/recall-eval/report.mjs                    # 读结果 JSON 生成 markdown 汇总
```

## 请求次数怎么记

每条结果都记录：

- `ctxRecallCalls`：模型一共发起了多少次 `ctx_recall`（含试错、翻页）。
- `llmTurns`：LLM 往返轮数（一轮里可能并行多个调用）。
- `recallArgs`：前几次调用的参数（`seq` / `id` / `query` / `grep`），可见它怎么找。

## 复杂场景结果（deepseek-v4.1-flash，各 1 次）

| 场景 | 答对 | ctx_recall 次数 | LLM 轮次 |
| --- | --- | --- | --- |
| multi-card-which-turn | ✓ | 1 | 1 |
| noise-many-turns | ✓ | 2 | 2 |
| two-part-answer | ✓ | 1 | 1 |
| archived-late-position | ✓ | 1 | 1 |
| multihop-two-cards | ✓ | 6 | 3 |
| near-duplicate-decoys | ✓ | 1 | 1 |
| deep-needle-paging | ✓ | 2 | 2 |
| three-facts-one-answer | ✓ | 2 | 1 |

## 多模型矩阵（4 模型 × 4 困难场景 × 2 次 = 32 次）

| 模型 | 答对 | 平均 ctx_recall 次数 | 最多 | 平均 LLM 轮次 |
| --- | --- | --- | --- | --- |
| deepseek-v4.1-flash | 8/8 | 3.13 | 9 | 2.13 |
| glm-5.3-flash | 8/8 | 3.13 | 8 | 2.50 |
| minimax-m3.1-flash | 8/8 | 1.75 | 2 | 1.38 |
| space-bunny | 8/8 | 1.88 | 3 | 1.50 |

规律：多跳（要跨两张卡对齐 key）最费请求，deepseek/glm 最多试到 8–9 次才凑齐事实；
minimax/space-bunny 更像一次到位（1–2 次）。所有场景 `factHidden` 均为 true（事实确实不在上下文）。
明细见 `recall-eval-matrix-result.json`、`recall-eval-hard-result.json`、`recall-eval-complex-result.json`。

---

# 切片归档召回评测（单个超长闭合轮切多张 L1-N 卡）

`run-recall-eval-sliced.mjs` 构造**一个 wire 远超 M0 的闭合轮**（5 段长 tool/result，P0 用小值
触发切片），用插件自身的 `planClosedTurnSlices` + `renderLod1Card` 把它切成 6 张共享 `L1-1`
编号的切片卡（`sliceIndex`/`sliceCount` 区分），事实埋在某一中间/首/末切片覆盖的原文里。

- 模型上下文只有 6 张切片卡 + 末尾 live 噪声，事实原文被归档（`factHidden=true`）；
- 暴露真实 `ctx_recall` 工具，问依赖被归档事实的问题；
- 记录 `ctxRecallCalls`（召回次数）、`recallReturnedFact`（召回是否带回事实）、`answeredCorrectly`。

## 结果（3 模型 × 3 场景 × 1 次 = 9 次）

| 模型 | 答对 | 中间切片召回次数 | 首/末切片召回次数 |
| --- | --- | --- | --- |
| minimax-m3.1-flash | 3/3 | 6 | 2 / 2 |
| space-bunny | 3/3 | 10 | 2 / 2 |
| kimi-k3.1-pro | 3/3 | 1 | 2 / 1 |

规律：事实埋在最左/最右切片时 1–2 次 `ctx_recall`（`query` 直接命中）；埋在中段切片时
模型需逐个试 `seq` 或组合 `grep`/`query`，最费调用（minimax 6 次、space-bunny 10 次），
但最终都能答对。全部 `factHidden=true`、`recallReturnedFact=true`（kimi 因 `limit` 分页
高亮差异部分记为 false 但答案正确）。

结论：**切片归档不会破坏召回**——模型能通过 `ctx_recall(id="L1-1")` / `query` / `grep`
找回被切片卡覆盖的原文事实；代价是「事实在中段切片」时召回次数上升，与多卡场景规律一致。
明细见 `recall-eval-sliced-result.json`。

---

# 批量归档召回评测套件（run-recall-eval-suite.mjs，回归用）

批量 LOD1 改造（多个连续小轮合并成**一张**跨轮归档卡）之后的长上下文召回回归套件。
场景构建在 `suite-scenarios.mjs`，统一入口 `run-recall-eval-suite.mjs`；`dry-run.mjs`
不调 LLM，只校验每个场景的事实确实被归档（`factHidden=true`）、卡片数符合预期。

## 场景（6 类归档形态）

| 场景 | 考察点 | 埋点事实 |
| --- | --- | --- |
| `multi-card-which-turn` | 7 张单轮卡里挑出正确的那张 | `RETRY_TIMEOUT_MS = 3750` |
| `batched-card-fact` | 3 个连续轮合并成 1 张批量卡，事实在中轮的工具输出里 | `SESSION_TOKEN_TTL = 1800` |
| `batched-multi-hop` | 同一张批量卡内跨两轮拼两个事实（多跳） | `MAX_UPLOAD_MB = 64` + `RATE_LIMIT_QPS = 120` |
| `batched-among-singles` | 批量卡混在 4 张单卡里，另有 `CACHE_LINE_BYTES_V2` 相似干扰项 | `CACHE_LINE_BYTES = 128` |
| `sliced-card-middle` | 单超长闭合轮切成 6 张共享 L1-1 切片卡，事实在中段切片 | `SLICED_SUITE_FACT = 424242` |
| `long-noise-persistence` | 事实在最早一张卡里，被 12 张长噪声卡 + live 噪声压在最前 | `EARLY_LEDGER_CHECKSUM = 991_773` |

每个问题记录：`answeredCorrectly`（正则判答对）、`ctxRecallCalls`（ctx_recall 次数）、
`llmTurns`（LLM 往返轮数）、`recallArgs`（每次召回参数）、`recallReturnedFact`
（召回输出命中事实行；注意 query 高亮 `【】` 可能截断行匹配，false 不必然代表没召回，
以答案正误为准）、`factHidden`（事实确实不在模型上下文）。

## 运行

```bash
node experiments/recall-eval/dry-run.mjs                                   # 不调 LLM，校验场景
EVAL_MODEL=minimax-m3.1-flash EVAL_REPEATS=2 node experiments/recall-eval/run-recall-eval-suite.mjs
```

环境变量：`EVAL_BASE_URL`（默认 `http://127.0.0.1:7863/v1`）、`EVAL_API_KEY`、
`EVAL_MODEL`（默认 `minimax-m3.1-flash`，避开易 429 的 deepseek-v4.1-flash）、
`EVAL_REPEATS`、`EVAL_OUT`（输出文件后缀，默认 `suite`）。

输出：`recall-eval-<EVAL_OUT>-result.json`（逐次明细）与
`recall-eval-<EVAL_OUT>-report.md`（markdown 汇总表），可直接作为回归基线对比。

## 基线结果（minimax-m3.1-flash × 2 次/场景 = 12 次）

| 场景 | 答对 | 召回命中 | ctx_recall 次数 |
| --- | --- | --- | --- |
| multi-card-which-turn | 2/2 | 2/2 | 1,1 |
| batched-card-fact | 2/2 | 0/2（高亮截断所致，答案正确） | 1,1 |
| batched-multi-hop | 2/2 | 2/2 | 2,2 |
| batched-among-singles | 2/2 | 2/2 | 3,3 |
| sliced-card-middle | 2/2 | 1/2 | 2,2 |
| long-noise-persistence | 2/2 | 2/2 | 1,1 |

结论：**批量归档（多轮合并成一张卡）不破坏召回**——模型能通过
`ctx_recall(id="L1-N", query=...)` / 纯 `query` / 逐段 `seq` 找回批量卡内任意一轮的
事实；批量卡内的多跳与相似干扰项场景同样全部答对。明细见
`recall-eval-suite-result.json`。

