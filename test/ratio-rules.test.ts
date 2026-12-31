import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SOLVER_RULES,
  resolveSolverRules,
  solve,
  type SolverBlock,
  type SolverInput,
} from '../src/core/solver.js'
import type { Span } from '../src/core/spans.js'
import { DEFAULT_WINDOW_RATIOS } from '../src/config.js'

function rawTurns(count: number, tokensEach: number): SolverBlock[] {
  let sourceSeq = 1
  return Array.from({ length: count }, (_, index) => {
    const span: Span = [sourceSeq, sourceSeq]
    sourceSeq += 3
    return {
      id: 'raw:' + String(index),
      startIndex: index,
      endIndex: index,
      kind: 'raw-turn',
      level: 0,
      currentTokens: tokensEach,
      rawTokens: tokensEach,
      sourceSpans: [span],
      protected: false,
      zoomHeat: 0,
      turnStartSeq: index * 3 + 1,
      turnEndSeq: index * 3 + 2,
    }
  })
}

function solveFor(blocks: readonly SolverBlock[], overrides: Partial<SolverInput>): ReturnType<typeof solve> {
  const nodeTokens = new Array<number>(blocks.length).fill(0)
  for (const block of blocks) nodeTokens[block.startIndex] = block.currentTokens
  return solve({
    sessionId: 'ratio-rules-test',
    mode: 'default',
    blocks,
    nodeTokens,
    baseTokens: 0,
    contextWindow: 1_000_000,
    lastCachedIdx: null,
    availableArtifacts: [],
    measureLod1: () => ({ cardTokens: 40, rawTokens: 500 }),
    ...overrides,
  })
}

describe('contextWindow ratio rules', () => {
  it('ships 1M-balanced ratio defaults and resolves them to the documented 1M thresholds', () => {
    expect(DEFAULT_WINDOW_RATIOS).toEqual({
      lod0PrebakeRatio: 0.225,
      lod0ReplaceRatio: 0.3,
      lod1PrebakeRatio: 0.1125,
      lod1ReplaceRatio: 0.15,
      lod2PlusPrebakeRatio: 0.0525,
      lod2PlusReplaceRatio: 0.075,
      turnSummaryThresholdRatio: 0.12,
    })
    const resolved = resolveSolverRules({ ...DEFAULT_SOLVER_RULES, ...DEFAULT_WINDOW_RATIOS }, 1_000_000)
    expect(resolved).toMatchObject({
      lod0PrebakeTokens: 225_000,
      lod0ReplaceTokens: 300_000,
      lod1PrebakeTokens: 112_500,
      lod1ReplaceTokens: 150_000,
      lod2PlusPrebakeTokens: 52_500,
      lod2PlusReplaceTokens: 75_000,
      turnSummaryThresholdTokens: 120_000,
      emergencyCeilingRatio: 0.85,
    })
  })

  it('resolves every optional ratio against contextWindow with floor and returns token rules only', () => {
    const resolved = resolveSolverRules({
      lod0PrebakeRatio: 0.225,
      lod0ReplaceRatio: 0.3,
      lod1PrebakeRatio: 0.1125,
      lod1ReplaceRatio: 0.15,
      lod2PlusPrebakeRatio: 0.0525,
      lod2PlusReplaceRatio: 0.075,
      turnSummaryThresholdRatio: 0.12,
      emergencyCeilingRatio: 0.8,
    }, 1_000_000)
    expect(resolved).toEqual({
      lod0PrebakeTokens: 225_000,
      lod0ReplaceTokens: 300_000,
      lod1PrebakeTokens: 112_500,
      lod1ReplaceTokens: 150_000,
      lod2PlusPrebakeTokens: 52_500,
      lod2PlusReplaceTokens: 75_000,
      turnSummaryThresholdTokens: 120_000,
      emergencyCeilingRatio: 0.8,
    })
    expect('lod0PrebakeRatio' in resolved).toBe(false)

    const floored = resolveSolverRules({ lod0PrebakeRatio: 0.2, lod0ReplaceRatio: 0.3 }, 524_288)
    expect(floored.lod0PrebakeTokens).toBe(Math.floor(524_288 * 0.2))
    expect(Number.isInteger(floored.lod0PrebakeTokens)).toBe(true)
  })

  it('rejects equal or inverted effective thresholds (P0 must be strictly less than M0)', () => {
    expect(() => resolveSolverRules({
      lod0PrebakeRatio: 0.3,
      lod0ReplaceRatio: 0.3,
    }, 1_000_000)).toThrow(RangeError)
    expect(() => resolveSolverRules({
      lod0PrebakeTokens: 300_000,
      lod0ReplaceTokens: 300_000,
      lod0PrebakeRatio: 0,
      lod0ReplaceRatio: 0,
    }, 1_000_000)).toThrow(RangeError)
    expect(() => resolveSolverRules({
      lod1PrebakeRatio: 0.15,
      lod1ReplaceRatio: 0.15,
    }, 1_000_000)).toThrow(RangeError)
    expect(() => resolveSolverRules({
      lod2PlusPrebakeRatio: 0.075,
      lod2PlusReplaceRatio: 0.075,
    }, 1_000_000)).toThrow(RangeError)
    expect(() => resolveSolverRules({
      lod2PlusPrebakeTokens: 50_000,
      lod2PlusReplaceTokens: 50_000,
      lod2PlusPrebakeRatio: 0,
      lod2PlusReplaceRatio: 0,
    }, 1_000_000)).toThrow(RangeError)
  })

  it('lets each configured ratio override its corresponding absolute token value only', () => {
    const resolved = resolveSolverRules({
      ...DEFAULT_SOLVER_RULES,
      lod0PrebakeTokens: 1,
      lod0PrebakeRatio: 0.2,
      lod0ReplaceTokens: 900_000_000,
      lod1PrebakeTokens: 2,
      lod1PrebakeRatio: 0.05,
      lod1ReplaceTokens: 60_000,
      turnSummaryThresholdTokens: 1,
      turnSummaryThresholdRatio: 0.1,
    }, 1_000_000)
    expect(resolved.lod0PrebakeTokens).toBe(200_000)
    expect(resolved.lod0ReplaceTokens).toBe(900_000_000)
    expect(resolved.lod1PrebakeTokens).toBe(50_000)
    expect(resolved.lod1ReplaceTokens).toBe(60_000)
    expect(resolved.lod2PlusPrebakeTokens).toBe(DEFAULT_SOLVER_RULES.lod2PlusPrebakeTokens)
    expect(resolved.lod2PlusReplaceTokens).toBe(DEFAULT_SOLVER_RULES.lod2PlusReplaceTokens)
    expect(resolved.turnSummaryThresholdTokens).toBe(100_000)
  })

  it('recomputes thresholds for different windows without mutating the input rules', () => {
    const input = {
      ...DEFAULT_SOLVER_RULES,
      lod0PrebakeTokens: 1,
      lod0ReplaceTokens: 2,
      lod0PrebakeRatio: 0.2,
      lod0ReplaceRatio: 0.3,
      turnSummaryThresholdTokens: 1,
      turnSummaryThresholdRatio: 0.1,
    }
    const small = resolveSolverRules(input, 524_288)
    const large = resolveSolverRules(input, 1_048_576)
    expect(small.lod0PrebakeTokens).toBe(Math.floor(524_288 * 0.2))
    expect(small.lod0ReplaceTokens).toBe(Math.floor(524_288 * 0.3))
    expect(small.turnSummaryThresholdTokens).toBe(Math.floor(524_288 * 0.1))
    expect(large.lod0PrebakeTokens).toBe(Math.floor(1_048_576 * 0.2))
    expect(large.lod0ReplaceTokens).toBe(Math.floor(1_048_576 * 0.3))
    expect(large.turnSummaryThresholdTokens).toBe(Math.floor(1_048_576 * 0.1))
    expect(large.lod0PrebakeTokens).toBeGreaterThan(small.lod0PrebakeTokens)
    expect(input.lod0PrebakeTokens).toBe(1)
    expect(input.lod0ReplaceTokens).toBe(2)
    expect(input.lod0PrebakeRatio).toBe(0.2)
  })

  it('rejects invalid ratios, missing positive windows, and inverted effective thresholds', () => {
    for (const ratio of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, '0.2' as never]) {
      expect(() => resolveSolverRules({ lod0PrebakeRatio: ratio }, 1_000_000)).toThrow(RangeError)
      expect(() => resolveSolverRules({ turnSummaryThresholdRatio: ratio }, 1_000_000)).toThrow(RangeError)
    }
    expect(() => resolveSolverRules({ lod0PrebakeRatio: 0.2 }, 0)).toThrow(RangeError)
    expect(() => resolveSolverRules({
      lod0PrebakeRatio: 0.4,
      lod0ReplaceRatio: 0.3,
    }, 1_000_000)).toThrow(RangeError)
    // Mixed ratio/token pairs are validated after scaling at runtime.
    expect(() => resolveSolverRules({
      ...DEFAULT_SOLVER_RULES,
      lod0PrebakeRatio: 0.5,
      lod0ReplaceTokens: 100_000,
    }, 1_000_000)).toThrow(RangeError)
    expect(() => resolveSolverRules({
      ...DEFAULT_SOLVER_RULES,
      lod0PrebakeRatio: 0.5,
      lod0ReplaceTokens: 100_000,
    }, 100_000)).not.toThrow()
  })

  it('treats ratio 0 as disabled and falls back to the corresponding absolute token values', () => {
    const resolved = resolveSolverRules({
      ...DEFAULT_SOLVER_RULES,
      lod0PrebakeTokens: 1_234,
      lod0ReplaceTokens: 2_345,
      lod0PrebakeRatio: 0,
      lod0ReplaceRatio: 0,
      lod2PlusPrebakeTokens: 300,
      lod2PlusReplaceTokens: 400,
      lod2PlusPrebakeRatio: 0,
      lod2PlusReplaceRatio: 0,
      turnSummaryThresholdTokens: 42,
      turnSummaryThresholdRatio: 0,
    }, 1_000_000)
    expect(resolved).toMatchObject({
      lod0PrebakeTokens: 1_234,
      lod0ReplaceTokens: 2_345,
      lod2PlusPrebakeTokens: 300,
      lod2PlusReplaceTokens: 400,
      turnSummaryThresholdTokens: 42,
    })
  })

  it('drives solver thresholds from the window and ignores overridden absolute tokens', () => {
    const blocks = rawTurns(5, 500)
    const rules = {
      ...DEFAULT_SOLVER_RULES,
      lod0PrebakeTokens: 1_000_000_000,
      lod0ReplaceTokens: 2_000_000_000,
      lod0PrebakeRatio: 0.001,
      lod0ReplaceRatio: 0.002,
    }
    const scaled = solveFor(blocks, { contextWindow: 1_000_000, rules })
    expect(scaled.actions.map(action => [action.startIndex, action.endIndex])).toEqual([[0, 0], [1, 1]])
    expect(scaled.telemetry.layers.find(layer => layer.level === 0)).toMatchObject({
      prebakeTokens: 1000,
      replaceTokens: 2000,
    })

    const largerWindow = solveFor(blocks, { contextWindow: 10_000_000, rules })
    expect(largerWindow.actions).toEqual([])
    expect(largerWindow.telemetry.layers.find(layer => layer.level === 0)).toMatchObject({
      prebakeTokens: 10_000,
      replaceTokens: 20_000,
    })
  })
})
