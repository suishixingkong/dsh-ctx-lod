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
