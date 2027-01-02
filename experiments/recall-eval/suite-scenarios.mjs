/**
 * Scenario builders for the batched-archive recall evaluation suite.
 *
 * All builders use the plugin's REAL renderLod1Card / planFoldSpan /
 * planClosedTurnSlices / createRecallTool paths (no mocking), so the cards
 * and ctx_recall results are byte-identical to production behavior.
 *
 * Exports:
 *   - buildScenarios(): the full scenario registry (built once per run)
 *   - stripHighlight(): strip ctx_recall's 【needle】 highlight for matching
 *
 * Scenario shapes covered:
 *   1. multi-card-which-turn  many single-turn cards, fact in one of them
 *   2. batched-card-fact      SEVERAL turns merged into ONE LOD1 card (the
 *                             new batching semantics), fact buried in one
 *                             turn's archived tool output
 *   3. batched-multi-hop      one batched card, answer joins facts from TWO
 *                             different turns inside it
 *   4. batched-among-singles  batched card mixed with single cards and a
 *                             similar distractor marker
 *   5. sliced-card-middle     one oversized turn sliced into shared L1-N
 *                             slice cards, fact in a middle slice
 *   6. long-noise-persistence fact in the earliest card, buried under many
 *                             later long noise cards
 */

const { createRecallTool } = await import('../../dist/host/index.js')
const { renderLod1Card } = await import('../../dist/core/lod1.js')
const { planFoldSpan } = await import('../../dist/core/spans.js')
const { planClosedTurnSlices } = await import('../../dist/core/closed-turn-slices.js')
const { estimateTokens } = await import('../../dist/core/tokens.js')
const { wireEventText } = await import('../../dist/core/lod1.js')
const { renderRecallResult } = await import('../../dist/host/recall.js')

export const stripHighlight = (text) => String(text).replace(/【|】/g, '')

let seqCounter = 0
function freshEv() {
  seqCounter = 0
  return (type, data) => ({ type, seq: seqCounter++, time: 1_700_000_000_000 + seqCounter, data })
}

function makeSession(id, events, surfaceNodes) {
  const session = {
    id: 'eval-' + id,
    header: { version: 4, id: 'eval-' + id, createdAt: 1, isSeeded: false },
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
  return { session, handlers, tool }
}

function buildContext(events, surfaceNodes) {
  const context = [{ role: 'system', content: '你是一个编程助手。请基于当前上下文与可用工具作答。' }]
  for (const seq of surfaceNodes) {
    const e = events[seq]
    const d = e.data
    if (e.type === 'user/message') {
      const text = d.content?.[0]?.text ?? ''
      if (text) context.push({ role: 'user', content: text })
    } else if (e.type === 'assistant/message') {
      const text = d.message?.content?.[0]?.text ?? ''
      if (text) context.push({ role: 'assistant', content: text })
    }
  }
  return context
}

function finalize(id, events, surfaceNodes, question) {
  const { session, handlers, tool } = makeSession(id, events, surfaceNodes)
  const context = buildContext(events, surfaceNodes)
  const visibleText = context.map(c => String(c.content)).join('\n')
  return {
    session, context, visibleText, question,
    tools: [{ type: 'function', function: { name: 'ctx_recall', description: tool.description, parameters: tool.parameters } }],
    toolHandlers: handlers,
  }
}

/** One archived turn rendered as its own LOD1 card. Returns the card event. */
function archivedTurn(ev, events, spec) {
  const turnNodes = []
  const user = ev('user/message', { id: 'u' + events.length, role: 'user', content: [{ type: 'text', text: spec.userQuestion }], source: { kind: 'user' } })
  events.push(user); turnNodes.push(user.seq)
  const callId = 'call_' + events.length
  events.push(ev('tool/call', { turn: events.length, step: 1, callId, name: 'read', arguments: JSON.stringify({ file_path: spec.file }) }))
  turnNodes.push(events[events.length - 1].seq)
  const lines = ['# ' + spec.file]
  for (let i = 0; i < spec.noiseLines; i++) lines.push('line ' + i + ': telemetry sample value=' + (i * 37 % 1009) + ' flag=' + (i % 3 === 0 ? 'ok' : 'na'))
  lines.push(spec.factLine)
  events.push(ev('tool/result', { turn: events.length, step: 1, message: { id: 'r' + events.length, role: 'tool', toolCallId: callId, content: [{ type: 'text', text: lines.join('\n') }], source: { kind: 'tool', callId } } }))
  turnNodes.push(events[events.length - 1].seq)
  events.push(ev('assistant/message', { turn: events.length, step: 1, message: { id: 'a' + events.length, role: 'assistant', content: [{ type: 'text', text: spec.assistantReply }], source: { kind: 'model', provider: 'eval', model: 'eval' } }, stream: [] }))
  turnNodes.push(events[events.length - 1].seq)
  const plan = planFoldSpan({ events, surfaceNodes: turnNodes }, 0, turnNodes.length - 1)
  const cardId = 'L1-' + (events.filter(e => e.data?.source?.kind === 'ctxlod-lod1').length + 1)
  const card = renderLod1Card({ events, plan, configHash: 'eval-cfg', cardId })
  const cardEvent = ev('user/message', { id: 'c' + cardId + '-' + events.length, role: 'user', content: [{ type: 'text', text: card.text }], source: { ...card.source } })
  events.push(cardEvent)
  return cardEvent
}

function appendLiveTail(ev, events, surfaceNodes, rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    events.push(ev('user/message', { id: 'tailu' + i, role: 'user', content: [{ type: 'text', text: '补充说明 ' + i + '：当前进展正常，继续推进。' }], source: { kind: 'user' } }))
    surfaceNodes.push(events[events.length - 1].seq)
    events.push(ev('assistant/message', { turn: 100 + i, step: 1, message: { id: 'taila' + i, role: 'assistant', content: [{ type: 'text', text: '收到，已记录。' }], source: { kind: 'model', provider: 'eval', model: 'eval' } }, stream: [] }))
    surfaceNodes.push(events[events.length - 1].seq)
  }
}

const filler = (i) => ({
  file: 'notes/session-' + i + '.md',
  noiseLines: 40,
  factLine: 'UNRELATED_MARKER_' + i + '=placeholder',
  userQuestion: '看一下 notes/session-' + i + '.md 里有什么',
  assistantReply: '已查看，内容是一份普通笔记。',
})

/** Scenario 1: many single-turn cards; fact in one of them. */
function buildMultiCardWhichTurn() {
  const ev = freshEv()
  const events = []
  const surfaceNodes = []
  for (const spec of [filler(1), filler(2), filler(3)]) {
    surfaceNodes.push(archivedTurn(ev, events, spec).seq)
  }
  surfaceNodes.push(archivedTurn(ev, events, {
    file: 'config/retry-policy.toml', noiseLines: 120,
    factLine: 'RETRY_TIMEOUT_MS = 3750',
    userQuestion: '读取 config/retry-policy.toml 并总结重试策略',
    assistantReply: '已读 retry-policy.toml，策略条目已记录。',
  }).seq)
  for (const spec of [filler(5), filler(6), filler(7)]) {
    surfaceNodes.push(archivedTurn(ev, events, spec).seq)
  }
  appendLiveTail(ev, events, surfaceNodes)
  return {
    id: 'multi-card-which-turn',
    built: finalize('multi-card-which-turn', events, surfaceNodes,
      '早先读过的配置里，重试超时上限 RETRY_TIMEOUT_MS 是多少毫秒？'),
    fact: 'RETRY_TIMEOUT_MS = 3750',
    factLine: 'RETRY_TIMEOUT_MS = 3750',
    answerCheck: /3750/,
    meta: { cardCount: 7 },
  }
}

/**
 * The NEW batched-archive shape: several consecutive light turns merged into
 * ONE LOD1 card spanning turnStartSeq..turnEndSeq (exactly what
 * settleClosedTurnBricks produces after the batching change).
 */
function buildBatchedCard(question, factTurns, opts = {}) {
  const { singleCardsBefore = 0, singleCardsAfter = 0, distractors = [] } = opts
  const ev = freshEv()
  const events = []
  const surfaceNodes = []

  for (let i = 0; i < singleCardsBefore; i++) {
    surfaceNodes.push(archivedTurn(ev, events, filler(100 + i)).seq)
  }

  // Batched turns: consecutive light turns archived as ONE card.
  const batchTurnNodes = []
  factTurns.forEach((spec, t) => {
    const user = ev('user/message', { id: 'bu' + t, role: 'user', content: [{ type: 'text', text: spec.userQuestion }], source: { kind: 'user' } })
    events.push(user); batchTurnNodes.push(user.seq)
    const callId = 'bcall_' + t
    events.push(ev('tool/call', { turn: 50 + t, step: 1, callId, name: 'read', arguments: JSON.stringify({ file_path: spec.file }) }))
    batchTurnNodes.push(events[events.length - 1].seq)
    const lines = ['# ' + spec.file]
    for (let i = 0; i < spec.noiseLines; i++) lines.push('line ' + i + ': metric=' + (i * 53 % 877) + ' status=' + (i % 4 === 0 ? 'ok' : 'idle'))
    lines.push(spec.factLine)
    events.push(ev('tool/result', { turn: 50 + t, step: 1, message: { id: 'br' + t, role: 'tool', toolCallId: callId, content: [{ type: 'text', text: lines.join('\n') }], source: { kind: 'tool', callId } } }))
    batchTurnNodes.push(events[events.length - 1].seq)
    events.push(ev('assistant/message', { turn: 50 + t, step: 1, message: { id: 'ba' + t, role: 'assistant', content: [{ type: 'text', text: spec.assistantReply }], source: { kind: 'model', provider: 'eval', model: 'eval' } }, stream: [] }))
    batchTurnNodes.push(events[events.length - 1].seq)
  })
  const batchPlan = planFoldSpan({ events, surfaceNodes: batchTurnNodes }, 0, batchTurnNodes.length - 1)
  const existingCards = events.filter(e => e.data?.source?.kind === 'ctxlod-lod1').length
  const batchCardId = 'L1-' + (existingCards + 1)
  const batchCard = renderLod1Card({ events, plan: batchPlan, configHash: 'eval-cfg', cardId: batchCardId })
  const batchCardEvent = ev('user/message', { id: 'c-batch', role: 'user', content: [{ type: 'text', text: batchCard.text }], source: { ...batchCard.source } })
  events.push(batchCardEvent)
  surfaceNodes.push(batchCardEvent.seq)

  for (const spec of distractors) {
    surfaceNodes.push(archivedTurn(ev, events, spec).seq)
  }
  for (let i = 0; i < singleCardsAfter; i++) {
    surfaceNodes.push(archivedTurn(ev, events, filler(200 + i)).seq)
  }
  appendLiveTail(ev, events, surfaceNodes)

  const allFacts = factTurns.map(t => t.factLine)
  return {
    id: opts.id ?? 'batched-card',
    built: finalize(opts.id ?? 'batched-card', events, surfaceNodes, question),
    fact: allFacts.join(' & '),
    factLines: allFacts,
    answerCheck: opts.answerCheck,
    meta: { cardCount: singleCardsBefore + 1 + singleCardsAfter + distractors.length, batchedTurnCount: factTurns.length },
  }
}

/** Scenario 5: one oversized turn sliced into shared L1-N slice cards. */
function buildSlicedCard(factSegment, segmentCount, factLine, noiseChars, p0Tokens, id) {
  const ev = freshEv()
  const events = []
  const surfaceNodes = []
  events.push(ev('turn/start', { turn: 1 }))
  const user = ev('user/message', { id: 'u0', role: 'user', content: [{ type: 'text', text: '分析报告数据并给出结论' }], source: { kind: 'user' } })
  events.push(user)
  const turnRawNodes = [user.seq]
  const fillerText = '数'.repeat(noiseChars)
  for (let s = 0; s < segmentCount; s++) {
    const callId = 'call_' + s
    events.push(ev('tool/call', { turn: 1, step: s + 1, callId, name: 'read', arguments: JSON.stringify({ segment: s }) }))
    turnRawNodes.push(events[events.length - 1].seq)
    const body = (s === factSegment ? factLine + '\n' : '') + '段落' + s + ' ' + fillerText
    events.push(ev('tool/result', { turn: 1, step: s + 1, message: { id: 'r' + s, role: 'tool', toolCallId: callId, content: [{ type: 'text', text: body }], source: { kind: 'tool', callId } } }))
    turnRawNodes.push(events[events.length - 1].seq)
  }
  events.push(ev('assistant/message', { turn: 1, step: segmentCount + 1, message: { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '已读取所有数据。' }], source: { kind: 'model', provider: 'eval', model: 'eval' } }, stream: [] }))
  turnRawNodes.push(events[events.length - 1].seq)
  events.push(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }))

  const nodeTokens = turnRawNodes.map(seq => estimateTokens(wireEventText(events[seq])))
  const slices = planClosedTurnSlices({
    events, surfaceNodes: turnRawNodes, nodeTokens,
    startIndex: 0, endIndex: turnRawNodes.length - 1, p0Tokens,
  })
  for (let i = 0; i < slices.length; i++) {
    const slice = slices[i]
    const plan = planFoldSpan({ events, surfaceNodes: turnRawNodes }, slice.startIndex, slice.endIndex)
    const card = renderLod1Card({ events, plan, configHash: 'eval-cfg', cardId: 'L1-1' })
    const cardEvent = ev('user/message', { id: 'c1-' + i, role: 'user', content: [{ type: 'text', text: card.text }], source: { ...card.source, sliceIndex: i + 1, sliceCount: slices.length } })
    events.push(cardEvent)
    surfaceNodes.push(cardEvent.seq)
  }
  appendLiveTail(ev, events, surfaceNodes, 2)
  return {
    id,
    built: finalize(id, events, surfaceNodes,
      '报告里 ' + factLine.split(' = ')[0] + ' 的值是多少？'),
    fact: factLine,
    factLine,
    answerCheck: new RegExp(factLine.split(' = ')[1]?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') ?? factLine),
    sliceCount: slices.length,
  }
}

export function buildScenarios() {
  const scenarios = []

  // 1. Single-turn cards only: locate the right card among seven.
  scenarios.push(buildMultiCardWhichTurn())

  // 2. One batched card (3 turns merged), fact in the middle turn's tool output.
  scenarios.push(buildBatchedCard(
    '之前批量查看的那批日志里，SESSION_TOKEN_TTL 的值是多少秒？',
    [
      { file: 'logs/batch-a.log', noiseLines: 30, factLine: 'OLD_BATCH_MARKER = 1', userQuestion: '读取 logs/batch-a.log', assistantReply: '已读，常规日志。' },
      { file: 'logs/batch-b.log', noiseLines: 40, factLine: 'SESSION_TOKEN_TTL = 1800', userQuestion: '读取 logs/batch-b.log', assistantReply: '已读，会话配置已记录。' },
      { file: 'logs/batch-c.log', noiseLines: 30, factLine: 'OTHER_BATCH_MARKER = 3', userQuestion: '读取 logs/batch-c.log', assistantReply: '已读，常规日志。' },
    ],
    { id: 'batched-card-fact', answerCheck: /1800/ },
  ))

  // 3. Multi-hop inside one batched card: join facts from two different turns.
  scenarios.push(buildBatchedCard(
    '那批批量查看的日志里，先出现的 MAX_UPLOAD_MB 和后出现的 RATE_LIMIT_QPS 分别是多少？',
    [
      { file: 'logs/hop-a.log', noiseLines: 30, factLine: 'MAX_UPLOAD_MB = 64', userQuestion: '读取 logs/hop-a.log', assistantReply: '已读，上传配置已记录。' },
      { file: 'logs/hop-b.log', noiseLines: 30, factLine: 'RATE_LIMIT_QPS = 120', userQuestion: '读取 logs/hop-b.log', assistantReply: '已读，限流配置已记录。' },
    ],
    { id: 'batched-multi-hop', answerCheck: /64[\s\S]*120|120[\s\S]*64/ },
  ))

  // 4. Batched card among single cards with SIMILAR distractor markers.
  scenarios.push(buildBatchedCard(
    '批量查看的那批配置里 CACHE_LINE_BYTES 的值是多少？',
    [
      { file: 'config/batch-alpha.ini', noiseLines: 30, factLine: 'CACHE_LINE_BYTES = 128', userQuestion: '读取 config/batch-alpha.ini', assistantReply: '已读，缓存配置已记录。' },
      { file: 'config/batch-beta.ini', noiseLines: 30, factLine: 'BATCH_UNRELATED = 9', userQuestion: '读取 config/batch-beta.ini', assistantReply: '已读，常规配置。' },
    ],
    {
      id: 'batched-among-singles',
      answerCheck: /128/,
      singleCardsBefore: 2,
      singleCardsAfter: 2,
      distractors: [
        { file: 'config/similar.ini', noiseLines: 30, factLine: 'CACHE_LINE_BYTES_V2 = 256', userQuestion: '读取 config/similar.ini', assistantReply: '已读，新版缓存配置已记录。' },
      ],
    },
  ))

  // 5. Sliced oversized turn: fact buried in a middle slice.
  scenarios.push(buildSlicedCard(2, 5, 'SLICED_SUITE_FACT = 424242', 2000, 500, 'sliced-card-middle'))

  // 6. Long-noise persistence: fact in the EARLIEST card, buried under 12
  //    later long noise cards + live tail.
  {
    const ev = freshEv()
    const events = []
    const surfaceNodes = []
    surfaceNodes.push(archivedTurn(ev, events, {
      file: 'audit/early-ledger.txt', noiseLines: 200,
      factLine: 'EARLY_LEDGER_CHECKSUM = 991_773',
      userQuestion: '读取 audit/early-ledger.txt 并核对校验和',
      assistantReply: '已读 early-ledger.txt，校验和已记录。',
    }).seq)
    for (let i = 0; i < 12; i++) {
      surfaceNodes.push(archivedTurn(ev, events, {
        file: 'reports/r' + i + '.txt', noiseLines: 120,
        factLine: 'NOISE_R' + i + ' = ' + (i * 7),
        userQuestion: '读取 reports/r' + i + '.txt',
        assistantReply: '已读 r' + i + '.txt，内容已记录。',
      }).seq)
    }
    appendLiveTail(ev, events, surfaceNodes, 8)
    scenarios.push({
      id: 'long-noise-persistence',
      built: finalize('long-noise-persistence', events, surfaceNodes,
        '最早核对的那份审计台账 EARLY_LEDGER_CHECKSUM 是多少？'),
      fact: 'EARLY_LEDGER_CHECKSUM = 991_773',
      factLine: 'EARLY_LEDGER_CHECKSUM = 991_773',
      answerCheck: /991_773|991773/,
      meta: { cardCount: 13 },
    })
  }

  return scenarios
}
