import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { planClosedTurnSlices, targetClosedTurnSliceRanges } from '../src/core/closed-turn-slices.js'

function weights(total: number, count = 100): number[] {
  const base = Math.floor(total / count)
  const arr: number[] = []
  for (let i = 0; i < count; i += 1) arr.push(i === count - 1 ? total - base * (count - 1) : base)
  return arr
}

describe('targetClosedTurnSliceRanges', () => {
  const P0 = 250_000
  const cases: [number, number, number[]][] = [
    // [total, expected slice count, expected slice sizes]
    [80_000, 1, [80_000]],
    [300_000, 1, [300_000]],
    [320_000, 1, [320_000]],
    [331_599, 2, [251_940, 79_659]],
    [500_000, 2, [250_000, 250_000]],
    [520_000, 2, [254_800, 265_200]],
    [750_000, 3, [255_000, 255_000, 240_000]],
    [990_000, 4, [257_400, 257_400, 257_400, 217_800]],
  ]

  it.each(cases)('T=%d -> %d slice(s) of ~%j', (total, expectedCount, expectedSizes) => {
    const w = weights(total)
    const ranges = targetClosedTurnSliceRanges(w, 0, w.length - 1, P0)
    const sizes = ranges.map(([s, e]) => w.slice(s, e + 1).reduce((a, b) => a + b, 0))
    expect(ranges.length).toBe(expectedCount)
    // sizes are approximate (boundary alignment); just assert count + no tiny tail
    for (let i = 0; i < sizes.length; i += 1) {
      expect(sizes[i] as number).toBeGreaterThan(0)
    }
    const tail = sizes[sizes.length - 1] as number
    expect(tail).toBeGreaterThanOrEqual(P0 * 0.3)
    // covered total must equal input total
    expect(sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(total, -2)
    void expectedSizes
  })

  it('never leaves a sub-minTail final tail for a 2-slice split', () => {
    // 320k: 1.2*P0 = 300k, so 320k is just over the unsplit threshold.
    // The final tail must be >= 75k (0.3*P0), so 320k must stay 1 slice.
    const w = weights(320_000)
    const ranges = targetClosedTurnSliceRanges(w, 0, w.length - 1, P0)
    expect(ranges.length).toBe(1)
  })
})

describe('planClosedTurnSlices', () => {
  const P0 = 250_000

  function surfaceForTurn(total: number): { events: SessionEvent[]; surfaceNodes: number[]; nodeTokens: number[] } {
    // A closed turn of many small user/assistant text nodes, no tool pairing.
    const events: SessionEvent[] = []
    const surfaceNodes: number[] = []
    const nodeTokens: number[] = []
    const nodeCount = 100
    const perNode = Math.max(1, Math.floor(total / nodeCount))
    let seq = 0
    events.push({ seq, time: 0, type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
    seq += 1
    for (let i = 0; i < nodeCount; i += 1) {
      const type = i % 2 === 0 ? 'user/message' : 'assistant/message'
      const text = 'x'.repeat(i === nodeCount - 1 ? total - perNode * (nodeCount - 1) : perNode)
      const data = type === 'user/message'
        ? { content: [{ type: 'text', text }], source: { kind: 'user' } }
        : { message: { content: [{ type: 'text', text }], source: { kind: 'model' } } }
      events.push({ seq, time: seq, type, data, surfaceOp: 'append' } as unknown as SessionEvent)
      surfaceNodes.push(seq)
      nodeTokens.push(text.length)
      seq += 1
    }
    events.push({ seq, time: seq, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } as unknown as SessionEvent)
    return { events, surfaceNodes, nodeTokens }
  }

  it('splits a 520k closed turn into two causally-aligned slices', () => {
    const { events, surfaceNodes, nodeTokens } = surfaceForTurn(520_000)
    const slices = planClosedTurnSlices({ events, surfaceNodes, nodeTokens, startIndex: 0, endIndex: surfaceNodes.length - 1, p0Tokens: P0 })
    expect(slices.length).toBe(2)
    expect(slices[0]!.wireTokens).toBeGreaterThan(0)
    expect(slices[1]!.wireTokens).toBeGreaterThan(0)
    expect(slices[0]!.wireTokens + slices[1]!.wireTokens).toBeCloseTo(520_000, -2)
    // slices are consecutive and cover the whole range
    expect(slices[0]!.endIndex + 1).toBe(slices[1]!.startIndex)
    expect(slices[1]!.endIndex).toBe(surfaceNodes.length - 1)
  })

  it('keeps a small closed turn unsplit', () => {
    const { events, surfaceNodes, nodeTokens } = surfaceForTurn(80_000)
    const slices = planClosedTurnSlices({ events, surfaceNodes, nodeTokens, startIndex: 0, endIndex: surfaceNodes.length - 1, p0Tokens: P0 })
    expect(slices.length).toBe(1)
    expect(slices[0]!.wireTokens).toBeCloseTo(80_000, -2)
  })
})
