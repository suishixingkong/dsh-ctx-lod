/**
 * Batched LOD1 brick planning across consecutive closed turns.
 *
 * Small closed turns no longer receive one archive card each: consecutive
 * light turns accumulate until their combined wire-visible raw volume reaches
 * about P0, then the whole run is archived as ONE LOD1 card. The planner is a
 * pure function so tests can drive every boundary rule without a session.
 *
 * Semantics mirror `closed-turn-slices.ts`:
 * - flush once the accumulated prefix reaches P0 (about P0, not at least P0);
 * - if adding the next turn would overshoot P0 and the current accumulation is
 *   already a non-tiny tail (>= 30% P0), flush first (minTail absorption);
 * - a trailing remainder below P0 stays pending for future turns;
 * - oversized turns are sliced per P0 and heavy turns are archived solo.
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

export interface TurnBatchEntry {
  readonly turnStartSeq: number
  readonly turnEndSeq: number
  /** 1-based canonical turn ordinal among all turn/start events. */
  readonly ordinal: number
  /** Surface index of the turn's first own node (must be contiguous across the run). */
  readonly startIndex: number
  /** Surface index of the turn's last own node. */
  readonly endIndex: number
  /** Wire-priced tokens of the turn's own surface nodes. */
  readonly wireTokens: number
}

export interface TurnBatchSlice {
  /** Half-open [start, end) into the ordered turn entries of one run. */
  readonly first: number
  /** Exclusive end index. */
  readonly last: number
  readonly wireTokens: number
}

export interface TurnBatchPlan {
  /** Oversized turns sliced at closure: archived per slice immediately. */
  readonly soloSlices: number[]
  /** Heavy turns (non-body above the summary threshold): archived solo immediately. */
  readonly soloHeavies: number[]
  /** Turns that must stay one-card-per-turn (barrier or injection inside). */
  readonly soloOthers: number[]
  /** Complete runs flushed as batched cards now. */
  readonly flush: readonly TurnBatchSlice[]
  /** Trailing light turns still below P0, waiting for future turns. */
  readonly pending: readonly TurnBatchSlice[]
}

export interface TurnBatchInput {
  readonly p0Tokens: number
  /** Minimum flush fraction of P0 (default 0.3, mirrors minTailRatio). */
  readonly minFlushRatio?: number
  /** Turns up to this multiple of P0 are light (default 1.2, mirrors smallTurnRatio). */
  readonly smallTurnRatio?: number
  /** Flush every light run immediately (one card per turn). */
  readonly forceSolo?: boolean
  /**
   * Below this P0 the planner degenerates to one card per turn (tests and
   * tiny configurations): a P0 smaller than any turn can neither batch nor
   * slice sensibly, so every closed turn flushes immediately instead.
   */
  readonly forceSoloBelowTokens?: number
}

const MIN_FLUSH_RATIO_DEFAULT = 0.3
const SMALL_TURN_RATIO_DEFAULT = 1.2
const FORCE_SOLO_BELOW_TOKENS_DEFAULT = 20

/**
 * Derive batch decisions for consecutive closed turns.
 *
 * `entries` must already be ordered and carry each turn's contiguous surface
 * range and wire tokens; `slicedTurnStartSeqs` names turns that were sliced at
 * closure and `heavyTurnStartSeqs` names turns that need a per-turn summary —
 * both are archived solo and reset the light run.
 */
export function planClosedTurnBatches(
  entries: readonly TurnBatchEntry[],
  slicedTurnStartSeqs: ReadonlySet<number>,
  heavyTurnStartSeqs: ReadonlySet<number>,
  input: TurnBatchInput,
): TurnBatchPlan {
  const { p0Tokens } = input
  const minFlushRatio = input.minFlushRatio ?? MIN_FLUSH_RATIO_DEFAULT
  const smallTurnRatio = input.smallTurnRatio ?? SMALL_TURN_RATIO_DEFAULT
  const minFlush = p0Tokens * minFlushRatio
  const forceSolo = input.forceSolo === true
    || p0Tokens < (input.forceSoloBelowTokens ?? FORCE_SOLO_BELOW_TOKENS_DEFAULT)
  const plan: {
    soloSlices: number[]
    soloHeavies: number[]
    soloOthers: number[]
    flush: TurnBatchSlice[]
    pending: TurnBatchSlice[]
  } = {
    soloSlices: [],
    soloHeavies: [],
    soloOthers: [],
    flush: [],
    pending: [],
  }

  let run: number[] = []
  let runTokens = 0
  let runStartIndex: number | undefined
  let previousEntry: TurnBatchEntry | undefined

  const resetRun = (): void => {
    run = []
    runTokens = 0
    runStartIndex = undefined
  }

  const flushRun = (target: 'flush' | 'pending'): void => {
    if (run.length === 0) { resetRun(); return }
    target === 'flush'
      ? plan.flush.push({ first: run[0] as number, last: run[run.length - 1]! + 1, wireTokens: runTokens })
      : plan.pending.push({ first: run[0] as number, last: run[run.length - 1]! + 1, wireTokens: runTokens })
    resetRun()
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as TurnBatchEntry
    if (slicedTurnStartSeqs.has(entry.turnStartSeq)) {
      flushRun('flush')
      plan.soloSlices.push(index)
      previousEntry = entry
      continue
    }
    if (heavyTurnStartSeqs.has(entry.turnStartSeq)) {
      flushRun('flush')
      plan.soloHeavies.push(index)
      previousEntry = entry
      continue
    }
    // A light run must be surface-contiguous: any surface node between two
    // turns' own ranges (system message, retry control, foreign fold) breaks
    // the run because one atomic replace can never cross protected nodes.
    const contiguous = previousEntry !== undefined && runStartIndex !== undefined
      && entry.startIndex === previousEntry.endIndex + 1
    const selfContiguous = entry.endIndex >= entry.startIndex
    if (!contiguous || !selfContiguous) {
      flushRun('flush')
      if (!selfContiguous) {
        // Cannot plan a safe single-range fold for this turn (its own surface
        // nodes are split by mid-turn material); leave it to the one-per-turn
        // fallback path in the caller.
        plan.soloOthers.push(index)
        previousEntry = entry
        continue
      }
    }
    if (runStartIndex === undefined) runStartIndex = entry.startIndex
    // Overshoot control: flush before a turn that would exceed P0 when the
    // current accumulation is already a substantial prefix.
    if (runTokens > 0 && runTokens + entry.wireTokens > p0Tokens && runTokens >= minFlush) {
      flushRun('flush')
      runStartIndex = entry.startIndex
    }
    run.push(index)
    runTokens += entry.wireTokens
    if (forceSolo || runTokens >= p0Tokens) flushRun('flush')
    previousEntry = entry
  }
  flushRun('pending')
  return plan
}
