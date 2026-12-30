/**
 * Hard complex-context recall evaluation.
 *
 * Adds difficulty dimensions on top of the multi-card harness:
 *   - MULTI-HOP: the answer requires facts from TWO different archived turns
 *     (e.g. an error's request id + a config value), forcing several recalls.
 *   - NEAR-DUPLICATE DECOYS: several cards contain similar-looking facts with
 *     different values; only the one named by the question is correct.
 *   - NEEDLE DEEP IN LONG OUTPUT: fact sits near the END of a very long output
 *     so the first page does not contain it (forces paging with offset/nextSeq).
 *
 * Records ctxRecallCalls (how many ctx_recall requests), llmTurns, and whether
 * the final answer is exactly right.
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

const noisyTurn = (name, lines, fact, q, a) => ({ file: name, noiseLines: lines, factLine: fact, userQuestion: q, assistantReply: a })

const scenarios = [
  {
    id: 'multihop-two-cards',
    // Fact A in card 2, fact B in card 5; answer = A keyed by B's id.
    turns: [
      noisyTurn('notes/a.md', 30, 'A_ONLY_DECOY=1', '看 a.md', '已看。'),
      noisyTurn('config/worker.toml', 120, 'WORKER_ID = "w-7"', '读 worker.toml', '已读 worker 配置。'),
      noisyTurn('notes/c.md', 30, 'C_ONLY_DECOY=3', '看 c.md', '已看。'),
      noisyTurn('notes/d.md', 30, 'D_ONLY_DECOY=4', '看 d.md', '已看。'),
      noisyTurn('logs/summary.log', 160, 'TIMEOUT_FOR_WORKER_W7 = 8820', '读 summary.log 的超时设置', '已读日志。'),
    ],
    question: 'worker id 为 w-7 的那个 worker，它的超时上限是多少？',
    answerCheck: /8820/,
    facts: ['WORKER_ID = "w-7"', 'TIMEOUT_FOR_WORKER_W7 = 8820'],
  },
  {
    id: 'near-duplicate-decoys',
    turns: [
      noisyTurn('config/service-a.toml', 80, 'SERVICE_A_TIMEOUT_MS = 1500', '读 service-a 配置', '已读 A。'),
      noisyTurn('config/service-b.toml', 80, 'SERVICE_B_TIMEOUT_MS = 4500', '读 service-b 配置', '已读 B。'),
      noisyTurn('config/service-c.toml', 80, 'SERVICE_C_TIMEOUT_MS = 9000', '读 service-c 配置', '已读 C。'),
      noisyTurn('config/service-d.toml', 80, 'SERVICE_D_TIMEOUT_MS = 12000', '读 service-d 配置', '已读 D。'),
    ],
    question: 'service-b 的超时其实是配置里的哪个值（毫秒）？不要被其它服务的值干扰。',
    answerCheck: /4500/,
    facts: ['SERVICE_B_TIMEOUT_MS = 4500'],
  },
  {
    id: 'deep-needle-paging',
    turns: [
      { file: 'logs/huge-dump.log', noiseLines: 900,
        factLine: 'FINAL_CRC = 0xDEADB11E',
        userQuestion: '读 logs/huge-dump.log', assistantReply: '日志很长，已读。' },
    ],
    question: 'logs/huge-dump.log 末尾的 FINAL_CRC 校验值是什么？',
    answerCheck: /DEADB11E/i,
    facts: ['FINAL_CRC = 0xDEADB11E'],
  },
  {
    id: 'three-facts-one-answer',
    turns: [
      noisyTurn('build/params.env', 140, 'BATCH_SIZE = 128', '读 params.env', '已读。'),
      noisyTurn('build/limits.env', 140, 'MAX_RETRIES = 7', '读 limits.env', '已读。'),
      noisyTurn('build/network.env', 140, 'PORT_RANGE_START = 6100', '读 network.env', '已读。'),
    ],
    question: '同时用到 build/params.env 的 BATCH_SIZE 和 build/limits.env 的 MAX_RETRIES，两个数字相乘是多少？',
    answerCheck: /896/,
    facts: ['BATCH_SIZE = 128', 'MAX_RETRIES = 7'],
  },
]

const rows = []
for (const scenario of scenarios) {
  for (let r = 0; r < repeats; r++) {
    const built = buildSession(scenario.id, scenario.turns, scenario.question)
    const hidden = !built.visibleText.includes(scenario.facts[0]) && scenario.facts.every(f => !built.visibleText.includes(f))
    let messages = [...built.context, { role: 'user', content: scenario.question }]
    let calls = 0
    let argsLog = []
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
            calls++
            argsLog.push(args)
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
      scenario: scenario.id, model, repeat: r,
      factHidden: hidden,
      ctxRecallCalls: calls,
      recallArgs: argsLog.slice(0, 8),
      llmTurns,
      answeredCorrectly: scenario.answerCheck.test(answer),
      answer: answer.slice(0, 240),
    }
    rows.push(cell)
    console.log(JSON.stringify(cell))
  }
}

console.log('\n=== summary ===')
for (const s of scenarios) {
  const list = rows.filter(x => x.scenario === s.id)
  console.log(s.id.padEnd(24), 'correct=' + list.filter(x => x.answeredCorrectly).length + '/' + list.length,
    'recallCalls=' + list.map(x => x.ctxRecallCalls).join(','),
    'llmTurns=' + list.map(x => x.llmTurns).join(','),
    'hidden=' + list.every(x => x.factHidden))
}
writeFileSync(join(here, 'recall-eval-hard-result.json'), JSON.stringify(rows, null, 2))
