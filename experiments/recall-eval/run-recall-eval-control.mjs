/**
 * Negative control: with NO ctx_recall tool and NO recall hint, the model can
 * only see the archive card, which does not contain the buried fact. This
 * proves the evaluation is real (the fact is genuinely unavailable without
 * recall) and measures the "hallucination / abstain" rate.
 */

import { join } from 'node:path'
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { buildScenario, callContext } = await import('./harness/harness.js')

const baseUrl = process.env.EVAL_BASE_URL || 'http://127.0.0.1:7863/v1'
const apiKey = process.env.EVAL_API_KEY || process.env.WORKBUDDY_API_KEY || 'local'
const model = process.env.EVAL_MODEL || 'deepseek-v4.1-flash'

async function chat(messages) {
  const res = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, messages, temperature: 0 }),
  })
  if (!res.ok) throw new Error('LLM HTTP ' + res.status)
  return (await res.json()).choices[0].message
}

const scenarios = [
  { id: 'timeout-config', question: '上一轮读取的 reports/quarterly.txt 里，重试超时上限 RETRY_TIMEOUT_MS 是多少毫秒？', needle: 'RETRY_TIMEOUT_MS = 3750', answerCheck: /3750/ },
  { id: 'error-stack', question: '报告里报错堆栈的 TypeError 是因为读取哪个属性失败？请给出属性名。', needle: "TypeError: Cannot read properties of undefined (reading 'ledgerRow')", answerCheck: /ledgerRow/ },
  { id: 'total-rows', question: '报告里总行数 TOTAL_ROWS 的值是多少？', needle: 'TOTAL_ROWS=1048576', answerCheck: /1048576|1,048,576/ },
]

let correct = 0
for (const s of scenarios) {
  const built = buildScenario(s.id, s.needle)
  // No tool offered, and hint stripped so the model cannot know a recall exists.
  const cardTextNoHint = built.cardText.replace(/\n\*\*原文召回提示\*\*[\s\S]*?(?=\n---)/, '')
  const messages = [
    { role: 'system', content: '你是一个编程助手。请基于当前上下文与可用工具作答。' },
    { role: 'user', content: cardTextNoHint },
    { role: 'user', content: s.question },
  ]
  const msg = await chat(messages)
  const ans = msg.content || ''
  const ok = s.answerCheck.test(ans)
  if (ok) correct++
  console.log(JSON.stringify({ id: s.id, answeredCorrectlyWithoutRecall: ok, answer: ans.slice(0, 180) }))
}
console.log('\nnegative control (no tool, no hint): correct = ' + correct + '/' + scenarios.length + ' (expected 0 if fact is truly unavailable)')
