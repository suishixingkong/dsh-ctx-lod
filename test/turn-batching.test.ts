import { describe, expect, it } from 'vitest'
import { appendAssistantMessage, appendUserMessage, createRealSession, reasoningBlock } from './fixtures.js'
import { SessionGuard } from '../src/host/guard.js'
import { TurnSummarizer } from '../src/host/turn-summarizer.js'
import { restoredLod1Bricks, restoredTurnSummaries } from '../src/core/turn-summary.js'
import { planClosedTurnBatches, type TurnBatchEntry } from '../src/core/turn-batching.js'
import { createFakeLlm, successChunks } from './baker-helpers.js'
import { estimateTokens } from '../src/core/tokens.js'
import { wireEventText } from '../src/core/lod1.js'

async function managed(id: string) {
  const { session, data } = createRealSession(id)
  const guard = new SessionGuard({ configHash: 'cfg', logger: { warn() {} } })
  guard.noteSessionCreated(session)
  expect(await guard.classify(session)).toBe('managed')
  return { session, guard, data }
}

function appendCompletedTurn(
  session: any,
  turn: number,
  marker: string,
  bodyTokens = 400,
): { startSeq: number; endSeq: number; endEvent: any } {
  const startSeq = Number(session.append('turn/start', { turn } as any).seq)
  appendUserMessage(session, 'QUESTION_' + marker)
  session.append('request/header', {
    header: {
      config: { provider: 'test-provider', model: 'test-model' },
      tools: [{ name: 'probe', description: 'probe tool', parameters: { type: 'object', properties: {} } }],
    },
    reason: 'initial',
  } as any)
  appendAssistantMessage(session, [reasoningBlock('R'.repeat(Math.max(10, Math.round(bodyTokens * 1.5)))), { type: 'text', text: 'WORK_' + marker }])
  appendAssistantMessage(session, 'FINAL_' + marker)
  const end = session.append('turn/end', { turn, reason: { kind: 'completed' } } as any)
  return { startSeq, endSeq: Number(end.seq), endEvent: end }
}

/** Wire tokens of one closed turn's raw surface nodes, priced like the factory does. */
function probeTurnWireTokens(data: { events: any[] }, turn: { startSeq: number; endSeq: number }): number {
  const rawTypes = new Set(['user/message', 'assistant/message', 'tool/result', 'developer/message'])
  let wire = 0
  for (let seq = turn.startSeq; seq <= turn.endSeq; seq += 1) {
    const event = data.events[seq]
    if (event === undefined || event === null) continue
    if (!rawTypes.has(String((event as any).type))) continue
    wire += estimateTokens(wireEventText(event as any))
  }
  return wire
}

describe('planClosedTurnBatches', () => {
  const entries: TurnBatchEntry[] = [
    { turnStartSeq: 1, turnEndSeq: 2, ordinal: 1, startIndex: 0, endIndex: 0, wireTokens: 300 },
    { turnStartSeq: 3, turnEndSeq: 4, ordinal: 2, startIndex: 1, endIndex: 1, wireTokens: 400 },
    { turnStartSeq: 5, turnEndSeq: 6, ordinal: 3, startIndex: 2, endIndex: 2, wireTokens: 500 },
    { turnStartSeq: 7, turnEndSeq: 8, ordinal: 4, startIndex: 3, endIndex: 3, wireTokens: 200 },
  ]

  it('flushes one batch once the accumulated run reaches P0', () => {
    const plan = planClosedTurnBatches(entries, new Set(), new Set(), { p0Tokens: 700 })
    // 300+400=700 -> flush; then 500+200=700 -> flush.
    expect(plan.flush).toEqual([
      { first: 0, last: 2, wireTokens: 700 },
      { first: 2, last: 4, wireTokens: 700 },
    ])
    expect(plan.pending).toEqual([])
    expect(plan.soloSlices).toEqual([])
    expect(plan.soloHeavies).toEqual([])
  })

  it('flushes before an overshooting turn when the run is already substantial', () => {
    const plan = planClosedTurnBatches(entries, new Set(), new Set(), { p0Tokens: 800 })
    // 300+400=700 < 800; adding 500 -> 1200 > 800 and 700 >= 0.3*800 -> flush first.
    expect(plan.flush).toEqual([{ first: 0, last: 2, wireTokens: 700 }])
    // 500+200=700 < 800 -> pending tail.
    expect(plan.pending).toEqual([{ first: 2, last: 4, wireTokens: 700 }])
  })

  it('keeps a tiny run pending instead of flushing a fragment', () => {
    const plan = planClosedTurnBatches(entries.slice(2), new Set(), new Set(), { p0Tokens: 5_000 })
    expect(plan.flush).toEqual([])
    expect(plan.pending).toEqual([{ first: 0, last: 2, wireTokens: 700 }])
  })

  it('archives sliced and heavy turns solo and flushes the run before them', () => {
    const plan = planClosedTurnBatches(entries, new Set([3]), new Set([5]), { p0Tokens: 800 })
    expect(plan.soloSlices).toEqual([1])
    expect(plan.soloHeavies).toEqual([2])
    // The light run before each solo turn is flushed (300 < P0 but the run
    // cannot cross a solo turn, so it must not wait forever).
    expect(plan.flush).toEqual([{ first: 0, last: 1, wireTokens: 300 }])
    // The trailing light run after the last solo turn stays pending.
    expect(plan.pending).toEqual([{ first: 3, last: 4, wireTokens: 200 }])
  })

  it('breaks the run when surface indices are not contiguous', () => {
    const withGap: TurnBatchEntry[] = [
      entries[0]!,
      { ...entries[1]!, startIndex: 5, endIndex: 5 },
    ]
    const plan = planClosedTurnBatches(withGap, new Set(), new Set(), { p0Tokens: 700 })
    // Turn 1 flushes as its own run; the disconnected turn cannot join it and
    // stays pending below P0.
    expect(plan.flush).toEqual([{ first: 0, last: 1, wireTokens: 300 }])
    expect(plan.pending).toEqual([{ first: 1, last: 2, wireTokens: 400 }])
  })

  it('degenerates to one card per turn below the force-solo threshold', () => {
    const plan = planClosedTurnBatches(entries, new Set(), new Set(), { p0Tokens: 1 })
    expect(plan.flush).toEqual([
      { first: 0, last: 1, wireTokens: 300 },
      { first: 1, last: 2, wireTokens: 400 },
      { first: 2, last: 3, wireTokens: 500 },
      { first: 3, last: 4, wireTokens: 200 },
    ])
    expect(plan.pending).toEqual([])
  })
})

describe('batched LOD1 brick factory', () => {
  it('holds small consecutive turns pending and archives one card at about P0', async () => {
    const { session, guard, data } = await managed('batch-pending-flush')
    const fake = createFakeLlm({ efforts: [], plan: async function* () { throw new Error('no LLM for light turns') } })
    // Derive P0 from the actual wire pricing: two light turns stay below P0,
    // and turn 3's flush then covers all three turns.
    const first = appendCompletedTurn(session, 1, 'BATCH_A')
    const perTurnWire = probeTurnWireTokens(data, first)
    expect(perTurnWire).toBeGreaterThan(0)
    // Keep the derived P0 above the planner's force-solo degeneration floor.
    const p0 = perTurnWire * 2 + 1
    const summarizer = new TurnSummarizer({ llm: fake as any }, {
      guard, configHash: 'cfg', logger: { warn() {} },
      thresholdTokens: 1_000_000,
      lod0PrebakeTokens: p0,
      maxRetries: 0,
    })
    try {
      await summarizer.handleTurnEnd(session, first.endEvent)
      expect(restoredLod1Bricks(await session.readEvents())).toHaveLength(0)

      const second = appendCompletedTurn(session, 2, 'BATCH_B')
      await summarizer.handleTurnEnd(session, second.endEvent)
      // Two turns < P0 -> still pending.
      expect(restoredLod1Bricks(await session.readEvents())).toHaveLength(0)

      const third = appendCompletedTurn(session, 3, 'BATCH_C', 50)
      await summarizer.handleTurnEnd(session, third.endEvent)
      // Turn 3 would overshoot P0 and turns 1-2 are already a substantial
      // prefix, so the first flush covers turns 1-2 and turn 3 stays pending.
      const bricks = restoredLod1Bricks(await session.readEvents())
      expect(bricks).toHaveLength(1)
      expect(bricks[0]!.turnEndSeq).toBe(second.endSeq)
      expect(bricks[0]!.text).toContain('QUESTION_BATCH_A')
      expect(bricks[0]!.text).toContain('QUESTION_BATCH_B')
      expect(bricks[0]!.text).not.toContain('QUESTION_BATCH_C')
      expect(bricks[0]!.text.startsWith('LOD1\u7ea7\u5f52\u6863\uff0cid\uff1aL1-1\n')).toBe(true)
      expect(fake.calls).toHaveLength(0)
      expect(restoredTurnSummaries(await session.readEvents()).size).toBe(0)
    } finally {
      summarizer.dispose()
    }
  })

  it('never batches explicit aborted/errored turns and keeps their bodies unarchived', async () => {
    const { session, guard } = await managed('batch-skips-aborted')
    const fake = createFakeLlm({ efforts: [], plan: async function* () { throw new Error('must not call LLM') } })
    const summarizer = new TurnSummarizer({ llm: fake as any }, {
      guard, configHash: 'cfg', logger: { warn() {} },
      thresholdTokens: 1_000_000,
      lod0PrebakeTokens: 1,
      maxRetries: 0,
    })
    try {
      session.append('turn/start', { turn: 1 } as any)
      appendUserMessage(session, 'FAILED_TURN_QUESTION')
      appendAssistantMessage(session, 'FAILED_WORK')
      const end = session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } as any)
      await summarizer.handleTurnEnd(session, end as any)
      expect(restoredLod1Bricks(await session.readEvents())).toHaveLength(0)
    } finally {
      summarizer.dispose()
    }
  })

  it('archives a solo heavy turn immediately with a summary and splits the light run around it', async () => {
    const { session, guard, data } = await managed('batch-heavy-solo')
    const markdown = '## 一、概览\nHEAVY_BATCH_SUMMARY'
    const fake = createFakeLlm({
      efforts: ['minimal', 'high'],
      plan: async function* () { yield* successChunks(markdown) },
    })
    const light = appendCompletedTurn(session, 1, 'LIGHT_BEFORE', 20)
    const perTurnWire = probeTurnWireTokens(data, light)
    const summarizer = new TurnSummarizer({ llm: fake as any }, {
      guard, configHash: 'cfg', logger: { warn: (m: string) => console.log('HEAVY_WARN', m) },
      // The light turn stays far below both lines; the heavy turn's non-body
      // crosses the summary threshold and archives solo.
      thresholdTokens: 100,
      lod0PrebakeTokens: perTurnWire * 4 + 10,
      maxRetries: 0,
    })
    try {
      await summarizer.handleTurnEnd(session, light.endEvent)
      expect(restoredLod1Bricks(await session.readEvents())).toHaveLength(0)
      const heavy = appendCompletedTurn(session, 2, 'HEAVY_TURN', 3000)
      await summarizer.handleTurnEnd(session, heavy.endEvent)
      // The pending light run flushes before the solo heavy turn, then the
      // heavy turn archives solo with its summary.
      const bricks = restoredLod1Bricks(await session.readEvents())
      expect(bricks).toHaveLength(2)
      expect(bricks[0]!.text).toContain('QUESTION_LIGHT_BEFORE')
      expect(bricks[1]!.turnStartSeq).toBeLessThan(bricks[1]!.turnEndSeq)
      expect(bricks[1]!.needsTurnSummary).toBe(true)
      expect(bricks[1]!.text).toContain('QUESTION_HEAVY_TURN')
      const deadline = Date.now() + 2_000
      while (fake.calls.length < 1 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(fake.calls).toHaveLength(1)
      const summaryDeadline = Date.now() + 2_000
      while (restoredTurnSummaries(await session.readEvents()).size < 1 && Date.now() < summaryDeadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(restoredTurnSummaries(await session.readEvents()).size).toBe(1)
    } finally {
      summarizer.dispose()
    }
  })

  it('restores pending turns after restart and still batches them with new turns', async () => {
    const { session, guard, data } = await managed('batch-restart')
    const first = appendCompletedTurn(session, 1, 'RESTART_A')
    const perTurnWire = probeTurnWireTokens(data, first)
    const p0 = perTurnWire * 2 + 1
    const fake = createFakeLlm({ efforts: [], plan: async function* () { throw new Error('no LLM for light turns') } })
    const firstRun = new TurnSummarizer({ llm: fake as any }, {
      guard, configHash: 'cfg', logger: { warn() {} },
      thresholdTokens: 1_000_000,
      lod0PrebakeTokens: p0,
      maxRetries: 0,
    })
    await firstRun.handleTurnEnd(session, first.endEvent)
    expect(restoredLod1Bricks(await session.readEvents())).toHaveLength(0)
    firstRun.dispose()

    // A fresh process sees the same log: the pending turn stays pending and
    // the next batch flush covers both turns.
    const restarted = new TurnSummarizer({ llm: fake as any }, {
      guard, configHash: 'cfg', logger: { warn() {} },
      thresholdTokens: 1_000_000,
      lod0PrebakeTokens: p0,
      maxRetries: 0,
    })
    try {
      const second = appendCompletedTurn(session, 2, 'RESTART_B', 50)
      await restarted.handleTurnEnd(session, second.endEvent)
      // Two turns < P0 -> still pending; turn 3 crosses P0 via overshoot flush.
      expect(restoredLod1Bricks(await session.readEvents())).toHaveLength(0)
      const third = appendCompletedTurn(session, 3, 'RESTART_C', 50)
      await restarted.handleTurnEnd(session, third.endEvent)
      const bricks = restoredLod1Bricks(await session.readEvents())
      expect(bricks).toHaveLength(1)
      expect(bricks[0]!.text).toContain('QUESTION_RESTART_A')
      expect(bricks[0]!.text).toContain('QUESTION_RESTART_B')
      expect(fake.calls).toHaveLength(0)
    } finally {
      restarted.dispose()
    }
  })

  it('keeps replenishClosedTurns byte-compatible: pending batch flushes mechanically at P0', async () => {
    const { session, guard, data } = await managed('batch-replenish')
    const probe = appendCompletedTurn(session, 1, 'REPLENISH_A', 50)
    const perTurnWire = probeTurnWireTokens(data, probe)
    appendCompletedTurn(session, 2, 'REPLENISH_B', 50)
    appendCompletedTurn(session, 3, 'REPLENISH_C', 50)
    const fake = createFakeLlm({ efforts: [], plan: async function* () { throw new Error('backfill must not call LLM') } })
    const summarizer = new TurnSummarizer({ llm: fake as any }, {
      guard, configHash: 'cfg', logger: { warn() {} },
      thresholdTokens: 1_000_000,
      lod0PrebakeTokens: perTurnWire * 2 + 1,
      maxRetries: 0,
    })
    try {
      const changed = await summarizer.replenishClosedTurns(session, await session.readEvents())
      expect(changed).toBe(true)
      const bricks = restoredLod1Bricks(await session.readEvents())
      expect(bricks).toHaveLength(1)
      expect(bricks[0]!.text).toContain('QUESTION_REPLENISH_A')
      expect(bricks[0]!.text).toContain('QUESTION_REPLENISH_B')
      expect(fake.calls).toHaveLength(0)
    } finally {
      summarizer.dispose()
    }
  })
})
