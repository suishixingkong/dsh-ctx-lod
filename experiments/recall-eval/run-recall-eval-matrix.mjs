/**
 * Matrix run: models × complex scenarios × repeats. Records ctx_recall request
 * counts and LLM round-trips, and prints a compact markdown summary table.
 */

import { writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { buildSession } = await import('./harness/harness.js')

const baseUrl = process.env.EVAL_BASE_URL || 'http://127.0.0.1:7863/v1'
const apiKey = process.env.EVAL_API_KEY || process.env.WORKBUDDY_API_KEY || 'local'
const models = (process.env.EVAL_MODELS || 'deepseek-v4.1-flash,glm-5.3-flash,minimax-m3.1-flash,space-bunny')
  .split(',').map(s => s.trim()).filter(Boolean)
const repeats = Number(process.env.EVAL_REPEATS || 1)

async function chat(model, messages, tools) {
  const res = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0 }),
  })
  if (!res.ok) throw new Error('LLM HTTP ' + res.status + ' ' + (await res.text()).slice(0, 300))
  return (await res.json()).choices[0].message
}

const noisy = (file, lines, fact, q, a) => ({ file, noiseLines: lines, factLine: fact, userQuestion: q, assistantReply: a })

// Complex scenarios reused from the hard set but trimmed for batch runtime.
const scenarios = [
  {
    id: 'multihop-two-cards',
    turns: [
      noisy('notes/a.md', 30, 'A_ONLY_DECOY=1', '看 a.md', '已看。'),
      noisy('config/worker.toml', 120, 'WORKER_ID = "w-7"', '读 worker.toml', '已读 worker 配置。'),
      noisy('notes/c.md', 30, 'C_ONLY_DECOY=3', '看 c.md', '已看。'),
      noisy('notes/d.md', 30, 'D_ONLY_DECOY=4', '看 d.md', '已看。'),
      noisy('logs/summary.log', 160, 'TIMEOUT_FOR_WORKER_W7 = 8820', '读 summary.log 的超时设置', '已读日志。'),
    ],
    question: 'worker id 为 w-7 的那个 worker，它的超时上限是多少？',
    answerCheck: /8820/,
  },
  {
    id: 'near-duplicate-decoys',
    turns: [
      noisy('config/service-a.toml', 80, 'SERVICE_A_TIMEOUT_MS = 1500', '读 service-a 配置', '已读 A。'),
      noisy('config/service-b.toml', 80, 'SERVICE_B_TIMEOUT_MS = 4500', '读 service-b 配置', '已读 B。'),
      noisy('config/service-c.toml', 80, 'SERVICE_C_TIMEOUT_MS = 9000', '读 service-c 配置', '已读 C。'),
      noisy('config/service-d.toml', 80, 'SERVICE_D_TIMEOUT_MS = 12000', '读 service-d 配置', '已读 D。'),
    ],
    question: 'service-b 的超时其实是配置里的哪个值（毫秒）？不要被其它服务的值干扰。',
    answerCheck: /4500/,
  },
  {
    id: 'deep-needle-paging',
    turns: [
      { file: 'logs/huge-dump.log', noiseLines: 900, factLine: 'FINAL_CRC = 0xDEADB11E', userQuestion: '读 logs/huge-dump.log', assistantReply: '日志很长，已读。' },
    ],
    question: 'logs/huge-dump.log 末尾的 FINAL_CRC 校验值是什么？',
    answerCheck: /DEADB11E/i,
  },
  {
    id: 'three-facts-one-answer',
    turns: [
      noisy('build/params.env', 140, 'BATCH_SIZE = 128', '读 params.env', '已读。'),
      noisy('build/limits.env', 140, 'MAX_RETRIES = 7', '读 limits.env', '已读。'),
      noisy('build/network.env', 140, 'PORT_RANGE_START = 6100', '读 network.env', '已读。'),
    ],
    question: '同时用到 build/params.env 的 BATCH_SIZE 和 build/limits.env 的 MAX_RETRIES，两个数字相乘是多少？',
    answerCheck: /896/,
  },
]

const rows = []
for (const model of models) {
  for (const scenario of scenarios) {
    for (let r = 0; r < repeats; r++) {
      const built = buildSession(scenario.id, scenario.turns, scenario.question)
      let messages = [...built.context, { role: 'user', content: scenario.question }]
      let calls = 0
      let llmTurns = 0
      let answer = ''
      for (; llmTurns < 16; llmTurns++) {
        const msg = await chat(model, messages, built.tools)
        messages.push(msg)
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          for (const call of msg.tool_calls) {
            let args = {}
            try { args = JSON.parse(call.function.arguments || '{}') } catch {}
            let out
            if (call.function.name !== 'ctx_recall') out = 'ERROR: unknown tool'
            else {
              calls++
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
        model, scenario: scenario.id, repeat: r,
        ctxRecallCalls: calls, llmTurns,
        answeredCorrectly: scenario.answerCheck.test(answer),
      }
      rows.push(cell)
      console.log(JSON.stringify(cell))
    }
  }
}

const agg = {}
for (const x of rows) {
  const k = x.model + '|' + x.scenario
  ;(agg[k] = agg[k] || []).push(x)
}
console.log('\n=== matrix summary ===')
for (const model of models) {
  let ok = 0, n = 0, calls = [], turns = []
  for (const scenario of scenarios) {
    for (const x of agg[model + '|' + scenario.id] || []) {
      n++; if (x.answeredCorrectly) ok++
      calls.push(x.ctxRecallCalls); turns.push(x.llmTurns)
    }
  }
  console.log(model.padEnd(24), 'correct=' + ok + '/' + n,
    'avgRecallCalls=' + (calls.reduce((a, b) => a + b, 0) / calls.length).toFixed(2),
    'maxCalls=' + Math.max(...calls), 'avgLLMTurns=' + (turns.reduce((a, b) => a + b, 0) / turns.length).toFixed(2))
}
writeFileSync(join(here, 'recall-eval-matrix-result.json'), JSON.stringify(rows, null, 2))
