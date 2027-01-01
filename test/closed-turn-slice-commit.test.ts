import { describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionGuard } from '../src/host/guard.js'
import { Orchestrator } from '../src/host/orchestrator.js'
import { TurnSummarizer } from '../src/host/turn-summarizer.js'
import { restoredLod1Bricks } from '../src/core/turn-summary.js'
import { estimateTokens } from '../src/core/tokens.js'
import { wireEventText } from '../src/core/lod1.js'
import { ownFoldSourceOf } from '../src/core/spans.js'
import {
  appendAssistantMessage,
  appendUserMessage,
  createRealSession,
  textBlock,
} from './fixtures.js'
import { createFakeLlm } from './baker-helpers.js'

function han(tokens: number): string { return '汉'.repeat(Math.ceil(tokens / 0.65)) }

const TOOL = { name: 'probe', description: 'probe tool', parameters: { type: 'object', properties: {} } }

function appendHeader(session: Session): void {
  session.append('request/header', {
    header: { config: { provider: 'test-provider', model: 'test-model' }, tools: [TOOL] },
    reason: 'initial',
  } as any)
}

function createHarness(llm: any, contextWindow = 5_000_000) {
  const listeners = new Map<string, Function[]>()
  const ctx: any = {
    logger: { warn() {} },
    llm: { ...llm, resolveModelInfo: vi.fn(async () => ({ context: { contextWindow } })) },
    on(event: string, listener: Function) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => undefined
    },
  }
  const preStep = async (session: Session): Promise<void> => {
    for (const listener of [...(listeners.get('agent/pre-step') ?? [])]) {
      await listener(
        { agent: { session }, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: {} },
        async () => ({ kind: 'enter', messages: [] }),
      )
    }
  }
  return { ctx, preStep }
}

async function managed(id: string) {
  const { session } = createRealSession(id)
  const guard = new SessionGuard({ configHash: 'cfg', logger: { warn() {} } })
  guard.noteSessionCreated(session)
  expect(await guard.classify(session)).toBe('managed')
  return { session, guard }
}

function surfaceRawWire(session: Session, events: readonly any[]): number {
  let total = 0
  for (const node of session.surface.nodes) {
    const event = events[Number(node)]
    if (event === undefined) continue
    const own = ownFoldSourceOf(event)
    total += own === undefined ? estimateTokens(wireEventText(event)) : own.cardTokens
  }
  return total
}

describe('closed-turn slice commit (end-to-end)', () => {
  it('folds a 520k closed turn to ~270k raw after the first M0 replacement (not 0)', async () => {
    const { session, guard } = await managed('slice-commit-520k')
    const fake = createFakeLlm({ efforts: [] })
    const harness = createHarness(fake)
    const summarizer = new TurnSummarizer({ llm: fake as any }, {
      guard, configHash: 'cfg', logger: harness.ctx.logger, thresholdTokens: 50_000, lod0PrebakeTokens: 250_000, maxRetries: 0,
    })
    const orchestrator = new Orchestrator(harness.ctx, {
      configHash: 'cfg', guard, logger: harness.ctx.logger, brickSource: summarizer,
      // 1M window → P0=250k / M0=500k. The 520k turn crosses M0 once.
      solverRules: { lod0PrebakeTokens: 250_000, lod0ReplaceTokens: 500_000 },
    })
    orchestrator.attach(harness.ctx)
    try {
      session.append('turn/start', { turn: 1 } as any)
      appendUserMessage(session, 'SLICE_520K_QUESTION')
      appendHeader(session)
      // ~520k wire tokens spread across 20 assistant messages, each with a
      // read-only tool result carrying the filler: wire-visible + excerpted
      // from the card (compact), and read/call pairs keep planFoldSpan intact.
      for (let i = 0; i < 20; i += 1) {
        const callId = 'slice-read-' + String(i)
        appendAssistantMessage(session, [
          textBlock('SLICE_PART_' + String(i)),
          { type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify({ file_path: 'filler-' + i }) } as any,
        ])
        session.append('tool/call', { turn: 1, step: i + 1, callId, name: 'read', arguments: JSON.stringify({ file_path: 'filler-' + i }) } as any)
        session.append('tool/result', {
          turn: 1, step: i + 1,
          message: { id: 'slice-r-' + String(i), role: 'tool', content: [{ type: 'text', text: 'SLICE_OUTPUT ' + han(26_000) }], source: { kind: 'tool', callId }, toolCallId: callId },
        } as any, { surfaceOp: 'append' } as any)
      }
      const turnEnd = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } } as any)
      await summarizer.handleTurnEnd(session, turnEnd)

      // turn/end produces 2 slice bricks sharing L1-1.
      const bricks = restoredLod1Bricks(await session.readEvents())
      expect(bricks).toHaveLength(2)
      expect(bricks[0]!.sliceCount).toBe(2)
      expect(bricks[0]!.cardId).toBe('L1-1')
      expect(bricks[1]!.cardId).toBe('L1-1')

      // A new open turn pushes LOD0 across M0=500k, then one pre-step commits
      // only the first slice (~250k), leaving ~270k raw (NOT 0).
      session.append('turn/start', { turn: 2 } as any)
      appendUserMessage(session, 'SLICE_NEXT_QUESTION')
      const beforePreStep = await session.readEvents()
      await harness.preStep(session)

      const events = await session.readEvents()
      const foldCards = events.filter(event => ownFoldSourceOf(event)?.kind === 'ctxlod-lod1')
      // Rule 3: only ONE slice is committed per pre-step.
      expect(foldCards).toHaveLength(1)
      expect(ownFoldSourceOf(foldCards[0])?.cardId).toBe('L1-1')

      const remaining = surfaceRawWire(session, events)
      // 520k total − ~250k first slice ≈ 270k raw stays on the surface, far above 0.
      expect(remaining).toBeGreaterThan(200_000)
      expect(remaining).toBeLessThan(400_000)
    } finally {
      orchestrator.dispose()
      summarizer.dispose()
    }
  })
})
