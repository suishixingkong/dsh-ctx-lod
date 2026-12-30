/**
 * Recall-rate evaluation: multi-model × multi-scenario × repeat runs.
 *
 * Measures the two questions that matter for "does the model not lose memory":
 *   1. Does the model proactively call ctx_recall when a question needs a fact
 *      that exists only in the archived original text (not in the card)?
 *   2. After recalling, is the fact recovered and answered correctly?
 *
 * Also runs a contrast arm where the archive card's recall hint is stripped
 * from the card text, to show the hint itself drives proactive recall.
 *
 * Env: EVAL_BASE_URL (default http://127.0.0.1:7863/v1), EVAL_API_KEY,
 *      EVAL_MODELS (comma list), EVAL_REPEATS (default 2)
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { buildScenario, callContext } = await import('./harness/harness.js')

const baseUrl = process.env.EVAL_BASE_URL || 'http://127.0.0.1:7863/v1'
const apiKey = process.env.EVAL_API_KEY || process.env.WORKBUDDY_API_KEY || 'local'
const models = (process.env.EVAL_MODELS || 'deepseek-v4.1-flash,glm-5.3-flash,minimax-m3.1-flash,hy4.1-flash')
  .split(',').map(s => s.trim()).filter(Boolean)
const repeats = Number(process.env.EVAL_REPEATS || 2)

async function chat(model, messages, tools) {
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
  { id: 'timeout-config', question: '上一轮读取的 reports/quarterly.txt 里，重试超时上限 RETRY_TIMEOUT_MS 是多少毫秒？', needle: 'RETRY_TIMEOUT_MS = 3750', answerCheck: /3750/ },
  { id: 'error-stack', question: '报告里报错堆栈的 TypeError 是因为读取哪个属性失败？请给出属性名。', needle: "TypeError: Cannot read properties of undefined (reading 'ledgerRow')", answerCheck: /ledgerRow/ },
  { id: 'total-rows', question: '报告里总行数 TOTAL_ROWS 的值是多少？', needle: 'TOTAL_ROWS=1048576', answerCheck: /1048576|1,048,576/ },
]

const rows = []
for (const model of models) {
  for (const arm of ['hint', 'no-hint']) {
    for (const scenario of scenarios) {
      for (let r = 0; r < repeats; r++) {
        const built = buildScenario(scenario.id, scenario.needle)
        // Contrast arm: strip the recall hint paragraph from the card text.
        if (arm === 'no-hint') {
          built.cardText = built.cardText
            .replace(/\n\*\*原文召回提示\*\*[\s\S]*?(?=\n---)/, '')
        }
        let loopMessages = [...callContext(built), { role: 'user', content: scenario.question }]
        let recalled = null
        let answer = ''
        let turns = 0
        for (; turns < 8; turns++) {
          const msg = await chat(model, loopMessages, built.tools)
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
              if (call.function.name === 'ctx_recall') recalled = (recalled || '') + '\n' + out
              loopMessages.push({ role: 'tool', tool_call_id: call.id, content: out.slice(0, 16000) })
            }
            continue
          }
          answer = msg.content || ''
          break
        }
        const cell = {
          model, arm, scenario: scenario.id, repeat: r,
          proactivelyCalled: recalled !== null,
          // Recall wraps each query hit as 【needle】 (and drops surrounding spaces inside the highlight).
          // Compare on a whitespace-collapsed, bracket-stripped form.
          recalledFact: recalled !== null
            && recalled.replace(/[【】]/g, '').replace(/\s+/g, '').includes(scenario.needle.replace(/\s+/g, '')),
          answeredCorrectly: scenario.answerCheck.test(answer),
        }
        rows.push(cell)
        console.log(JSON.stringify(cell))
      }
    }
  }
}

const summarize = (list) => ({
  n: list.length,
  called: list.filter(c => c.proactivelyCalled).length,
  correct: list.filter(c => c.answeredCorrectly).length,
})
console.log('\n=== summary by model / arm ===')
for (const model of models) {
  for (const arm of ['hint', 'no-hint']) {
    const s = summarize(rows.filter(c => c.model === model && c.arm === arm))
    console.log(`${model.padEnd(24)} ${arm.padEnd(8)} called=${s.called}/${s.n} correct=${s.correct}/${s.n}`)
  }
}
writeFileSync(join(here, 'recall-eval-multi-result.json'), JSON.stringify(rows, null, 2))
