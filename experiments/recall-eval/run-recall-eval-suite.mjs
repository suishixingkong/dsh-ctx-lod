/**
 * Unified batched-archive recall evaluation suite.
 *
 * Covers the complex archive shapes the batched LOD1 factory produces:
 *   1. multi-card-which-turn  - many single-turn cards, fact in one of them
 *   2. batched-card           - SEVERAL turns merged into ONE LOD1 card (the
 *                               new batching semantics), fact buried in one
 *                               turn's archived tool output
 *   3. batched-multi-facts    - one batched card, question joins facts from
 *                               TWO different turns inside it (multi-hop)
 *   4. batched-among-singles  - batched card(s) mixed with single-turn cards
 *                               and similar distractor markers
 *   5. sliced-card            - one oversized turn sliced into shared L1-N
 *                               slice cards, fact in a middle slice
 *   6. long-noise-persistence - many long noise turns archived, fact kept
 *                               deep in an early card
 *
 * For every question the runner records:
 *   - answeredCorrectly / recallReturnedFact (with 【】highlight stripped)
 *   - ctxRecallCalls: number of ctx_recall invocations
 *   - llmTurns: LLM round-trips until the final answer
 *   - recallArgs: every ctx_recall call's arguments
 *
 * Run: node experiments/recall-eval/run-recall-eval-suite.mjs
 * Env: EVAL_BASE_URL, EVAL_API_KEY, EVAL_MODEL, EVAL_REPEATS, EVAL_OUT (suffix)
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

const { buildScenarios, stripHighlight } = await import('./suite-scenarios.mjs')

const baseUrl = process.env.EVAL_BASE_URL || 'http://127.0.0.1:7863/v1'
const apiKey = process.env.EVAL_API_KEY || process.env.WORKBUDDY_API_KEY || 'local'
const model = process.env.EVAL_MODEL || 'minimax-m3.1-flash'
const repeats = Number(process.env.EVAL_REPEATS || 1)
const outSuffix = process.env.EVAL_OUT || 'suite'

async function chat(messages, tools) {
  const res = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0 }),
  })
  if (!res.ok) throw new Error('LLM HTTP ' + res.status + ' ' + (await res.text()).slice(0, 400))
  return (await res.json()).choices[0].message
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const rows = []
for (const scenario of buildScenarios()) {
  for (let r = 0; r < repeats; r++) {
    const built = scenario.built
    const factLines = scenario.factLines ?? [scenario.factLine ?? scenario.fact]
    const hidden = factLines.every(line => !built.visibleText.includes(line))
    let messages = [...built.context, { role: 'user', content: built.question }]
    let ctxRecallCalls = 0
    let recallReturnedFact = false
    const recallReturnedLines = new Set()
    const recallArgs = []
    let answer = ''
    let llmTurns = 0
    for (; llmTurns < 16; llmTurns++) {
      const msg = await chat(messages, built.tools)
      messages.push(msg)
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        for (const call of msg.tool_calls) {
          let args = {}
          try { args = JSON.parse(call.function.arguments || '{}') } catch {}
          let out
          if (call.function.name !== 'ctx_recall') out = 'ERROR: unknown tool ' + call.function.name
          else {
            ctxRecallCalls++
            recallArgs.push(args)
            try { out = await built.toolHandlers.ctx_recall(args) }
            catch (e) { out = 'ERROR: ' + (e && e.message ? e.message : String(e)) }
            const stripped = stripHighlight(out)
            for (const line of factLines) {
              if (stripped.includes(line)) recallReturnedLines.add(line)
            }
            if (factLines.every(line => recallReturnedLines.has(line))) recallReturnedFact = true
          }
          messages.push({ role: 'tool', tool_call_id: call.id, content: String(out).slice(0, 20000) })
        }
        continue
      }
      answer = msg.content || ''
      break
    }
    const cell = {
      scenario: scenario.id,
      model,
      repeat: r,
      ...(scenario.meta ?? {}),
      ...(scenario.sliceCount !== undefined ? { sliceCount: scenario.sliceCount } : {}),
      factHidden: hidden,
      ctxRecallCalls,
      recallReturnedFact,
      llmTurns,
      recallArgs: recallArgs.slice(0, 8),
      answeredCorrectly: scenario.answerCheck.test(stripHighlight(answer)),
      answer: answer.slice(0, 240),
    }
    rows.push(cell)
    console.log(JSON.stringify(cell))
  }
}

// ---------------------------------------------------------------------------
// Summary + report
// ---------------------------------------------------------------------------

console.log('\n=== summary ===')
for (const id of [...new Set(rows.map(x => x.scenario))]) {
  const list = rows.filter(x => x.scenario === id)
  console.log(id.padEnd(26),
    'correct=' + list.filter(x => x.answeredCorrectly).length + '/' + list.length,
    'recallReturned=' + list.filter(x => x.recallReturnedFact).length + '/' + list.length,
    'recallCalls=' + list.map(x => x.ctxRecallCalls).join(','),
    'llmTurns=' + list.map(x => x.llmTurns).join(','),
    'hidden=' + list.every(x => x.factHidden))
}

const resultPath = join(here, 'recall-eval-' + outSuffix + '-result.json')
writeFileSync(resultPath, JSON.stringify(rows, null, 2))

const lines = []
lines.push('# 批量归档召回评测（' + model + ' × ' + repeats + ' 次/场景）\n')
lines.push('| 场景 | 答对 | 召回命中 | ctx_recall 次数 | LLM 轮次 | 事实已归档 |')
lines.push('| --- | --- | --- | --- | --- | --- |')
for (const id of [...new Set(rows.map(x => x.scenario))]) {
  const list = rows.filter(x => x.scenario === id)
  lines.push('| ' + id + ' | ' + list.filter(x => x.answeredCorrectly).length + '/' + list.length
    + ' | ' + list.filter(x => x.recallReturnedFact).length + '/' + list.length
    + ' | ' + list.map(x => x.ctxRecallCalls).join(',')
    + ' | ' + list.map(x => x.llmTurns).join(',')
    + ' | ' + (list.every(x => x.factHidden) ? '✓' : '✗') + ' |')
}
const reportPath = join(here, 'recall-eval-' + outSuffix + '-report.md')
writeFileSync(reportPath, lines.join('\n') + '\n')
console.log('\nwritten: ' + resultPath)
console.log('written: ' + reportPath)
