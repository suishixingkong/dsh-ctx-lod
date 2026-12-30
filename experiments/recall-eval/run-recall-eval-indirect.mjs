/**
 * Harder arm: the question does NOT name the needle string. The model must
 * infer from a natural question that it needs a fact omitted by the archive.
 * (e.g. "上次那个报告里，重试超时设的是多少？" instead of naming RETRY_TIMEOUT_MS)
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { buildScenario, callContext } = await import('./harness/harness.js')

const baseUrl = process.env.EVAL_BASE_URL || 'http://127.0.0.1:7863/v1'
const apiKey = process.env.EVAL_API_KEY || process.env.WORKBUDDY_API_KEY || 'local'
const model = process.env.EVAL_MODEL || 'deepseek-v4.1-flash'
const repeats = Number(process.env.EVAL_REPEATS || 2)

async function chat(messages, tools) {
  const res = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0 }),
  })
  if (!res.ok) throw new Error('LLM HTTP ' + res.status)
  return (await res.json()).choices[0].message
}

// Indirect questions: no config key names, no "traceback" jargon.
const scenarios = [
  { id: 'timeout-config', question: '上次读取季度报告时，重试机制的超时时间上限是多少？', needle: 'RETRY_TIMEOUT_MS = 3750', answerCheck: /3750/ },
  { id: 'error-stack', question: '那份报告导出时程序崩溃了，它读取哪个字段时抛出的异常？', needle: "TypeError: Cannot read properties of undefined (reading 'ledgerRow')", answerCheck: /ledgerRow/ },
  { id: 'total-rows', question: '那份季度报告里记录的数据总行数是多少？', needle: 'TOTAL_ROWS=1048576', answerCheck: /1048576|1,048,576/ },
]

const rows = []
for (const s of scenarios) {
  for (let r = 0; r < repeats; r++) {
    const built = buildScenario(s.id, s.needle)
    let loopMessages = [...callContext(built), { role: 'user', content: s.question }]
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
          if (!fn) out = 'ERROR: unknown tool'
          else {
            let args = {}
            try { args = JSON.parse(call.function.arguments || '{}') } catch {}
            try { out = await fn(args) } catch (e) { out = 'ERROR: ' + e.message }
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
      scenario: s.id, repeat: r,
      proactivelyCalled: recalled !== null,
      recalledFact: recalled !== null && recalled.replace(/[【】]/g, '').replace(/\s+/g, '').includes(s.needle.replace(/\s+/g, '')),
      answeredCorrectly: s.answerCheck.test(answer),
      turns, answer: answer.slice(0, 200),
    }
    rows.push(cell)
    console.log(JSON.stringify(cell))
  }
}
const n = rows.length
console.log('\nindirect-question arm: called=' + rows.filter(r => r.proactivelyCalled).length + '/' + n
  + ' correct=' + rows.filter(r => r.answeredCorrectly).length + '/' + n)
writeFileSync(join(here, 'recall-eval-indirect-result.json'), JSON.stringify(rows, null, 2))
