/**
 * Balanced prefix slicing for oversized closed turns.
 *
 * A closed turn whose wire-visible raw text exceeds P0 must not be replaced as
 * one atomic block: doing so can drop the retained raw tail far below
 * `M0 - P0` (or to near zero when the turn itself reaches M0). This planner
 * divides a closed turn into consecutive, causally aligned fold spans of about
 * P0 each, merging an undersized final tail into the preceding slice so no
 * tiny fragment is ever produced.
 */
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { planFoldSpan } from './spans.js'

export interface ClosedTurnSlice {
  readonly startIndex: number
  readonly endIndex: number
  readonly wireTokens: number
  readonly sourceSpans: readonly (readonly [number, number])[]
}

export interface ClosedTurnSliceInput {
  readonly events: readonly SessionEvent[]
  /** Full ordered model-visible surface node seqs. */
  readonly surfaceNodes: readonly number[]
  /** Wire-priced tokens aligned with `surfaceNodes`. */
  readonly nodeTokens: readonly number[]
  /** Inclusive range of this closed turn's raw nodes inside `surfaceNodes`. */
  readonly startIndex: number
  readonly endIndex: number
  /** P0 in wire tokens. */
  readonly p0Tokens: number
  /** Minimum final tail as a fraction of P0 (default 0.3). */
  readonly minTailRatio?: number
  /** Turns up to this multiple of P0 stay unsplit (default 1.2). */
  readonly smallTurnRatio?: number
}

function sumTokens(nodeTokens: readonly number[], start: number, end: number): number {
  let total = 0
  for (let index = start; index <= end; index += 1) total += nodeTokens[index] ?? 0
  return total
}

function advanceByTokens(
  nodeTokens: readonly number[],
  startIndex: number,
  endIndex: number,
  target: number,
): number {
  let acc = 0
  for (let index = startIndex; index <= endIndex; index += 1) {
    acc += nodeTokens[index] ?? 0
    if (acc >= target) return index
  }
  return endIndex
}

/**
 * Compute target (pre-causal-alignment) slice ranges by walking the token
 * weights from the left. Prefix slices stop at ~P0; an undersized final tail
 * (< minTail) is merged back into the preceding slice.
 */
export function targetClosedTurnSliceRanges(
  nodeTokens: readonly number[],
  startIndex: number,
  endIndex: number,
  p0Tokens: number,
  minTailRatio = 0.3,
  smallTurnRatio = 1.2,
): readonly (readonly [number, number])[] {
  if (!(p0Tokens > 0) || endIndex < startIndex) return [[startIndex, endIndex]]
  const total = sumTokens(nodeTokens, startIndex, endIndex)
  const minTail = p0Tokens * minTailRatio
  if (total <= p0Tokens * smallTurnRatio) {
    return [[startIndex, endIndex]]
  }
  // Repeatedly cut a ~P0 prefix while the remaining material would leave a
  // non-tiny tail (remaining > P0 + minTail). The final slice absorbs that tail
  // so 520k → [250k, 270k], 331.6k → [250k, 81.6k], 320k → [320k],
  // 750k → [250k, 250k, 250k].
  const ranges: (readonly [number, number])[] = []
  let cursor = startIndex
  let remaining = total
  while (remaining > p0Tokens + minTail && cursor < endIndex) {
    const targetEnd = advanceByTokens(nodeTokens, cursor, endIndex, p0Tokens)
    if (targetEnd >= endIndex) return [[startIndex, endIndex]]
    const consumed = sumTokens(nodeTokens, cursor, targetEnd)
    if (consumed <= 0) return [[startIndex, endIndex]]
    ranges.push([cursor, targetEnd] as const)
    cursor = targetEnd + 1
    remaining -= consumed
  }
  if (cursor > endIndex) return [[startIndex, endIndex]]
  ranges.push([cursor, endIndex] as const)
  return ranges
}

/**
 * Plan causally aligned consecutive slices for one closed turn.
 * Every returned slice is guaranteed to satisfy `planFoldSpan`'s exact range
 * check; if causal alignment cannot produce disjoint covering slices, the
 * planner returns the single whole-turn slice.
 */
export function planClosedTurnSlices(input: ClosedTurnSliceInput): readonly ClosedTurnSlice[] {
  const { events, surfaceNodes, nodeTokens, startIndex, endIndex, p0Tokens } = input
  const total = sumTokens(nodeTokens, startIndex, endIndex)
  const targets = targetClosedTurnSliceRanges(
    nodeTokens, startIndex, endIndex, p0Tokens, input.minTailRatio ?? 0.3, input.smallTurnRatio ?? 1.2,
  )
  if (targets.length <= 1) {
    const plan = planFoldSpan({ events, surfaceNodes }, startIndex, endIndex)
    if (plan.startIndex !== startIndex || plan.endIndex !== endIndex) return []
    return [{ startIndex, endIndex, wireTokens: total, sourceSpans: plan.sourceSpans }]
  }

  const slices: ClosedTurnSlice[] = []
  let cursor = startIndex
  for (let index = 0; index < targets.length; index += 1) {
    const [targetStart, targetEnd] = targets[index] as readonly [number, number]
    if (targetStart !== cursor) return []
    const last = index === targets.length - 1
    const candidateEnd = last ? endIndex : targetEnd
    const plan = planFoldSpan({ events, surfaceNodes }, cursor, candidateEnd)
    if (plan.startIndex !== cursor) return []
    if (last) {
      if (plan.endIndex !== endIndex) {
        // Causal alignment overflowed into a later target: fall back to
        // whole-turn instead of producing overlapping slices.
        return []
      }
      slices.push({
        startIndex: cursor,
        endIndex,
        wireTokens: sumTokens(nodeTokens, cursor, endIndex),
        sourceSpans: plan.sourceSpans,
      })
      break
    }
    if (plan.endIndex >= endIndex || plan.endIndex > targetEnd) return []
    slices.push({
      startIndex: cursor,
      endIndex: plan.endIndex,
      wireTokens: sumTokens(nodeTokens, cursor, plan.endIndex),
      sourceSpans: plan.sourceSpans,
    })
    cursor = plan.endIndex + 1
  }
  return slices.length > 0 ? slices : []
}
