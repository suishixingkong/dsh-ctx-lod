/**
 * 切片归档召回评测：单个远超 M0 的闭合轮被切成多张共享 L1-N 的切片卡，
 * 事实埋在某一中间切片覆盖的原文里，测模型能否通过 ctx_recall(id="L1-N")
 * 或 query 找回事实。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

const { createRecallTool } = await import('../../dist/host/index.js')
const { renderLod1Card } = await import('../../dist/core/lod1.js')
const { planFoldSpan } = await import('../../dist/core/spans.js')
const { planClosedTurnSlices } = await import('../../dist/core/closed-turn-slices.js')
const { estimateTokens } = await import('../../dist/core/tokens.js')
const { wireEventText } = await import('../../dist/core/lod1.js')
const { renderRecallResult } = await import('../../dist/host/recall.js')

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

/**
 * 构造一个「单个闭合轮」：user + 多段长 tool/result（每段都是 wire 可见的 CJK noise，
 * 其中一段埋了唯一事实），然后 turn/end。用 planClosedTurnSlices 把整轮切成 n 张
 * 共享 L1-1 的切片卡，全部上屏。事实只存在于被归档的原文里。
 */
function buildSlicedSession(opts) {
  const { factSegment, segmentCount, factLine, noiseChars, p0Tokens } = opts
  let seqCounter = 0
  const ev = (type, data) => ({ type, seq: seqCounter++, time: 1_700_000_000_000 + seqCounter, data })
  const events = []
  const surfaceNodes = [] // 上屏后的 surface（切片卡 + 末尾 live）

  // 单轮
  events.push(ev('turn/start', { turn: 1 }))
  const user = ev('user/message', { id: 'u0', role: 'user', content: [{ type: 'text', text: '分析报告数据并给出结论' }], source: { kind: 'user' } })
  events.push(user)

  // 多段 tool/result，每段是长 noise（wire 可见），其中一段埋事实
  const turnRawNodes = [user.seq]
  const filler = '数'.repeat(noiseChars) // CJK，0.65/字
  for (let s = 0; s < segmentCount; s++) {
    const callId = 'call_' + s
    events.push(ev('tool/call', { turn: 1, step: s + 1, callId, name: 'read', arguments: JSON.stringify({ segment: s }) }))
    turnRawNodes.push(events[events.length - 1].seq)
    const body = (s === factSegment ? factLine + '\n' : '') + '段落' + s + ' ' + filler
    events.push(ev('tool/result', { turn: 1, step: s + 1, message: { id: 'r' + s, role: 'tool', toolCallId: callId, content: [{ type: 'text', text: body }], source: { kind: 'tool', callId } } }))
    turnRawNodes.push(events[events.length - 1].seq)
  }
  const asst = ev('assistant/message', { turn: 1, step: segmentCount + 1, message: { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '已读取所有数据。' }], source: { kind: 'model', provider: 'eval', model: 'eval' } }, stream: [] })
  events.push(asst)
  turnRawNodes.push(asst.seq)
  events.push(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }))

  // 计算 wire token，规划切片
  const nodeTokens = turnRawNodes.map(seq => estimateTokens(wireEventText(events[seq])))
  const slices = planClosedTurnSlices({
    events, surfaceNodes: turnRawNodes, nodeTokens,
    startIndex: 0, endIndex: turnRawNodes.length - 1, p0Tokens,
  })

  // 每个切片生成一张共享 L1-1 的卡
  const cardTexts = []
  for (let i = 0; i < slices.length; i++) {
    const slice = slices[i]
    const plan = planFoldSpan({ events, surfaceNodes: turnRawNodes }, slice.startIndex, slice.endIndex)
    const card = renderLod1Card({ events, plan, configHash: 'eval-cfg', cardId: 'L1-1' })
    const cardEvent = ev('user/message', { id: 'c1-' + i, role: 'user', content: [{ type: 'text', text: card.text }], source: { ...card.source, sliceIndex: i + 1, sliceCount: slices.length } })
    events.push(cardEvent)
    cardTexts.push(card.text)
    surfaceNodes.push(cardEvent.seq)
  }

  // 末尾 live 噪声
  events.push(ev('user/message', { id: 'tailu', role: 'user', content: [{ type: 'text', text: '补充：请给出结论。' }], source: { kind: 'user' } }))
  surfaceNodes.push(events[events.length - 1].seq)

  const session = {
    id: 'eval-sliced',
    header: { version: 4, id: 'eval-sliced', createdAt: 1, isSeeded: false },
    events, log: events, seq: events.length,
    readEvents: async (from = 0, to = events.length) => events.slice(from, to),
    surface: { nodes: [...surfaceNodes], systemNodes: [], replaceGeneration: 1, contentGeneration: 1 },
  }
  const tool = createRecallTool()
  const handlers = {
    ctx_recall: async (args) => {
      const result = await tool.execute(args, { agent: { session }, signal: new AbortController().signal })
      return renderRecallResult(result).filter(b => b.type === 'text').map(b => b.text).join('\n')
    },
  }
  const context = [{ role: 'system', content: '你是一个编程助手。请基于当前上下文与可用工具作答。' }]
  for (const seq of surfaceNodes) {
    const e = events[seq]
    const d = e.data
    if (e.type === 'user/message') {
      const text = d.content?.[0]?.text ?? ''
      if (text) context.push({ role: 'user', content: text })
    }
  }
  const visibleText = context.map(c => String(c.content)).join('\n')
  return {
    session, cardTexts, context, visibleText, sliceCount: slices.length,
    tools: [{ type: 'function', function: { name: 'ctx_recall', description: tool.description, parameters: tool.parameters } }],
    toolHandlers: handlers,
  }
}

const scenarios = [
  {
    id: 'sliced-fact-in-middle',
    factSegment: 2, segmentCount: 5, noiseChars: 2000, p0Tokens: 500,
    factLine: 'SLICED_FACT = 424242',
    question: '报告里 SLICED_FACT 的值是多少？',
    answerCheck: /424242/,
  },
  {
    id: 'sliced-fact-in-first',
    factSegment: 0, segmentCount: 5, noiseChars: 2000, p0Tokens: 500,
    factLine: 'FIRST_SLICE_FACT = 777',
    question: 'FIRST_SLICE_FACT 的值是多少？',
    answerCheck: /777/,
  },
  {
    id: 'sliced-fact-in-last',
    factSegment: 4, segmentCount: 5, noiseChars: 2000, p0Tokens: 500,
    factLine: 'LAST_SLICE_FACT = 888888',
    question: 'LAST_SLICE_FACT 的值是多少？',
    answerCheck: /888888/,
  },
]

const stripHighlight = (text) => String(text).replace(/【|】/g, '')

const rows = []
for (const scenario of scenarios) {
  for (let r = 0; r < repeats; r++) {
    const built = buildSlicedSession(scenario)
    const hidden = !built.visibleText.includes(scenario.factLine)
    const messages = [...built.context, { role: 'user', content: scenario.question }]
    let calls = 0, argsLog = [], answer = '', llmTurns = 0
    let recallReturnedFact = false
    for (; llmTurns < 16; llmTurns++) {
      const msg = await chat(messages, built.tools)
      messages.push(msg)
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        for (const call of msg.tool_calls) {
          let args = {}
          try { args = JSON.parse(call.function.arguments || '{}') } catch {}
          if (call.function.name !== 'ctx_recall') { messages.push({ role: 'tool', tool_call_id: call.id, content: 'ERROR: unknown tool' }); continue }
          calls++; argsLog.push(args)
          let out
          try { out = await built.toolHandlers.ctx_recall(args) } catch (e) { out = 'ERROR: ' + (e && e.message ? e.message : String(e)) }
          if (stripHighlight(out).includes(scenario.factLine)) recallReturnedFact = true
          messages.push({ role: 'tool', tool_call_id: call.id, content: String(out).slice(0, 20000) })
        }
        continue
      }
      answer = msg.content || ''
      break
    }
    const cell = {
      scenario: scenario.id, model, repeat: r, sliceCount: built.sliceCount,
      factHidden: hidden, ctxRecallCalls: calls, recallArgs: argsLog.slice(0, 8),
      recallReturnedFact, llmTurns,
      answeredCorrectly: scenario.answerCheck.test(stripHighlight(answer)), answer: answer.slice(0, 240),
    }
    rows.push(cell)
    console.log(JSON.stringify(cell))
  }
}

console.log('\n=== summary ===')
for (const s of scenarios) {
  const list = rows.filter(x => x.scenario === s.id)
  console.log(s.id.padEnd(26), 'correct=' + list.filter(x => x.answeredCorrectly).length + '/' + list.length,
    'slices=' + list[0]?.sliceCount, 'recallCalls=' + list.map(x => x.ctxRecallCalls).join(','),
    'hidden=' + list.every(x => x.factHidden))
}
writeFileSync(join(here, 'recall-eval-sliced-result.json'), JSON.stringify(rows, null, 2))
