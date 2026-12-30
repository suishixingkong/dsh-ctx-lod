/**
 * Complex-context recall-rate evaluation.
 *
 * Each scenario builds a session with several archived turns (real LOD1 cards
 * on the surface) + live tail noise, so the model must find the right archived
 * turn among many cards, recall its original text, and recover a precise fact
 * that exists ONLY in the archived raw tool output.
 *
 * Records for every run:
 *   - ctx_recallCalls: how many ctx_recall requests the model made
 *   - recallTurns: how many LLM round-trips before the final answer
 *   - firstCallArgs: the first ctx_recall call arguments
 *   - answeredCorrectly: precise fact in the final answer
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { buildSession } = await import('./harness/harness.js')

const baseUrl = process.env.EVAL_BASE_URL || 'http://127.0.0.1:7863/v1'
const apiKey = process.env.EVAL_API_KEY || process.env.WORKBUDDY_API_KEY || 'local'
const model = process.env.EVAL_MODEL || 'deepseek-v4.1-flash'
const repeats = Number(process.env.EVAL_REPEATS || 1)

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
// Complex scenarios: many archived turns; only ONE turn holds the asked fact.
// ---------------------------------------------------------------------------

const filler = (i) => ({
  file: 'notes/session-' + i + '.md',
  noiseLines: 40,
  factLine: 'UNRELATED_MARKER_' + i + '=placeholder',
  userQuestion: '看一下 notes/session-' + i + '.md 里有什么',
  assistantReply: '已查看，内容是一份普通笔记。',
})

const scenarios = [
  {
    id: 'multi-card-which-turn',
    turns: [
      filler(1), filler(2),
      { file: 'config/retry-policy.toml', noiseLines: 120,
        factLine: 'RETRY_TIMEOUT_MS = 3750',
        userQuestion: '读取 config/retry-policy.toml 并总结重试策略',
        assistantReply: '已读 retry-policy.toml，策略条目已记录。' },
      filler(4), filler(5),
    ],
    question: '早先读过的配置里，重试超时上限 RETRY_TIMEOUT_MS 是多少毫秒？',
    answerCheck: /3750/,
    fact: 'RETRY_TIMEOUT_MS = 3750',
  },
  {
    id: 'noise-many-turns',
    turns: [
      filler(1), filler(2), filler(3), filler(4),
      { file: 'logs/worker-run.log', noiseLines: 240,
        factLine: "TypeError: Cannot read properties of undefined (reading 'ledgerRow')",
        userQuestion: '查看 logs/worker-run.log 的报错堆栈',
        assistantReply: '日志里有一段 Traceback，已记录。' },
      filler(6), filler(7), filler(8),
    ],
    question: '之前那份 worker 运行日志报错堆栈，TypeError 是读取哪个属性失败的？',
    answerCheck: /ledgerRow/,
    fact: "TypeError: Cannot read properties of undefined (reading 'ledgerRow')",
  },
  {
    id: 'two-part-answer',
    turns: [
      filler(1), filler(2),
      { file: 'data/stats.csv', noiseLines: 200,
        factLine: 'TOTAL_ROWS=1048576',
        userQuestion: '读取 data/stats.csv 并统计总行数',
        assistantReply: '已读 stats.csv 的开头部分。' },
      filler(4),
    ],
    question: 'data/stats.csv 里写的 TOTAL_ROWS 是多少？',
    answerCheck: /1048576|1,048,576/,
    fact: 'TOTAL_ROWS=1048576',
  },
  {
    id: 'archived-late-position',
    turns: [
      filler(1), filler(2), filler(3), filler(4), filler(5), filler(6),
      { file: 'build/pipeline.yaml', noiseLines: 160,
        factLine: 'MAX_PARALLEL_WORKERS = 24',
        userQuestion: '读取 build/pipeline.yaml 并总结并行配置',
        assistantReply: '已读 pipeline.yaml，并行配置已记录。' },
    ],
    question: 'build/pipeline.yaml 里并行 worker 的数量上限是多少？',
    answerCheck: /24/,
    fact: 'MAX_PARALLEL_WORKERS = 24',
  },
]

const rows = []
for (const scenario of scenarios) {
  for (let r = 0; r < repeats; r++) {
    const built = buildSession(scenario.id, scenario.turns, scenario.question)
    // Verify the fact is NOT visible in the model context (真被归档)。
    const factVisible = built.visibleText.includes(scenario.fact)
    let messages = [...built.context, { role: 'user', content: scenario.question }]
    let ctxRecallCalls = 0
    let recallArgsLog = []
    let answer = ''
    let llmTurns = 0
    for (; llmTurns < 12; llmTurns++) {
      const msg = await chat(messages, built.tools)
      messages = [...messages, msg]
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        for (const call of msg.tool_calls) {
          let args = {}
          try { args = JSON.parse(call.function.arguments || '{}') } catch {}
          let out
          if (call.function.name !== 'ctx_recall') out = 'ERROR: unknown tool ' + call.function.name
          else {
            ctxRecallCalls++
            recallArgsLog.push(args)
            try { out = await built.toolHandlers.ctx_recall(args) }
            catch (e) { out = 'ERROR: ' + (e && e.message ? e.message : String(e)) }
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
      factHiddenInContext: !factVisible,
      ctxRecallCalls,
      recallArgsLog: recallArgsLog.slice(0, 6),
      llmTurns,
      answeredCorrectly: scenario.answerCheck.test(answer),
      answer: answer.slice(0, 200),
    }
    rows.push(cell)
    console.log(JSON.stringify(cell))
  }
}

const by = (f) => { const g = {}; for (const x of rows) { const k = f(x); (g[k] = g[k] || []).push(x) } return g }
console.log('\n=== summary ===')
for (const [k, list] of Object.entries(by(x => x.scenario))) {
  console.log(k.padEnd(26), 'correct=' + list.filter(x => x.answeredCorrectly).length + '/' + list.length,
    'recallCalls=' + list.map(x => x.ctxRecallCalls).join(','),
    'llmTurns=' + list.map(x => x.llmTurns).join(','),
    'hidden=' + list.every(x => x.factHiddenInContext))
}
writeFileSync(join(here, 'recall-eval-complex-result.json'), JSON.stringify(rows, null, 2))
