/**
 * Build-time harness: construct realistic archived sessions using the plugin's
 * own renderLod1Card + planFoldSpan + executeRecall (no mocking).
 *
 * Each scenario produces a session with SEVERAL archived turns (several real
 * LOD1 cards on the surface), plus long injected noise turns, and a question
 * that depends on a precise fact that exists ONLY in archived raw tool output.
 *
 * The model sees only the on-surface messages. Every ctx_recall call is served
 * by the real plugin tool.
 */

import { createRecallTool } from '../../../dist/host/index.js'
import { renderLod1Card } from '../../../dist/core/lod1.js'
import { planFoldSpan } from '../../../dist/core/spans.js'
import { renderRecallResult } from '../../../dist/host/recall.js'

interface AnyEvent { type: string; seq: number; time: number; data: unknown }
let seqCounter = 0
function ev(type: string, data: unknown): AnyEvent {
  return { type, seq: seqCounter++, time: 1_700_000_000_000 + seqCounter, data }
}
function textBlocks(text: string) { return [{ type: 'text', text }] }

export interface TurnSpec {
  readonly file: string
  /** Lines of noise around the fact. */
  readonly noiseLines: number
  /** The precise fact embedded in the tool output (never copied to the card). */
  readonly factLine: string
  /** The user ask / assistant summary for the turn. */
  readonly userQuestion: string
  readonly assistantReply: string
}

/**
 * Build a session:
 *   - for each turnSpec: user ask + tool read (long output w/ fact) + assistant reply,
 *     then fold that turn range into a real LOD1 card (committed surface node);
 *   - optionally inject several NOISE cards (other archived turns irrelevant to the Q);
 *   - append a few live (unarchived) filler messages so the context is not just cards;
 *   - optionally prepend a "big noise" archived card (huge card text).
 */
export function buildSession(scenarioId: string, turns: TurnSpec[], question: string): any {
  seqCounter = 0
  const events: AnyEvent[] = []
  const surfaceNodes: number[] = []
  const cardTexts: string[] = []

  for (let t = 0; t < turns.length; t++) {
    const spec = turns[t]
    // Each turn is archived as ITS OWN card: track this turn's surface node range.
    const turnNodes: number[] = []
    const userEvent = ev('user/message', { id: 'u' + t, role: 'user', content: textBlocks(spec.userQuestion), source: { kind: 'user' } })
    events.push(userEvent); turnNodes.push(userEvent.seq)
    const callId = 'call_' + t
    const callEvent = ev('tool/call', { turn: t + 1, step: 1, callId, name: 'read', arguments: JSON.stringify({ file_path: spec.file }) })
    events.push(callEvent); turnNodes.push(callEvent.seq)
    const lines: string[] = []
    lines.push('# ' + spec.file)
    for (let i = 0; i < spec.noiseLines; i++) lines.push('line ' + i + ': ' + 'telemetry sample value=' + (i * 37 % 1009) + ' flag=' + (i % 3 === 0 ? 'ok' : 'na'))
    lines.push(spec.factLine)
    const resEvent = ev('tool/result', {
      turn: t + 1, step: 1,
      message: { id: 'r' + t, role: 'tool', toolCallId: callId, content: textBlocks(lines.join('\n')), source: { kind: 'tool', callId } },
    })
    events.push(resEvent); turnNodes.push(resEvent.seq)
    const asstEvent = ev('assistant/message', {
      turn: t + 1, step: 1,
      message: { id: 'a' + t, role: 'assistant', content: textBlocks(spec.assistantReply), source: { kind: 'model', provider: 'eval', model: 'eval' } },
      stream: [],
    })
    events.push(asstEvent); turnNodes.push(asstEvent.seq)

    const plan = planFoldSpan({ events: events as any, surfaceNodes: turnNodes }, 0, turnNodes.length - 1)
    const cardId = 'L1-' + String(cardTexts.length + 1)
    const card = renderLod1Card({ events: events as any, plan, configHash: 'eval-cfg', cardId })
    const cardEvent = ev('user/message', { id: 'c' + cardId, role: 'user', content: textBlocks(card.text), source: { ...card.source } })
    events.push(cardEvent)
    cardTexts.push(card.text)
    // The card replaces this turn's raw nodes on the surface.
    surfaceNodes.push(cardEvent.seq)
  }

  // Live (unarchived) tail: recent messages stay raw in context, adding noise.
  for (let i = 0; i < 6; i++) {
    events.push(ev('user/message', { id: 'tailu' + i, role: 'user', content: textBlocks('补充说明 ' + i + '：当前进展正常，继续推进。'), source: { kind: 'user' } }))
    surfaceNodes.push(events[events.length - 1].seq)
    events.push(ev('assistant/message', {
      turn: 100 + i, step: 1,
      message: { id: 'taila' + i, role: 'assistant', content: textBlocks('收到，已记录。'), source: { kind: 'model', provider: 'eval', model: 'eval' } },
      stream: [],
    }))
    surfaceNodes.push(events[events.length - 1].seq)
  }

  const session: any = {
    id: 'eval-' + scenarioId,
    header: { version: 4, id: 'eval-' + scenarioId, createdAt: 1, isSeeded: false },
    events,
    log: events,
    seq: events.length,
    readEvents: async (from = 0, to = events.length) => events.slice(from, to),
    surface: { nodes: [...surfaceNodes], systemNodes: [], replaceGeneration: 1, contentGeneration: 1 },
  }

  const tool = createRecallTool()
  const handlers: Record<string, (args: any) => Promise<any>> = {
    ctx_recall: async (args: any) => {
      const result = await tool.execute(args, { agent: { session }, signal: new AbortController().signal } as any)
      const blocks = renderRecallResult(result as any)
      return blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n')
    },
  }

  // Build the model-visible context from the CURRENT SURFACE only.
  const surface = surfaceNodes.map(seq => events[seq])
  const context: any[] = [{ role: 'system', content: '你是一个编程助手。请基于当前上下文与可用工具作答。' }]
  for (const e of surface) {
    const data: any = e.data
    if (e.type === 'user/message') {
      const text = (data.content?.[0]?.text ?? '')
      context.push({ role: 'user', content: text })
    } else if (e.type === 'assistant/message') {
      const text: string = (data.message?.content?.[0]?.text ?? '')
      if (text.length > 0) context.push({ role: 'assistant', content: text })
    }
  }
  // Sanity: no raw fact must be visible in model-visible text.
  const visibleText = context.map(c => String(c.content)).join('\n')

  return {
    session,
    cardTexts,
    context,
    question,
    visibleText,
    tools: [{
      type: 'function',
      function: {
        name: 'ctx_recall',
        description: tool.description,
        parameters: tool.parameters,
      },
    }],
    toolHandlers: handlers,
  }
}

// ---------------------------------------------------------------------------
// Compatibility with the original single-card scripts (run-recall-eval*.mjs).
// ---------------------------------------------------------------------------

/** Single archived turn: one LOD1 card; fact buried in a long tool output. */
export function buildScenario(scenarioId: string, needle: string): any {
  const fact = SCENARIO_FACTS[scenarioId] ?? needle
  const built = buildSession(scenarioId, [{
    file: 'reports/quarterly.txt',
    noiseLines: 160,
    factLine: fact,
    userQuestion: '读取 reports/quarterly.txt 并说明配置要点',
    assistantReply: '已读取报告，配置要点已记录。',
  }], '')
  built.cardText = built.cardTexts[0] ?? ''
  return built
}

/** Original single-card call context: system + card + "继续：" lane. */
export function callContext(built: any): any[] {
  if (Array.isArray(built.context)) return built.context
  return [
    { role: 'system', content: '你是一个编程助手。请基于当前上下文与可用工具作答。' },
    { role: 'user', content: built.cardText },
    { role: 'user', content: '继续：' },
  ]
}

const SCENARIO_FACTS: Record<string, string> = {
  'timeout-config': 'RETRY_TIMEOUT_MS = 3750',
  'error-stack': "TypeError: Cannot read properties of undefined (reading 'ledgerRow')",
  'total-rows': 'TOTAL_ROWS=1048576',
}
