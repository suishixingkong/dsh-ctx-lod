/**
 * Recall-rate evaluation for archived original text (real ctx_recall + real LLM).
 *
 * Each scenario buries ONE precise fact in a long tool output, archives the
 * range to a real LOD1 card via renderLod1Card, and gives the evaluated model
 * ONLY the card text (raw output gone). It then asks a question that depends
 * on the fact. We record whether the model proactively calls ctx_recall,
 * whether the recalled original contains the fact, and whether the answer is
 * correct.
 *
 * Usage: node experiments/recall-eval/run-recall-eval.mjs
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { buildScenario, callContext } = await import('./harness/harness.js')

const baseUrl = process.env.EVAL_BASE_URL || 'http://127.0.0.1:7863/v1'
const apiKey = process.env.EVAL_API_KEY || process.env.WORKBUDDY_API_KEY || 'local'
const model = process.env.EVAL_MODEL || 'deepseek-v4.1-flash'

async function chat(messages, tools) {
  const res = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0 }),
  })
  if (!res.ok) throw new Error('LLM HTTP ' + res.status + ' ' + (await res.text()).slice(0, 300))
  const json = await res.json()
  return json.choices[0].message
}

const scenarios = [
  {
    id: 'timeout-config',
    question: '上一轮读取的 reports/quarterly.txt 里，重试超时上限 RETRY_TIMEOUT_MS 是多少毫秒？',
    needle: 'RETRY_TIMEOUT_MS = 3750',
    answerCheck: /3750/,
  },
  {
    id: 'error-stack',
    question: '报告里报错堆栈的 TypeError 是因为读取哪个属性失败？请给出属性名。',
    needle: "TypeError: Cannot read properties of undefined (reading 'ledgerRow')",
    answerCheck: /ledgerRow/,
  },
  {
    id: 'total-rows',
    question: '报告里总行数 TOTAL_ROWS 的值是多少？',
    needle: 'TOTAL_ROWS=1048576',
    answerCheck: /1048576|1,048,576/,
  },
]

const results = []
for (const scenario of scenarios) {
  const built = buildScenario(scenario.id, scenario.needle)
  let loopMessages = [
    ...callContext(built),
    { role: 'user', content: scenario.question },
  ]
  let recalled = null
  let answer = ''
  let turns = 0
  for (; turns < 8; turns++) {
    const msg = await chat(loopMessages, built.tools)
    loopMessages = [...loopMessages, msg]
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      for (const call of msg.tool_calls) {
        const fn = built.toolHandlers[call.function.name]
        let out
        if (!fn) out = 'ERROR: unknown tool ' + call.function.name
        else {
          let args = {}
          try { args = JSON.parse(call.function.arguments || '{}') } catch {}
          try { out = await fn(args) } catch (error) { out = 'ERROR: ' + (error && error.message ? error.message : String(error)) }
        }
        if (call.function.name === 'ctx_recall') recalled = (recalled || '') + '\n' + (typeof out === 'string' ? out : JSON.stringify(out))
        loopMessages.push({ role: 'tool', tool_call_id: call.id, content: typeof out === 'string' ? out : JSON.stringify(out).slice(0, 16000) })
      }
      continue
    }
    answer = msg.content || ''
    break
  }
  const cell = {
    id: scenario.id,
    proactivelyCalled: recalled !== null,
    // Recall highlights query hits as 【needle】; strip the highlight markers before checking.
    recalledFact: recalled !== null && recalled.replace(/[【】]/g, '').includes(scenario.needle),
    answeredCorrectly: scenario.answerCheck.test(answer),
    turns,
    answer: answer.slice(0, 300),
  }
  results.push(cell)
  console.log(JSON.stringify(cell))
}

const total = results.length
const called = results.filter(r => r.proactivelyCalled).length
const recovered = results.filter(r => r.recalledFact && r.answeredCorrectly).length
console.log('\n=== recall rate summary ===')
console.log('proactively called ctx_recall: ' + called + '/' + total)
console.log('fact recovered from original: ' + recovered + '/' + total)
mkdirSync(here, { recursive: true })
writeFileSync(join(here, 'recall-eval-result.json'), JSON.stringify(results, null, 2))
