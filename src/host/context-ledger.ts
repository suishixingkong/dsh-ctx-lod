/**
 * Read-only context ledger for the current Session surface.
 *
 * The projection is a pure fold over committed Session events. It never writes
 * a Session record: `wire.view` exposes layer-grouped accounting totals plus
 * `meterSegments`, the same model-visible context ordered for the user meter.
 *
 * Meter token estimates intentionally mirror the installed dsh-token-meter's
 * fixed heuristic (text length / 4, fixed per-block + role overhead, and its
 * structural image-reference price). Categories are published separately for
 * system prompts, tool schemas, developer injections, raw messages, and LOD
 * cards, matching the Harness context inspector's composition buckets without
 * applying our separately calibrated solver multiplier.
 */

import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { ownFoldSourceOf } from '../core/spans.js'
import { estimateTokens } from '../core/tokens.js'
import { wireEventText } from '../core/lod1.js'
import {
  isInterimSegmentSource,
  lodLevelOfKind,
  segmentIdOf,
  type LodOwnSource,
} from '../types.js'

/** Client-visible projection key registered through `sessionProjections`. */
export const CONTEXT_LEDGER_PROJECTION_KEY = 'ctxlodLayers' as const
/**
 * Host/client build handshake. The panel renders only when the Client's
 * HOST_PROTOCOL matches this value, proving the running Host and browser bundle
 * come from the same rebuilt plugin. Bump whenever Host folding or the wire
 * view changes.
 */
export const CTXLOD_HOST_PROTOCOL = 'ctxlod-host-v4' as const
/**
 * Bump whenever the persisted projection state changes shape OR its fold
 * semantics change, so stale checkpoint rows are discarded and refolded.
 * v4: accept durable markers that predate the hostProtocol handshake.
 * v5: hide the panel for sessions the native compactor has polluted
 *     (compaction/start|summary|end or a surfaced compact-checkpoint).
 * v6: tool-result `compaction/prune` is routine, not native-compaction pollution;
 *     old v5 rows that treated it as pollution must be refolded.
 * v7: node pricing switched to the same rawEventText character-class estimate
 *     the archive triggers use (panel and decisions are now one meter);
 *     old v7 rows priced with the chars/4 heuristic must be refolded.
 * v8: node pricing dropped assistant history reasoning blocks — thinking-model
 *     routes serialize them as `thinking` without counting them toward the
 *     context window or input billing (dsh-llm-deepseek serialize.ts); old v7
 *     rows that priced reasoning must be refolded.
 */
export const CONTEXT_LEDGER_STATE_VERSION = 8 as const
/** Wire-view shape version; v3 carries the durable managed/legacy status. */
export const CONTEXT_LEDGER_VIEW_VERSION = 3 as const

export type ContextLedgerNodeKind = 'raw' | 'system' | 'developer' | 'card'
export type ContextLedgerMeterKind = 'system' | 'tools' | 'developer' | 'raw' | 'lod'

export interface ContextLedgerNode {
  readonly seq: number
  /** Exact integer estimate of the token content this node contributes. */
  readonly tokens: number
  /** Original-text estimate retained for folded cards; zero for raw nodes. */
  readonly rawTokens: number
  readonly layer: number
  readonly kind: ContextLedgerNodeKind
  readonly id?: string
  readonly interim?: true
  readonly sourceMaxSeq?: number
}

export interface ContextLedgerState {
  readonly nodes: readonly ContextLedgerNode[]
  /** Current request header's tool-schema estimate. */
  readonly toolsTokens: number
  readonly contextWindow?: number
  /**
   * True only after a valid durable `plugin:ctxlod/state` marker was folded in.
   * Unmarked legacy sessions stay false and never render the LOD session panel.
   */
  readonly managed: boolean
  /** Host build/folding protocol advertised to the Client handshake. */
  readonly hostProtocol: typeof CTXLOD_HOST_PROTOCOL
  /**
   * The native compactor wrote to this session (summary, prune, or a surfaced
   * checkpoint). ctxlod cannot archive such a surface safely, so the Client
   * must stay hidden even though the historical durable marker exists.
   */
  readonly nativeCompacted: boolean
}

export interface ContextLedgerCard {
  readonly id: string
  readonly seq: number
  readonly tokens: number
  readonly rawTokens: number
  readonly interim?: true
}

export interface ContextLedgerLayer {
  readonly level: number
  readonly tokens: number
  /** Unfolded raw nodes for LOD0; cards for LOD1+ (including interim S-N cards). */
  readonly count: number
  readonly interimCount: number
  readonly rawTokens: number
  readonly cards: readonly ContextLedgerCard[]
}

/**
 * One contiguous same-kind run in model-visible context order. Leading system
 * prompts, tool schemas, developer injections, uncompressed raw messages, and
 * folded cards each stay in their own category. Adjacent same-kind pieces
 * merge while different kinds remain at their real context positions.
 */
export interface ContextLedgerMeterSegment {
  readonly key: string
  readonly meter: ContextLedgerMeterKind
  readonly layer: number
  readonly tokens: number
  readonly count: number
  /** Interim S-N cards inside a folded-card run. */
  readonly interimCount: number
  readonly firstId?: string
  readonly lastId?: string
}

/** JSON-safe value published to every Client attached to this Session. */
export interface ContextLedgerView {
  readonly version: 3
  readonly estimated: true
  /** Durable plugin-management status; false for legacy sessions. */
  readonly managed: boolean
  /** Host build/folding protocol checked by the Client before rendering. */
  readonly hostProtocol: typeof CTXLOD_HOST_PROTOCOL
  /** True when the native compactor rewrote this session; ctxlod hides its panel. */
  readonly nativeCompacted: boolean
  /** Current model-visible surface estimate, including system and tools. */
  readonly totalTokens: number
  readonly contextWindow?: number
  readonly systemTokens: number
  readonly developerTokens: number
  readonly toolsTokens: number
  /** All non-system, non-tool visible nodes (developer + raw + cards). */
  readonly messageTokens: number
  /** Model-visible slices in context order; colored and summed by the Client. */
  readonly meterSegments: readonly ContextLedgerMeterSegment[]
  /** Existing ctxlod levels in descending order, then LOD0 when it has nodes. */
  readonly layers: readonly ContextLedgerLayer[]
  readonly archivedRawTokens: number
  readonly surfaceCardTokens: number
  readonly savedTokens: number
  /** Saved fraction of the archived raw tokens, in percentage points. */
  readonly savedPercent: number
}

const nonNegativeNumber = z.number().finite().nonnegative()
const nonNegativeInteger = z.number().int().nonnegative()

const contextLedgerNodeSchema = z.object({
  seq: nonNegativeInteger,
  tokens: nonNegativeInteger,
  rawTokens: nonNegativeInteger,
  layer: nonNegativeInteger,
  kind: z.enum(['raw', 'system', 'developer', 'card']),
  id: z.string().optional(),
  interim: z.literal(true).optional(),
  sourceMaxSeq: nonNegativeInteger.optional(),
}).strict()

const contextLedgerStateSchema = z.object({
  nodes: z.array(contextLedgerNodeSchema),
  toolsTokens: nonNegativeInteger,
  contextWindow: z.number().int().positive().optional(),
  managed: z.boolean(),
  hostProtocol: z.literal(CTXLOD_HOST_PROTOCOL),
  nativeCompacted: z.boolean(),
}).strict()

const contextLedgerCardSchema = z.object({
  id: z.string(),
  seq: nonNegativeInteger,
  tokens: nonNegativeInteger,
  rawTokens: nonNegativeInteger,
  interim: z.literal(true).optional(),
}).strict()

const contextLedgerLayerSchema = z.object({
  level: nonNegativeInteger,
  tokens: nonNegativeInteger,
  count: nonNegativeInteger,
  interimCount: nonNegativeInteger,
  rawTokens: nonNegativeInteger,
  cards: z.array(contextLedgerCardSchema),
}).strict()

const contextLedgerMeterSegmentSchema = z.object({
  key: z.string(),
  meter: z.enum(['system', 'tools', 'developer', 'raw', 'lod']),
  layer: nonNegativeInteger,
  tokens: nonNegativeInteger,
  count: nonNegativeInteger,
  interimCount: nonNegativeInteger,
  firstId: z.string().optional(),
  lastId: z.string().optional(),
}).strict()

const contextLedgerViewSchema = z.object({
  version: z.literal(3),
  estimated: z.literal(true),
  managed: z.boolean(),
  hostProtocol: z.literal(CTXLOD_HOST_PROTOCOL),
  nativeCompacted: z.boolean(),
  totalTokens: nonNegativeInteger,
  contextWindow: z.number().int().positive().optional(),
  systemTokens: nonNegativeInteger,
  developerTokens: nonNegativeInteger,
  toolsTokens: nonNegativeInteger,
  messageTokens: nonNegativeInteger,
  meterSegments: z.array(contextLedgerMeterSegmentSchema),
  layers: z.array(contextLedgerLayerSchema),
  archivedRawTokens: nonNegativeInteger,
  surfaceCardTokens: nonNegativeInteger,
  savedTokens: nonNegativeInteger,
  savedPercent: z.number().finite().min(0).max(100),
}).strict()

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function validSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function safeTokens(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  const rounded = Math.ceil(value)
  return Number.isSafeInteger(rounded) ? rounded : 0
}

function stringLength(value: unknown): number {
  return typeof value === 'string' ? value.length : 0
}

function toolCallTokens(block: Record<string, unknown>): number {
  return Math.ceil(stringLength(block.name) / 4)
    + Math.ceil(stringLength(block.arguments) / 4)
    + 4
}

function contentBlockTokens(block: unknown): number {
  if (block === null || typeof block !== 'object') return 4
  const value = block as Record<string, unknown>
  switch (value.type) {
    case 'text':
    case 'reasoning':
      return stringLength(value.text) === 0 ? 4 : Math.ceil(stringLength(value.text) / 4) + 4
    case 'tool-call':
      return toolCallTokens(value)
    case 'image': {
      // Installed dsh-token-meter prices image blocks structurally and ignores
      // an `offloaded` marker; route visual pricing is not part of this
      // heuristic composition panel.
      const { offloaded: _offloaded, ...reference } = value
      try {
        const serialized = JSON.stringify(reference)
        return 4 + Math.ceil((typeof serialized === 'string' ? serialized.length : 0) / 4)
      } catch {
        return 4
      }
    }
    default: {
      try {
        const serialized = JSON.stringify(value)
        return 4 + Math.ceil((typeof serialized === 'string' ? serialized.length : 0) / 4)
      } catch {
        return 4
      }
    }
  }
}

/** dsh-context `xe`: sum per-block estimates, then one message envelope (+4). */
function messageContentTokens(
  content: unknown,
  zeroWhenEmpty: boolean,
): number {
  if (zeroWhenEmpty && (!Array.isArray(content) || content.length === 0)) return 0
  let total = 0
  if (Array.isArray(content)) {
    for (const block of content) total += contentBlockTokens(block)
  }
  return safeTokens(total + 4)
}

/** dsh-context `I`: system blocks use trimmed text lengths and one shared envelope. */
function systemContentTokens(content: unknown): number {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) {
    const value = block !== null && typeof block === 'object'
      ? block as { type?: unknown; text?: unknown }
      : undefined
    if (value?.type === 'text' && typeof value.text === 'string') {
      const length = value.text.trim().length
      if (length === 0) continue
      if (total > 0) total += 2
      total += length
      continue
    }
    try {
      const serialized = JSON.stringify(block)
      if (typeof serialized !== 'string' || serialized.length === 0) continue
      if (total > 0) total += 2
      total += serialized.length
    } catch {
      // Non-serializable blocks contribute nothing, matching dsh-context.
    }
  }
  // dsh-token-meter counts an empty (or whitespace-only) system message as
  // zero. Treating it as one envelope (+4) made an otherwise empty session
  // render a bogus "4 tokens / 100%" meter.
  return total === 0 ? 0 : safeTokens(Math.ceil(total / 4) + 4)
}

function toolsTokensOf(header: unknown): number {
  if (header === null || typeof header !== 'object' || Array.isArray(header)) return 0
  const tools = (header as { tools?: unknown }).tools
  if (!Array.isArray(tools) || tools.length === 0) return 0
  try {
    const text = JSON.stringify(tools)
    return safeTokens(Math.ceil(text.length / 4) + 4)
  } catch {
    return 0
  }
}

const TOKEN_NODE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * Native compactor lifecycle events that mean this Session's surface is being
 * rewritten by the built-in compactor (not ctxlod). ctxlod must never claim it
 * can archive such a session reliably, so its LOD panel stays hidden. A
 * `compact-checkpoint` LLM source, surfaced through a user message, is the
 * durable proof in the message itself and is checked in isNativeCompactionCheckpoint.
 *
 * `compaction/prune` is deliberately NOT a signal: it is the deterministic
 * tool-result pruner's routine head/middle/tail trim of long tool outputs,
 * observed in healthy ctxlod sessions too.
 */
const NATIVE_COMPACTION_TYPES = new Set([
  'compaction/start',
  'compaction/summary',
  'compaction/end',
])

function eventType(event: SessionEvent): string {
  return String((event as unknown as { type?: unknown }).type ?? '')
}

function eventData(event: SessionEvent): unknown {
  return (event as unknown as { data?: unknown }).data
}

function eventSurfaceOp(event: SessionEvent): unknown {
  return (event as unknown as { surfaceOp?: unknown }).surfaceOp
}

/** The native compactor's surfaced checkpoint is a `user/message` with source.kind = compact-checkpoint. */
function isNativeCompactionCheckpoint(event: SessionEvent): boolean {
  if (eventType(event) !== 'user/message') return false
  const data = eventData(event)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  const record = data as { source?: unknown; message?: { source?: unknown } }
  const source = record.message?.source ?? record.source
  return source !== null && typeof source === 'object'
    && (source as { kind?: unknown }).kind === 'compact-checkpoint'
}

/** Support both `{ message }` envelopes and user/developer top-level content. */
function messageOf(event: SessionEvent, type: string): {
  content?: unknown
  source?: unknown
} | undefined {
  const data = eventData(event)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
  const record = data as { message?: unknown; content?: unknown; source?: unknown }
  if (record.message !== null && typeof record.message === 'object' && !Array.isArray(record.message)) {
    return record.message as { content?: unknown; source?: unknown }
  }
  if (type === 'user/message' || type === 'developer/message' || type === 'system/message') {
    return { content: record.content, source: record.source }
  }
  return undefined
}

function maxSourceSeq(source: LodOwnSource, fallback: number): number {
  let max = fallback
  if (validSeq(source.coveredMaxSeq)) max = Math.max(max, source.coveredMaxSeq)
  if (Array.isArray(source.sourceSpans)) {
    for (const span of source.sourceSpans) {
      if (!Array.isArray(span)) continue
      const end = span[1]
      if (validSeq(end)) max = Math.max(max, end)
    }
  }
  return max
}

function cardIdOf(source: LodOwnSource): string | undefined {
  if (isInterimSegmentSource(source)) {
    return segmentIdOf(source)?.trim() || undefined
  }
  if ('cardId' in source && typeof source.cardId === 'string') {
    return source.cardId.trim() || undefined
  }
  return undefined
}

function layerOfSource(source: LodOwnSource): number {
  if (isInterimSegmentSource(source)) return 1
  return lodLevelOfKind(source.kind) ?? (validSeq(source.level) && source.level >= 1 ? source.level : 1)
}

function cardNodeOf(event: SessionEvent, source: LodOwnSource): ContextLedgerNode {
  const seq = validSeq(event.seq) ? event.seq : 0
  const level = layerOfSource(source)
  const id = cardIdOf(source)
  const interim = isInterimSegmentSource(source)
  // Same meter as the archive triggers: the card contributes what its own
  // frozen text would weigh under the shared character-class estimate.
  const tokens = estimateTokens(wireEventText(event))
  return {
    seq,
    tokens,
    rawTokens: safeTokens(typeof source.rawTokens === 'number' ? source.rawTokens : 0),
    layer: level,
    kind: 'card',
    ...(id === undefined ? {} : { id }),
    ...(interim ? { interim: true as const } : {}),
    sourceMaxSeq: maxSourceSeq(source, seq),
  }
}

function regularNodeOf(event: SessionEvent, type: string): ContextLedgerNode {
  const seq = validSeq(event.seq) ? event.seq : 0
  let kind: ContextLedgerNodeKind = 'raw'
  if (type === 'system/message') kind = 'system'
  else if (type === 'developer/message') kind = 'developer'
  // Panel and archive triggers share one meter: wireEventText over the event's
  // actually-sent text (assistant history reasoning excluded — thinking-model
  // routes keep it out of the context window and input billing). System
  // messages keep their trimmed-length heuristic (they are never foldable).
  let tokens = 0
  if (type === 'system/message') {
    tokens = systemContentTokens(messageOf(event, type)?.content)
  } else {
    tokens = estimateTokens(wireEventText(event))
  }
  return {
    seq,
    tokens,
    rawTokens: 0,
    layer: 0,
    kind,
  }
}

/** Pure event node classification used by the fold and by direct unit tests. */
export function contextLedgerNodeOf(event: SessionEvent): ContextLedgerNode | undefined {
  const own = ownFoldSourceOf(event)
  if (own !== undefined) return cardNodeOf(event, own)
  const type = eventType(event)
  if (!TOKEN_NODE_TYPES.has(type)) return undefined
  return regularNodeOf(event, type)
}

/**
 * Pure transition over one committed event. Unrelated events return the exact
 * same state reference, as required by the Session projection drive.
 */
export function applyContextLedgerEvent(
  state: ContextLedgerState,
  event: SessionEvent,
): ContextLedgerState {
  const type = eventType(event)

  if (NATIVE_COMPACTION_TYPES.has(type)) {
    return state.nativeCompacted ? state : { ...state, nativeCompacted: true }
  }

  if (type === 'plugin:ctxlod/state') {
    const data = eventData(event)
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return state
    const record = data as {
      schemaVersion?: unknown
      managed?: unknown
      activeConfigHash?: unknown
    }
    const validManaged = record.schemaVersion === 1 && record.managed === true
      && typeof record.activeConfigHash === 'string'
    const nextProtocol = state.hostProtocol === CTXLOD_HOST_PROTOCOL
      ? state
      : { ...state, hostProtocol: CTXLOD_HOST_PROTOCOL }
    return validManaged && !nextProtocol.managed
      ? { ...nextProtocol, managed: true }
      : nextProtocol
  }

  if (type === 'request/header') {
    const data = eventData(event)
    const header = data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as { header?: unknown }).header
      : undefined
    const nextTools = toolsTokensOf(header)
    return Object.is(nextTools, state.toolsTokens) ? state : { ...state, toolsTokens: nextTools }
  }

  if (type === 'request/context') {
    const data = eventData(event)
    const raw = data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as { contextWindow?: unknown }).contextWindow
      : undefined
    if (!validSeq(raw) || raw <= 0) {
      if (state.contextWindow === undefined) return state
      const { contextWindow: _removed, ...rest } = state
      return rest
    }
    return state.contextWindow === raw ? state : { ...state, contextWindow: raw }
  }

  const op = eventSurfaceOp(event)
  if (op === 'append') {
    const node = contextLedgerNodeOf(event)
    const nextCompacted = state.nativeCompacted || isNativeCompactionCheckpoint(event)
    if (nextCompacted && !state.nativeCompacted) {
      const nextNodes = node === undefined ? state.nodes : [...state.nodes, node]
      return { ...state, nodes: nextNodes, nativeCompacted: true }
    }
    return node === undefined ? state : { ...state, nodes: [...state.nodes, node] }
  }
  if (op !== null && typeof op === 'object' && !Array.isArray(op)) {
    const replace = op as { op?: unknown; startSeq?: unknown; endSeq?: unknown }
    if (replace.op !== 'replace' || !validSeq(replace.startSeq) || !validSeq(replace.endSeq)) return state
    // A surface replacement is positional, not a numeric seq interval. A
    // delayed fold can legitimately replace nodes whose seq order is reversed
    // (the earlier turn was committed later); DSH still accepts the operation.
    // Locate the endpoints by their current surface indexes instead.
    const startIndex = state.nodes.findIndex(node => node.seq === replace.startSeq)
    const endIndex = startIndex < 0
      ? -1
      : state.nodes.findIndex((node, index) => index >= startIndex && node.seq === replace.endSeq)
    if (startIndex < 0 || endIndex < startIndex) return state
    const nextNodes = state.nodes.slice()
    const replacement = contextLedgerNodeOf(event)
    nextNodes.splice(
      startIndex,
      endIndex - startIndex + 1,
      ...(replacement === undefined ? [] : [replacement]),
    )
    return { ...state, nodes: nextNodes }
  }

  return state
}

function emptyLayer(level: number): {
  tokens: number
  count: number
  interimCount: number
  rawTokens: number
  cards: ContextLedgerCard[]
} {
  return { tokens: 0, count: 0, interimCount: 0, rawTokens: 0, cards: [] }
}

function meterKindOf(node: ContextLedgerNode): ContextLedgerMeterKind {
  if (node.kind === 'card') return 'lod'
  if (node.kind === 'system') return 'system'
  if (node.kind === 'developer') return 'developer'
  return 'raw'
}

/** Materialize the Client-visible estimate from the fold state. */
export function contextLedgerView(state: ContextLedgerState): ContextLedgerView {
  const layers = new Map<number, ReturnType<typeof emptyLayer>>()
  const meterSegments: ContextLedgerMeterSegment[] = []
  const toolsTokens = safeTokens(state.toolsTokens)
  let toolsPlaced = false
  const appendMeterPiece = (
    key: string,
    meter: ContextLedgerMeterKind,
    layer: number,
    tokens: number,
    id?: string,
    interim = false,
  ): void => {
    if (tokens <= 0) return
    const last = meterSegments[meterSegments.length - 1]
    if (last !== undefined && last.meter === meter && last.layer === layer) {
      meterSegments[meterSegments.length - 1] = {
        ...last,
        tokens: last.tokens + tokens,
        count: last.count + 1,
        interimCount: last.interimCount + (interim ? 1 : 0),
        ...(id === undefined ? {} : {
          ...(last.firstId === undefined ? { firstId: id } : {}),
          lastId: id,
        }),
      }
      return
    }
    meterSegments.push({
      key,
      meter,
      layer,
      tokens,
      count: 1,
      interimCount: interim ? 1 : 0,
      ...(id === undefined ? {} : { firstId: id, lastId: id }),
    })
  }
  const placeTools = (): void => {
    if (toolsPlaced || toolsTokens <= 0) return
    appendMeterPiece('tools', 'tools', 0, toolsTokens)
    toolsPlaced = true
  }
  let systemTokens = 0
  let developerTokens = 0
  let totalTokens = 0
  let archivedRawTokens = 0
  let surfaceCardTokens = 0

  for (const node of state.nodes) {
    // Tool schemas belong to the request header, before the conversation
    // messages. Leading system messages stay ahead of them in model order.
    if (node.kind !== 'system') placeTools()
    const tokens = safeTokens(node.tokens)
    totalTokens += tokens
    const meter = meterKindOf(node)
    const meterLayer = node.kind === 'card' ? node.layer : 0
    appendMeterPiece(
      (node.kind === 'card' ? 'card:' : 'node:') + String(node.seq),
      meter,
      meterLayer,
      tokens,
      node.kind === 'card' ? node.id : undefined,
      node.kind === 'card' && node.interim === true,
    )
    if (node.kind === 'system') {
      systemTokens += tokens
      continue
    }
    if (node.kind === 'developer') {
      developerTokens += tokens
      continue
    }
    const bucket = layers.get(node.layer) ?? emptyLayer(node.layer)
    layers.set(node.layer, bucket)
    bucket.tokens += tokens
    if (node.kind === 'card') {
      const rawTokens = safeTokens(node.rawTokens)
      archivedRawTokens += rawTokens
      surfaceCardTokens += tokens
      bucket.rawTokens += rawTokens
      bucket.count += 1
      if (node.interim === true) bucket.interimCount += 1
      bucket.cards.push({
        id: node.id ?? ('L' + String(node.layer)),
        seq: node.seq,
        tokens,
        rawTokens,
        ...(node.interim === true ? { interim: true as const } : {}),
      })
    } else {
      bucket.count += 1
    }
  }

  placeTools()
  totalTokens += toolsTokens
  const messageTokens = Math.max(0, totalTokens - systemTokens - toolsTokens)
  const savedTokens = Math.max(0, archivedRawTokens - surfaceCardTokens)
  const savedPercent = archivedRawTokens > 0
    ? Math.round(Math.max(0, Math.min(100, savedTokens / archivedRawTokens * 100)) * 10) / 10
    : 0
  const orderedLayers: ContextLedgerLayer[] = [...layers.entries()]
    .sort(([left], [right]) => right - left)
    .map(([level, bucket]) => ({
      level,
      tokens: bucket.tokens,
      count: bucket.count,
      interimCount: bucket.interimCount,
      rawTokens: bucket.rawTokens,
      cards: bucket.cards,
    }))

  return {
    version: CONTEXT_LEDGER_VIEW_VERSION,
    estimated: true,
    // A session the native compactor has claimed keeps its durable marker, but
    // ctxlod can no longer archive it reliably: expose it as unmanaged so the
    // Client hides the LOD panel instead of showing a lying healthy meter.
    managed: state.managed && state.hostProtocol === CTXLOD_HOST_PROTOCOL && !state.nativeCompacted,
    hostProtocol: state.hostProtocol,
    nativeCompacted: state.nativeCompacted,
    totalTokens,
    ...(state.contextWindow === undefined ? {} : { contextWindow: state.contextWindow }),
    systemTokens,
    developerTokens,
    toolsTokens,
    messageTokens,
    meterSegments,
    layers: orderedLayers,
    archivedRawTokens,
    surfaceCardTokens,
    savedTokens,
    savedPercent,
  }
}

/** Host-side projection definition registered with `ctx.sessionProjections`. */
export const contextLedgerProjectionDefinition = {
  key: CONTEXT_LEDGER_PROJECTION_KEY,
  stateVersion: CONTEXT_LEDGER_STATE_VERSION,
  stateSchema: contextLedgerStateSchema,
  init: (): ContextLedgerState => ({
    nodes: [], toolsTokens: 0, managed: false, hostProtocol: CTXLOD_HOST_PROTOCOL,
    nativeCompacted: false,
  }),
  apply: applyContextLedgerEvent,
  wire: {
    viewSchema: contextLedgerViewSchema,
    view: contextLedgerView,
    // This is an on-demand inspector projection, not session-list summary
    // material. Keep its full cards/meter payload out of the sidebar index.
    summary: false,
  },
} as const

/** Keep a defensive parser exported for hosts and tests that consume the wire view. */
export function parseContextLedgerView(value: unknown): ContextLedgerView {
  return contextLedgerViewSchema.parse(value)
}
