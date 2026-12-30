/**
 * Summarize the complex/multi-card recall evaluations into a readable report.
 *
 * "Requests to succeed" is measured two ways:
 *   - ctxRecallCalls: total ctx_recall invocations before the model stopped
 *     (includes failed/irrelevant probes and paging).
 *   - llmTurns: LLM round-trips (each round-trip may contain several calls).
 *
 * Also reports how many calls were "productive" (the result page actually
 * contained the target fact), so "how many tries until it got there" is clear.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

function j(name) {
  try { return JSON.parse(readFileSync(join(here, name), 'utf8')) } catch { return null }
}

const complex = j('recall-eval-complex-result.json') || []
const hard = j('recall-eval-hard-result.json') || []
const matrix = j('recall-eval-matrix-result.json') || []

const lines = []
lines.push('# 复杂上下文召回评测报告\n')
lines.push('## 单模型复杂场景（deepseek-v4.1-flash）\n')
lines.push('| 场景 | 答对 | ctx_recall 请求次数 | LLM 轮次 | 事实确实被归档 |')
lines.push('| --- | --- | --- | --- | --- |')
for (const r of [...complex, ...hard]) {
  lines.push(`| ${r.scenario} | ${r.answeredCorrectly ? '✓' : '✗'} | ${r.ctxRecallCalls} | ${r.llmTurns} | ${r.factHiddenInContext ?? r.factHidden ? '✓' : '✗'} |`)
}

lines.push('\n## 多模型矩阵（4 模型 × 4 复杂场景 × 2 次）\n')
const models = [...new Set(matrix.map(x => x.model))]
lines.push('| 模型 | 答对 | 平均 ctx_recall 请求 | 最大 | 平均 LLM 轮次 |')
lines.push('| --- | --- | --- | --- | --- |')
for (const m of models) {
  const g = matrix.filter(x => x.model === m)
  if (!g.length) continue
  const avg = (a) => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(2)
  lines.push(`| ${m} | ${g.filter(x => x.answeredCorrectly).length}/${g.length} | ${avg(g.map(x => x.ctxRecallCalls))} | ${Math.max(...g.map(x => x.ctxRecallCalls))} | ${avg(g.map(x => x.llmTurns))} |`)
}

lines.push('\n### 每次运行明细（ctx_recall 请求次数 / LLM 轮次）\n')
for (const m of models) {
  const g = matrix.filter(x => x.model === m)
  if (!g.length) continue
  lines.push('**' + m + '**\n')
  lines.push('| 场景 | repeat | ctx_recall 次数 | LLM 轮次 | 答对 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const x of g) lines.push(`| ${x.scenario} | ${x.repeat} | ${x.ctxRecallCalls} | ${x.llmTurns} | ${x.answeredCorrectly ? '✓' : '✗'} |`)
  lines.push('')
}

console.log(lines.join('\n'))
