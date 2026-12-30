/**
 * Build-time harness: construct a real archived session (LOD1 card via the
 * plugin's renderLod1Card), then expose a real ctx_recall tool bound to it.
 *
 * The evaluated model receives only the archive card text (原始工具输出已被
 * 归档省略). Every ctx_recall call goes through the plugin's real executeRecall.
 */

import { createRecallTool } from '../../../dist/host/index.js'
import { renderLod1Card } from '../../../dist/core/lod1.js'
import { planFoldSpan } from '../../../dist/core/spans.js'
import { renderRecallResult } from '../../../dist/host/recall.js'

interface AnyEvent { type: string; seq: number; time: number; data: unknown }
let seq = 0
function ev(type: string, data: unknown): AnyEvent {
  return { type, seq: seq++, time: 1_700_000_000_000 + seq, data }
}

function textBlocks(text: string) { return [{ type: 'text', text }] }

/** Scenario fixtures: each buries ONE precise fact inside a long archived tool output. */
export const SCENARIO_FACTS: Record<string, string> = {
  'timeout-config': 'RETRY_TIMEOUT_MS = 3750',
  'error-stack': "TypeError: Cannot read properties of undefined (reading 'ledgerRow')",
  'total-rows': 'TOTAL_ROWS=1048576',
}

export function buildScenario(scenarioId: string, needle: string): any {
  seq = 0
  const events: AnyEvent[] = []

  events.push(ev('user/message', {
    id: 'u1', role: 'user', content: textBlocks('读取 reports/quarterly.txt 并说明配置要点'), source: { kind: 'user' },
  }))
  events.push(ev('tool/call', {
    turn: 1, step: 1, callId: 'call_read_1', name: 'read', arguments: JSON.stringify({ file_path: 'reports/quarterly.txt' }),
  }))

  // A long tool output containing the precise fact buried in noise.
  const bodyLines: string[] = []
  bodyLines.push('Quarterly operations report (auto-generated)')
  for (let i = 0; i < 160; i++) bodyLines.push('row ' + i + ': metric sequential telemetry sample value=' + (i * 13 % 997))
  if (scenarioId === 'timeout-config') bodyLines.push('RETRY_TIMEOUT_MS = 3750')
  if (scenarioId === 'error-stack') {
    bodyLines.push('Traceback (most recent call last):')
    bodyLines.push("  File \"ledger/export.py\", line 88, in flush")
    bodyLines.push("TypeError: Cannot read properties of undefined (reading 'ledgerRow')")
  }
  if (scenarioId === 'total-rows') bodyLines.push('TOTAL_ROWS=1048576')
  const toolBody = bodyLines.join('\n')
  events.push(ev('tool/result', {
    turn: 1, step: 1,
    message: { id: 'r1', role: 'tool', toolCallId: 'call_read_1', content: textBlocks(toolBody), source: { kind: 'tool', callId: 'call_read_1' } },
  }))
  events.push(ev('assistant/message', {
    turn: 1, step: 1,
    message: { id: 'a1', role: 'assistant', content: textBlocks('已读取报告，配置要点已记录。'), source: { kind: 'model', provider: 'eval', model: 'eval' } },
    stream: [],
  }))

  // Fold the archived range into a real LOD1 card via the plugin's own code.
  const surfaceNodes = events.map(e => e.seq)
  const plan = planFoldSpan({ events: events as any, surfaceNodes }, 0, events.length - 1)
  const card = renderLod1Card({ events: events as any, plan, configHash: 'eval-cfg', cardId: 'L1-1' })
  const cardEvent = ev('user/message', {
    id: 'c1', role: 'user', content: textBlocks(card.text), source: { ...card.source },
  })
  events.push(cardEvent)

  const session: any = {
    id: 'eval-' + scenarioId,
    header: { version: 4, id: 'eval-' + scenarioId, createdAt: 1, isSeeded: false },
    events,
    log: events,
    seq: events.length,
    readEvents: async (from = 0, to = events.length) => events.slice(from, to),
    surface: { nodes: [cardEvent.seq], systemNodes: [], replaceGeneration: 1, contentGeneration: 1 },
  }

  const tool = createRecallTool()
  const handlers: Record<string, (args: any) => Promise<any>> = {
    ctx_recall: async (args: any) => {
      const result = await tool.execute(args, { agent: { session }, signal: new AbortController().signal } as any)
      const blocks = renderRecallResult(result as any)
      return blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n')
    },
  }

  return {
    session,
    cardText: card.text,
    foldSeq: cardEvent.seq,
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

export function callContext(built: any): any[] {
  // Model only sees the archive card in context; the original tool output is gone.
  return [
    { role: 'system', content: '你是一个编程助手。请基于当前上下文与可用工具作答。' },
    { role: 'user', content: built.cardText },
    { role: 'user', content: '继续：' },
  ]
}
