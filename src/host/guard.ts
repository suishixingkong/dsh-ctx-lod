/**
 * Host guardrails: native auto-compaction ownership, provider-overflow fallback,
 * and durable new-vs-legacy session isolation.
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import {
  LOD1_BRICK_RECORD_TYPE as BRICK_RECORD_TYPE,
  TURN_SEGMENT_RECORD_TYPE as SEGMENT_RECORD_TYPE,
  TURN_SUMMARY_RECORD_TYPE as SUMMARY_RECORD_TYPE,
  type CtxlodStateRecord,
  type Lod1BrickRecord,
  type LodArtifactRecord,
  type TurnSegmentRecord,
  type TurnSummaryRecord,
} from '../types.js'
import {
  CTXLOD_HOST_PROTOCOL,
  type ContextLedgerState,
} from './context-ledger.js'

export const STATE_RECORD_TYPE = 'plugin:ctxlod/state' as const
export const ARTIFACT_RECORD_TYPE = 'plugin:ctxlod/artifact' as const
const LOD1_BRICK_RECORD_TYPE = BRICK_RECORD_TYPE
const TURN_SUMMARY_RECORD_TYPE = SUMMARY_RECORD_TYPE
const TURN_SEGMENT_RECORD_TYPE = SEGMENT_RECORD_TYPE
export const RECALL_TOOL_NAME = 'ctx_recall'

export interface GuardLogger {
  warn(message: string): void
  info?(message: string): void
  debug?(message: string): void
}

export type AppendLodRecordType =
  | typeof STATE_RECORD_TYPE
  | typeof ARTIFACT_RECORD_TYPE
  | typeof LOD1_BRICK_RECORD_TYPE
  | typeof TURN_SUMMARY_RECORD_TYPE
  | typeof TURN_SEGMENT_RECORD_TYPE
export type AppendLodRecordData =
  | CtxlodStateRecord
  | LodArtifactRecord
  | Lod1BrickRecord
  | TurnSummaryRecord
  | TurnSegmentRecord
export type AppendRecord = (
  session: Session,
  type: AppendLodRecordType,
  data: AppendLodRecordData,
) => SessionSeq

/** Route to the host's generic append helper, with a direct-append fallback. */
const hostAppendRecord: AppendRecord = (session, type, data) => {
  try {
    switch (type) {
      case ARTIFACT_RECORD_TYPE:
        return appendPluginRecord(session, ARTIFACT_RECORD_TYPE, data as LodArtifactRecord)
      case LOD1_BRICK_RECORD_TYPE:
        return appendPluginRecord(
          session,
          LOD1_BRICK_RECORD_TYPE,
          data as Lod1BrickRecord,
        )
      case TURN_SUMMARY_RECORD_TYPE:
        return appendPluginRecord(
          session,
          TURN_SUMMARY_RECORD_TYPE,
          data as TurnSummaryRecord,
        )
      case STATE_RECORD_TYPE:
        return appendPluginRecord(session, STATE_RECORD_TYPE, data as CtxlodStateRecord)
      case TURN_SEGMENT_RECORD_TYPE:
        return appendPluginRecord(session, TURN_SEGMENT_RECORD_TYPE, data as TurnSegmentRecord)
    }
  } catch (error) {
    // In the running Desktop host the live Session instance can come from a
    // different Session class copy than the one appendPluginRecord's private
    // brand check expects ("Receiver must be an instance of class Session").
    // Fall back to the public append path: a plugin record is an ignorable
    // non-surface event, which DSH accepts through Session.append too.
    if (!isPrivateBrandMismatch(error)) throw error
  }
  return appendDirectRecord(session, type, data)
}

function isPrivateBrandMismatch(error: unknown): boolean {
  return error instanceof Error && /instance of class Session/i.test(error.message)
}

function appendDirectRecord(session: Session, type: AppendLodRecordType, data: AppendLodRecordData): SessionSeq {
  const anySession = session as unknown as Record<string, any>
  // DSH's public Session.append builds the event itself and cannot set the
  // envelope's `ignorable: true`, so a direct public append would make the
  // record look like an unknown *required* event on reload. Use the session's
  // commit primitive, which validates the event's surface metadata (a plain
  // plugin record is a non-surface ignorable event), publishes it to
  // listeners and persists it through SessionData just like append().
  if (typeof anySession.commit === 'function' && typeof anySession.log?.push === 'function') {
    const event = {
      type,
      seq: anySession.log.length,
      time: Date.now(),
      data,
      ignorable: true,
    }
    const entry = typeof anySession.publicationEntry === 'function' ? anySession.publicationEntry() : undefined
    anySession.commit(event, entry)
    return event.seq as SessionSeq
  }
  if (typeof anySession.append === 'function') {
    const appended = anySession.append(type, data)
    return appended.seq as SessionSeq
  }
  throw new Error(`dsh-ctx-lod: session exposes no record commit for ${type}`)
}

export type SessionClassification = 'managed' | 'legacy' | 'unknown'

/** Stable JSON stringification used for config hashing (object key order independent). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const entries = Object.keys(record)
    .filter(key => record[key] !== undefined)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
  return `{${entries.join(',')}}`
}

export function computeConfigHash(config: unknown): string {
  return createHash('sha256').update(canonicalJson(config), 'utf8').digest('hex')
}

export function isValidStateRecord(value: unknown): value is CtxlodStateRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.schemaVersion === 1
    && record.managed === true
    && typeof record.activeConfigHash === 'string'
    && (record.calibrationK === undefined
      || (typeof record.calibrationK === 'number' && Number.isFinite(record.calibrationK) && record.calibrationK > 0))
}

/** Latest persisted stable calibration factor, ignoring older uncalibrated markers. */
export function findCalibrationFactor(events: readonly SessionEvent[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) continue
    const record = pluginRecordOf(event)
    if (record?.type !== STATE_RECORD_TYPE || !isValidStateRecord(record.data)) continue
    if (typeof record.data.calibrationK === 'number') return record.data.calibrationK
  }
  return undefined
}

/** A session has historical dialogue only when it carries actual conversation messages. */
export function hasConversationHistory(events: readonly SessionEvent[]): boolean {
  return events.some(event => event.type === 'user/message' || event.type === 'assistant/message')
}

export function findStateRecord(events: readonly SessionEvent[]): CtxlodStateRecord | undefined {
  // Append-only logs may carry several state markers after config changes.
  // The latest valid record, not the first one, is authoritative.
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) continue
    const record = pluginRecordOf(event)
    if (record?.type === STATE_RECORD_TYPE && isValidStateRecord(record.data)) return record.data
  }
  return undefined
}

/**
 * Append one ctxlod state record through the host's public helper, then read it
 * back and assert the host stamped `ignorable: true`. No app.asar path access.
 */
export async function safeAppendLodRecord(
  session: Session,
  data: CtxlodStateRecord,
  appendRecord?: AppendRecord,
): Promise<number>
export async function safeAppendLodRecord(
  session: Session,
  type: typeof STATE_RECORD_TYPE,
  data: CtxlodStateRecord,
  appendRecord?: AppendRecord,
): Promise<number>
export async function safeAppendLodRecord(
  session: Session,
  type: typeof ARTIFACT_RECORD_TYPE,
  data: LodArtifactRecord,
  appendRecord?: AppendRecord,
): Promise<number>
export async function safeAppendLodRecord(
  session: Session,
  type: typeof LOD1_BRICK_RECORD_TYPE,
  data: Lod1BrickRecord,
  appendRecord?: AppendRecord,
): Promise<number>
export async function safeAppendLodRecord(
  session: Session,
  type: typeof TURN_SUMMARY_RECORD_TYPE,
  data: TurnSummaryRecord,
  appendRecord?: AppendRecord,
): Promise<number>
export async function safeAppendLodRecord(
  session: Session,
  type: typeof TURN_SEGMENT_RECORD_TYPE,
  data: TurnSegmentRecord,
  appendRecord?: AppendRecord,
): Promise<number>
export async function safeAppendLodRecord(
  session: Session,
  typeOrData: AppendLodRecordType | CtxlodStateRecord,
  dataOrAppend?: AppendLodRecordData | AppendRecord,
  maybeAppend?: AppendRecord,
): Promise<number> {
  const explicitType = typeof typeOrData === 'string'
  const type = (explicitType ? typeOrData : STATE_RECORD_TYPE) as AppendLodRecordType
  const data = (explicitType ? dataOrAppend : typeOrData) as AppendLodRecordData
  const appendRecord = (explicitType ? maybeAppend : dataOrAppend) as AppendRecord | undefined
  const append = appendRecord ?? hostAppendRecord
  const seq = append(session, type, data)
  const from = seq as unknown as SessionLogOffset
  const to = (Number(seq) + 1) as unknown as SessionLogOffset
  const stored = (await session.readEvents(from, to))[0]
  const storedType: string | undefined = stored?.type
  if (
    stored === undefined
    || storedType !== type
    || stored.ignorable !== true
    || (pluginRecordOf(stored)?.type !== type
      && !isDirectIgnorableRecord(stored, type))
  ) {
    throw new Error(`dsh-ctx-lod: ${type} record at seq ${String(seq)} is missing ignorable:true or is unreadable`)
  }
  return Number(seq)
}

/** A directly appended event carries the ignorable envelope without a plugin-record brand. */
function isDirectIgnorableRecord(stored: unknown, type: string): boolean {
  const event = stored as { type?: unknown; ignorable?: unknown }
  return event.type === type && event.ignorable === true
}

export class CompactionConflictError extends Error {
  readonly code = 'CTXLOD_NATIVE_AUTO_COMPACTION_CONFLICT'
  constructor(detail: string) {
    super(
      'dsh-ctx-lod requires native automatic compaction to be disabled: '
      + `${detail}. Set '@deepseek-ai/dsh-compaction-basic' config.auto to false (the bundle patch does this by default) `
      + 'and restart/recompose before enabling ctxlod.',
    )
    this.name = 'CompactionConflictError'
  }
}

/**
 * Verify that no BasicCompactionEngine automatic owner is active. Absent service
 * passes; an opaque or auto-enabled engine fails closed.
 */
export function assertCompactionAutoDisabled(compaction: unknown): void {
  if (compaction === undefined || compaction === null) return
  const auto = (compaction as { config?: { auto?: unknown } }).config?.auto
  if (auto === false) return
  if (auto === undefined) {
    throw new CompactionConflictError('the mounted compaction service does not expose config.auto === false')
  }
  throw new CompactionConflictError(`compaction service has config.auto=${String(auto)}`)
}

export interface OverflowCompactor {
  compactIfNeeded(agent: Agent, trigger: 'context-overflow', signal: AbortSignal): Promise<unknown>
}

type RequestErrorAction = { kind: 'retry' } | undefined
type RequestFinishAction = { kind: 'retry'; beforeResend?: () => Promise<void> | void } | undefined

export type OverflowBridgeListener = (
  payload: { agent: Agent; failure: { code: string }; signal: AbortSignal },
  next: () => Promise<RequestErrorAction>,
) => Promise<RequestErrorAction>

/**
 * DSH 0.3.0-rc.4 replaced `agent/request-error` with the waterfall
 * `agent/request-finish`: the failure now lives in `reason.failure` and only
 * `error`/`aborted` reasons are failures. Adapters that supply `beforeResend`
 * (used by native compaction to commit before the retry) are honored too.
 */
export type OverflowFinishListener = (
  payload: {
    agent: Agent
    reason?: { kind?: string; failure?: { code?: string } }
    failure?: { code?: string }
    signal: AbortSignal
  },
  next: () => Promise<RequestFinishAction>,
) => Promise<RequestFinishAction>

export function createOverflowFinishBridge(
  compaction: OverflowCompactor,
  listener: OverflowBridgeListener,
): OverflowFinishListener {
  return async (payload, next) => {
    const reason = payload.reason
    if (reason !== undefined && reason.kind !== 'error' && reason.kind !== 'aborted') {
      return next()
    }
    const failure = reason?.failure ?? payload.failure
    if (failure?.code === undefined) return next()
    return listener(
      { agent: payload.agent, failure: { code: failure.code }, signal: payload.signal },
      async () => {
        const action = await next()
        if (action === undefined) return undefined
        return { kind: 'retry', ...(action.beforeResend === undefined ? {} : { beforeResend: action.beforeResend }) }
      },
    )
  }
}

/**
 * Single-flight provider-confirmed overflow bridge. It never reacts to normal
 * pressure and never starts a second compaction while one is in flight for the
 * same session. Retry is authorized only after the durable surface replacement
 * generation actually advances.
 */
export function createOverflowBridge(
  compaction: OverflowCompactor,
  logger: GuardLogger = console,
): OverflowBridgeListener {
  const inFlight = new WeakMap<Session, Promise<boolean>>()
  return async ({ agent, failure, signal }, next) => {
    if (signal.aborted || failure.code !== 'CONTEXT_WINDOW_EXCEEDED') return next()
    const session = agent.session
    if (inFlight.has(session)) return next()
    const before = session.surface.replaceGeneration
    const task = (async (): Promise<boolean> => {
      try {
        await compaction.compactIfNeeded(agent, 'context-overflow', signal)
        return !signal.aborted && session.surface.replaceGeneration > before
      } catch (error: unknown) {
        logger.warn(`dsh-ctx-lod overflow bridge: compaction failed: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    })()
    inFlight.set(session, task)
    let progressed = false
    try {
      progressed = await task
    } finally {
      if (inFlight.get(session) === task) inFlight.delete(session)
    }
    return progressed ? { kind: 'retry' } : next()
  }
}

export interface SessionGuardOptions {
  configHash: string
  projectionStateOf?: (session: Session) => ContextLedgerState | undefined
  logger?: GuardLogger
  appendRecord?: AppendRecord
  recallToolName?: string
}

/**
 * Classifies sessions conservatively and keeps legacy sessions untouched.
 *
 * New-session proof is: this plugin observed `session/created` while active,
 * AND the log has no `user/message` / `assistant/message`.
 * `session.seq === 0` is deliberately NOT required because hosts may append
 * initialization events before the first user prompt.
 */
export class SessionGuard {
  readonly configHash: string
  private readonly projectionStateOf?: (session: Session) => ContextLedgerState | undefined
  private readonly logger: GuardLogger
  private readonly appendRecord: AppendRecord
  private readonly recallToolName: string
  private readonly createdWhileActive = new Set<string>()
  private readonly classes = new Map<string, SessionClassification>()
  private readonly stateRecords = new Map<string, CtxlodStateRecord>()
  private readonly pending = new Map<string, Promise<SessionClassification>>()
  private readonly restrictions = new WeakMap<Agent, () => void>()
  private readonly restrictionDisposers = new Set<() => void>()
  private readonly disposedSessions = new WeakSet<Session>()
  private readonly listeners: (() => void)[] = []
  private disposed = false

  constructor(options: SessionGuardOptions) {
    this.configHash = options.configHash
    this.projectionStateOf = options.projectionStateOf
    this.logger = options.logger ?? console
    this.appendRecord = options.appendRecord ?? hostAppendRecord
    this.recallToolName = options.recallToolName ?? RECALL_TOOL_NAME
  }

  /** Attach host lifecycle listeners. Agent creation is awaited before first input. */
  attach(ctx: Context): void {
    this.listeners.push(ctx.on('session/created', (session) => {
      if (this.disposed) return
      const id = String(session.id)
      this.createdWhileActive.add(id)
      // The host announces session/created before agent/created, and some launch
      // paths never await an agent/created listener. Adopt fresh sessions here so
      // the durable managed marker is persisted before the first user prompt.
      // Classification remains conservative: seeded or already-conversational
      // sessions are left untouched.
      void this.classify(session, { allowAdoptNew: true }).catch(() => {})
    }))
    this.listeners.push(ctx.on('agent/created', async ({ agent, source }) => {
      if (source === 'resume') this.createdWhileActive.delete(String(agent.session.id))
      // A fresh agent must be able to adopt even if an earlier session/created
      // classification raced ahead of initialization and cached legacy.
      const id = String(agent.session.id)
      if (source !== 'resume') {
        this.classes.delete(id)
        this.pending.delete(id)
        this.createdWhileActive.add(id)
      }
      await this.registerAgent(agent, { allowAdoptNew: source !== 'resume' })
      return undefined
    }))
    this.listeners.push(ctx.on('agent/disposed', ({ agent }) => {
      const dispose = this.restrictions.get(agent)
      if (dispose === undefined) return
      this.restrictionDisposers.delete(dispose)
      this.restrictions.delete(agent)
      try { dispose() } catch { /* agent scope already unwound */ }
    }))
    this.listeners.push(ctx.on('session/disposed', (session) => {
      this.disposedSessions.add(session)
      const id = String(session.id)
      this.createdWhileActive.delete(id)
      this.classes.delete(id)
      this.stateRecords.delete(id)
      this.pending.delete(id)
    }))
  }

  /** Record a session as observed newly created (also useful for host adapters/tests). */
  noteSessionCreated(session: Pick<Session, 'id'>): void {
    if (!this.disposed) this.createdWhileActive.add(String(session.id))
  }

  /**
   * Called from agent/pre-step for an unclassified session. A session that was
   * seen being created while this plugin is active but was initially judged
   * legacy (for example because classification raced before the first
   * non-conversation initialization events) must be re-evaluated before the
   * first model step instead of staying stuck without its durable marker.
   */
  async adoptBeforeStep(
    session: Session,
    options: { allowAdoptNew?: boolean } = {},
  ): Promise<SessionClassification> {
    if (this.disposed) return 'unknown'
    const id = String(session.id)
    const cached = this.classes.get(id)
    if (cached === 'managed') return 'managed'
    if (cached === 'legacy' && !this.createdWhileActive.has(id)) return 'legacy'
    if (cached === 'legacy') {
      this.classes.delete(id)
      this.pending.delete(id)
    }
    return this.classify(session, { allowAdoptNew: options.allowAdoptNew ?? true })
  }

  isManaged(session: Pick<Session, 'id'> | undefined): boolean {
    return session !== undefined && this.classes.get(String(session.id)) === 'managed'
  }

  classificationOf(session: Pick<Session, 'id'>): SessionClassification {
    return this.classes.get(String(session.id)) ?? 'unknown'
  }

  /** Last state marker read or written by this guard for a managed session. */
  stateRecordOf(session: Pick<Session, 'id'>): CtxlodStateRecord | undefined {
    return this.stateRecords.get(String(session.id))
  }

  async classify(
    session: Session,
    options: { allowAdoptNew?: boolean } = {},
  ): Promise<SessionClassification> {
    const id = String(session.id)
    const cached = this.classes.get(id)
    if (cached === 'managed' || cached === 'legacy') return cached
    const active = this.pending.get(id)
    if (active !== undefined) return active
    const task = this.classifyInternal(session, options.allowAdoptNew ?? true).finally(() => {
      if (this.pending.get(id) === task) this.pending.delete(id)
    })
    this.pending.set(id, task)
    return task
  }

  private async classifyInternal(session: Session, allowAdoptNew: boolean): Promise<SessionClassification> {
    const id = String(session.id)
    const inactive = (): boolean => this.disposed || this.disposedSessions.has(session)
    if (inactive()) return 'unknown'
    let events: readonly SessionEvent[]
    try {
      events = await session.readEvents()
    } catch (error: unknown) {
      if (inactive()) return 'unknown'
      this.logger.warn(`dsh-ctx-lod: cannot read session ${id} for classification: ${error instanceof Error ? error.message : String(error)}`)
      this.classes.set(id, 'legacy')
      return 'legacy'
    }
    if (inactive()) return 'unknown'

    const stateRecord = findStateRecord(events)
    if (stateRecord !== undefined) {
      this.stateRecords.set(id, stateRecord)
      this.classes.set(id, 'managed')
      return 'managed'
    }

    const conversational = hasConversationHistory(events)
    const seeded = session.header?.isSeeded === true
    const looksNew = allowAdoptNew && !conversational && !seeded && this.createdWhileActive.has(id)
    if (!looksNew) {
      this.classes.set(id, 'legacy')
      return 'legacy'
    }

    // A new session gets its durable marker before any later restart can see it
    // as an unmarked old session. If the marker cannot be persisted, fail closed:
    // folding now would create hidden cards that a restart treats as legacy.
    // The host may still be inside session/created publication when this runs,
    // so retry briefly while that announcement settles.
    const publishingNotReady = (error: unknown): boolean =>
      error instanceof Error && /cannot append before session\/created completes/.test(error.message)
    try {
      const record: CtxlodStateRecord = {
        schemaVersion: 1,
        managed: true,
        activeConfigHash: this.configHash,
        hostProtocol: CTXLOD_HOST_PROTOCOL,
      }
      let lastError: unknown
      for (let attempt = 0; attempt < 8; attempt++) {
        if (inactive()) return 'unknown'
        try {
          await safeAppendLodRecord(session, record, this.appendRecord)
          lastError = undefined
          break
        } catch (error: unknown) {
          lastError = error
          if (!publishingNotReady(error)) break
          await new Promise<void>(resolve => {
            setTimeout(resolve, attempt < 4 ? 5 : 25)
          })
        }
      }
      if (lastError !== undefined) throw lastError
      if (inactive()) return 'unknown'
      this.stateRecords.set(id, record)
    } catch (error: unknown) {
      if (inactive()) return 'unknown'
      this.logger.warn(`dsh-ctx-lod: could not persist state marker for session ${id}: ${error instanceof Error ? error.message : String(error)}`)
      this.classes.set(id, 'legacy')
      return 'legacy'
    }
    if (inactive()) return 'unknown'
    this.classes.set(id, 'managed')
    return 'managed'
  }

  /** Classify an agent's session and hide the recall tool from legacy agents. */
  async registerAgent(
    agent: Agent,
    options: { allowAdoptNew?: boolean } = {},
  ): Promise<SessionClassification> {
    const classification = await this.classify(agent.session, { allowAdoptNew: options.allowAdoptNew === true })
    if (this.disposed) return classification
    if (classification === 'legacy') this.applyLegacyRestriction(agent)
    return classification
  }

  private applyLegacyRestriction(agent: Agent): void {
    if (this.restrictions.has(agent)) return
    try {
      const dispose = agent.ctx.effect(
        () => agent.ctx.tools.restrict({ deny: [this.recallToolName] }),
        'ctxlod.legacy-recall-isolation',
      )
      this.restrictions.set(agent, dispose)
      this.restrictionDisposers.add(dispose)
    } catch (error: unknown) {
      this.logger.warn(`dsh-ctx-lod: could not hide ${this.recallToolName} from legacy session ${String(agent.session.id)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Remove listeners and lift per-agent restrictions when the plugin unloads. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const off of this.listeners.splice(0)) off()
    for (const dispose of this.restrictionDisposers) {
      try { dispose() } catch { /* agent scope may already be disposed */ }
    }
    this.restrictionDisposers.clear()
    this.createdWhileActive.clear()
    this.classes.clear()
    this.stateRecords.clear()
  }
}
