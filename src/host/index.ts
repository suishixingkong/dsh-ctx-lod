/** Cordis host entry for dsh-ctx-lod (Phase 1). */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import {
  SessionGuard,
  assertCompactionAutoDisabled,
  computeConfigHash,
  createOverflowBridge,
  createOverflowFinishBridge,
} from './guard.js'
import { createRecallTool } from './recall.js'
import { Orchestrator } from './orchestrator.js'
import { Lod2Baker } from './baker.js'
import { createExpTurnSummaryTool } from './exp-turn-summary.js'
import { DEFAULT_SOLVER_RULES, SOLVER_RATIO_RULE_PAIRS, type SolverRules } from '../core/solver.js'
import { TurnSummarizer } from './turn-summarizer.js'
import type { ForkLookup, ForkPersistenceLike } from './fork-inheritance.js'
import { Config as ConfigSchema, DEFAULT_WINDOW_RATIOS, liveConfig } from '../config.js'
import { mergeRecallUsageLedgers } from './usage-ledger.js'
import {
  CTXLOD_HOST_PROTOCOL,
  contextLedgerProjectionDefinition,
  CONTEXT_LEDGER_PROJECTION_KEY,
} from './context-ledger.js'

export const name = 'ctxlod'
export const inject = ['tools', 'sessions', 'agents', 'llm'] as const
/** Native Schemastery config schema surfaced by DSH settings and plugin pages. */
export const Config = ConfigSchema

/** Phase 3B keeps the single default recursive mode and adds an optional paired summary route. */
export interface Config {
  readonly mode?: 'default'
  /** Optional explicit summary provider; must be paired with summaryModel. */
  readonly summaryProvider?: string
  /** Optional explicit summary model; must be paired with summaryProvider. */
  readonly summaryModel?: string
  /** Opt-in read-only experiment tool. Off by default; never changes fold policy. */
  readonly enableExpTools?: boolean
  /** LOD0 original-text background pre-bake line (default 150_000). */
  readonly lod0PrebakeTokens?: number
  /** Optional contextWindow fraction overriding lod0PrebakeTokens when set. */
  readonly lod0PrebakeRatio?: number
  /** LOD0 original-text front replacement line (default 200_000). */
  readonly lod0ReplaceTokens?: number
  /** Optional contextWindow fraction overriding lod0ReplaceTokens when set. */
  readonly lod0ReplaceRatio?: number
  /** LOD1 background pre-bake line (default 75_000). */
  readonly lod1PrebakeTokens?: number
  /** Optional contextWindow fraction overriding lod1PrebakeTokens when set. */
  readonly lod1PrebakeRatio?: number
  /** LOD1 front replacement line (default 100_000). */
  readonly lod1ReplaceTokens?: number
  /** Optional contextWindow fraction overriding lod1ReplaceTokens when set. */
  readonly lod1ReplaceRatio?: number
  /** Per-layer pre-bake line for LOD2 and above (default 35_000). */
  readonly lod2PlusPrebakeTokens?: number
  /** Optional contextWindow fraction overriding lod2PlusPrebakeTokens when set. */
  readonly lod2PlusPrebakeRatio?: number
  /** Per-layer replacement line for LOD2 and above (default 50_000). */
  readonly lod2PlusReplaceTokens?: number
  /** Optional contextWindow fraction overriding lod2PlusReplaceTokens when set. */
  readonly lod2PlusReplaceRatio?: number
  /** nonBodyTokens threshold for hot-prefix per-turn self-summary (default 80_000). */
  readonly turnSummaryThresholdTokens?: number
  /** Optional contextWindow fraction overriding turnSummaryThresholdTokens when set. */
  readonly turnSummaryThresholdRatio?: number
  /** Window fraction accepted as the physical emergency ceiling (default 0.85). */
  readonly emergencyCeilingRatio?: number
  /** Right-hand LOD meter track height in pixels (integer 8-48, default 16). */
  readonly lodMeterHeightPx?: number
}

interface NormalizedConfig {
  readonly mode: 'default'
  readonly summaryProvider?: string
  readonly summaryModel?: string
  readonly enableExpTools?: true
  readonly rules: SolverRules
  /** Canonical policy input for config hashing; overridden token fields are omitted. */
  readonly hashRules: Readonly<Record<string, number>>
  readonly lodMeterHeightPx: number
}

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'mode', 'summaryProvider', 'summaryModel', 'enableExpTools',
  ...SOLVER_RATIO_RULE_PAIRS.flatMap(([tokenKey, ratioKey]) => [tokenKey, ratioKey]),
  'emergencyCeilingRatio', 'lodMeterHeightPx',
])

const LAYER_RULE_KEYS = [
  {
    prebakeToken: 'lod0PrebakeTokens', replaceToken: 'lod0ReplaceTokens',
    prebakeRatio: 'lod0PrebakeRatio', replaceRatio: 'lod0ReplaceRatio',
  },
  {
    prebakeToken: 'lod1PrebakeTokens', replaceToken: 'lod1ReplaceTokens',
    prebakeRatio: 'lod1PrebakeRatio', replaceRatio: 'lod1ReplaceRatio',
  },
  {
    prebakeToken: 'lod2PlusPrebakeTokens', replaceToken: 'lod2PlusReplaceTokens',
    prebakeRatio: 'lod2PlusPrebakeRatio', replaceRatio: 'lod2PlusReplaceRatio',
  },
] as const

function normalizedConfig(config: Config): NormalizedConfig {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new RangeError('dsh-ctx-lod: config must be an object')
  }
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new RangeError('dsh-ctx-lod: unsupported config key "' + key + '"')
    }
  }
  const mode = config.mode ?? 'default'
  if (mode !== 'default') throw new RangeError('dsh-ctx-lod: supports only mode "default"')
  const hasProvider = config.summaryProvider !== undefined
  const hasModel = config.summaryModel !== undefined
  if (hasProvider !== hasModel) {
    throw new RangeError('dsh-ctx-lod: summaryProvider and summaryModel must be configured together')
  }
  if (hasProvider && (typeof config.summaryProvider !== 'string' || config.summaryProvider.trim().length === 0
    || typeof config.summaryModel !== 'string' || config.summaryModel.trim().length === 0)) {
    throw new RangeError('dsh-ctx-lod: summaryProvider and summaryModel must be non-empty strings')
  }
  if (config.enableExpTools !== undefined && typeof config.enableExpTools !== 'boolean') {
    throw new RangeError('dsh-ctx-lod: enableExpTools must be a boolean')
  }
  const boundedRatio = (name: string, value: unknown): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
      throw new RangeError('dsh-ctx-lod: ' + name + ' must be a finite number in (0, 1]')
    }
    return value
  }
  const ratio = (name: string, value: unknown, fallback: number): number =>
    value === undefined ? fallback : boundedRatio(name, value)
  /**
   * Resolve one window-ratio policy field. An omitted field takes the shipped
   * positive default; an explicit 0 disables ratio mode for this threshold and
   * lets its absolute token counterpart take over.
   */
  const windowRatio = (name: string, value: unknown, fallback: number): number | undefined => {
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError('dsh-ctx-lod: ' + name + ' must be a finite number in [0, 1]')
    }
    return value === 0 ? undefined : value
  }
  const positive = (name: string, value: unknown, fallback: number): number => {
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new RangeError('dsh-ctx-lod: ' + name + ' must be a positive finite number')
    }
    return value
  }
  const token = (name: string, value: unknown, fallback: number, overridden: boolean): number =>
    overridden ? fallback : positive(name, value, fallback)
  const meterHeight = (value: unknown): number => {
    if (value === undefined) return 16
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 8 || value > 48) {
      throw new RangeError('dsh-ctx-lod: lodMeterHeightPx must be an integer in [8, 48]')
    }
    return value
  }
  const ratios = {
    lod0PrebakeRatio: windowRatio('lod0PrebakeRatio', config.lod0PrebakeRatio, DEFAULT_WINDOW_RATIOS.lod0PrebakeRatio),
    lod0ReplaceRatio: windowRatio('lod0ReplaceRatio', config.lod0ReplaceRatio, DEFAULT_WINDOW_RATIOS.lod0ReplaceRatio),
    lod1PrebakeRatio: windowRatio('lod1PrebakeRatio', config.lod1PrebakeRatio, DEFAULT_WINDOW_RATIOS.lod1PrebakeRatio),
    lod1ReplaceRatio: windowRatio('lod1ReplaceRatio', config.lod1ReplaceRatio, DEFAULT_WINDOW_RATIOS.lod1ReplaceRatio),
    lod2PlusPrebakeRatio: windowRatio(
      'lod2PlusPrebakeRatio', config.lod2PlusPrebakeRatio, DEFAULT_WINDOW_RATIOS.lod2PlusPrebakeRatio,
    ),
    lod2PlusReplaceRatio: windowRatio(
      'lod2PlusReplaceRatio', config.lod2PlusReplaceRatio, DEFAULT_WINDOW_RATIOS.lod2PlusReplaceRatio,
    ),
    turnSummaryThresholdRatio: windowRatio(
      'turnSummaryThresholdRatio', config.turnSummaryThresholdRatio, DEFAULT_WINDOW_RATIOS.turnSummaryThresholdRatio,
    ),
  } as const
  if (ratios.turnSummaryThresholdRatio === undefined
    && config.turnSummaryThresholdTokens !== undefined
    && (typeof config.turnSummaryThresholdTokens !== 'number' || !Number.isFinite(config.turnSummaryThresholdTokens)
      || config.turnSummaryThresholdTokens < 0)) {
    throw new RangeError('dsh-ctx-lod: turnSummaryThresholdTokens must be a finite non-negative number')
  }
  const rules: SolverRules = {
    ...DEFAULT_SOLVER_RULES,
    lod0PrebakeTokens: token(
      'lod0PrebakeTokens', config.lod0PrebakeTokens, DEFAULT_SOLVER_RULES.lod0PrebakeTokens,
      ratios.lod0PrebakeRatio !== undefined,
    ),
    lod0ReplaceTokens: token(
      'lod0ReplaceTokens', config.lod0ReplaceTokens, DEFAULT_SOLVER_RULES.lod0ReplaceTokens,
      ratios.lod0ReplaceRatio !== undefined,
    ),
    lod1PrebakeTokens: token(
      'lod1PrebakeTokens', config.lod1PrebakeTokens, DEFAULT_SOLVER_RULES.lod1PrebakeTokens,
      ratios.lod1PrebakeRatio !== undefined,
    ),
    lod1ReplaceTokens: token(
      'lod1ReplaceTokens', config.lod1ReplaceTokens, DEFAULT_SOLVER_RULES.lod1ReplaceTokens,
      ratios.lod1ReplaceRatio !== undefined,
    ),
    lod2PlusPrebakeTokens: token(
      'lod2PlusPrebakeTokens', config.lod2PlusPrebakeTokens, DEFAULT_SOLVER_RULES.lod2PlusPrebakeTokens,
      ratios.lod2PlusPrebakeRatio !== undefined,
    ),
    lod2PlusReplaceTokens: token(
      'lod2PlusReplaceTokens', config.lod2PlusReplaceTokens, DEFAULT_SOLVER_RULES.lod2PlusReplaceTokens,
      ratios.lod2PlusReplaceRatio !== undefined,
    ),
    turnSummaryThresholdTokens: ratios.turnSummaryThresholdRatio === undefined
      ? config.turnSummaryThresholdTokens ?? DEFAULT_SOLVER_RULES.turnSummaryThresholdTokens
      : DEFAULT_SOLVER_RULES.turnSummaryThresholdTokens,
    ...(ratios.lod0PrebakeRatio === undefined ? {} : { lod0PrebakeRatio: ratios.lod0PrebakeRatio }),
    ...(ratios.lod0ReplaceRatio === undefined ? {} : { lod0ReplaceRatio: ratios.lod0ReplaceRatio }),
    ...(ratios.lod1PrebakeRatio === undefined ? {} : { lod1PrebakeRatio: ratios.lod1PrebakeRatio }),
    ...(ratios.lod1ReplaceRatio === undefined ? {} : { lod1ReplaceRatio: ratios.lod1ReplaceRatio }),
    ...(ratios.lod2PlusPrebakeRatio === undefined ? {} : { lod2PlusPrebakeRatio: ratios.lod2PlusPrebakeRatio }),
    ...(ratios.lod2PlusReplaceRatio === undefined ? {} : { lod2PlusReplaceRatio: ratios.lod2PlusReplaceRatio }),
    ...(ratios.turnSummaryThresholdRatio === undefined
      ? {}
      : { turnSummaryThresholdRatio: ratios.turnSummaryThresholdRatio }),
    emergencyCeilingRatio: ratio(
      'emergencyCeilingRatio', config.emergencyCeilingRatio, DEFAULT_SOLVER_RULES.emergencyCeilingRatio,
    ),
  }
  for (const pair of LAYER_RULE_KEYS) {
    const prebakeRatio = ratios[pair.prebakeRatio]
    const replaceRatio = ratios[pair.replaceRatio]
    if (prebakeRatio !== undefined && replaceRatio !== undefined) {
      if (prebakeRatio >= replaceRatio) {
        throw new RangeError(
          'dsh-ctx-lod: ' + pair.prebakeRatio + ' must be strictly less than ' + pair.replaceRatio,
        )
      }
    } else if (prebakeRatio === undefined && replaceRatio === undefined) {
      if (rules[pair.prebakeToken] >= rules[pair.replaceToken]) {
        throw new RangeError(
          'dsh-ctx-lod: ' + pair.prebakeToken + ' must be strictly less than ' + pair.replaceToken,
        )
      }
    }
    // Mixed ratio/token thresholds depend on the routed model's contextWindow;
    // resolveSolverRules validates their effective ordering at runtime.
  }
  const hashRules: Record<string, number> = {}
  for (const [tokenKey, ratioKey] of SOLVER_RATIO_RULE_PAIRS) {
    const value = ratios[ratioKey]
    if (value === undefined) hashRules[tokenKey] = rules[tokenKey]
    else hashRules[ratioKey] = value
  }
  hashRules.emergencyCeilingRatio = rules.emergencyCeilingRatio
  return {
    mode,
    ...(hasProvider
      ? {
          summaryProvider: (config.summaryProvider as string).trim(),
          summaryModel: (config.summaryModel as string).trim(),
        }
      : {}),
    ...(config.enableExpTools === true ? { enableExpTools: true as const } : {}),
    rules,
    hashRules,
    // Display-only: deliberately excluded from computeConfigHash so tuning the
    // user meter height never invalidates an already managed session.
    lodMeterHeightPx: meterHeight(config.lodMeterHeightPx),
  }
}

export function apply(ctx: Context, rawConfig: Config = {}): void {
  // Fail closed before exposing any capability if an auto-enabled compactor is
  // already mounted. The bundle patch configures basic compaction with auto:false.
  assertCompactionAutoDisabled(ctx.get('compaction'))

  const resolvedConfig = normalizedConfig(liveConfig(rawConfig))
  // Experimental tool visibility is not a folding policy. Keeping it out of the
  // config hash avoids changing managed-session markers merely by switching it on.
  const configHash = computeConfigHash({
    mode: resolvedConfig.mode,
    rules: resolvedConfig.hashRules,
    hostProtocol: CTXLOD_HOST_PROTOCOL,
    ...(resolvedConfig.summaryProvider === undefined || resolvedConfig.summaryModel === undefined
      ? {}
      : {
          summaryProvider: resolvedConfig.summaryProvider,
          summaryModel: resolvedConfig.summaryModel,
        }),
  })
  let projectionHandle: { stateOf?(session: any): any; dispose?: () => Promise<void> } | undefined
  const guard = new SessionGuard({
    configHash,
    projectionStateOf: session => projectionHandle?.stateOf?.(session),
    logger: ctx.logger,
    appendRecord: undefined,
  })
  const forkLookup: ForkLookup = {
    resolveSession: sessionId => ctx.sessions.get(sessionId as Parameters<typeof ctx.sessions.get>[0]),
    listSessions: () => ctx.sessions.list(),
    getPersistence: () => {
      try {
        const getter = (ctx as unknown as { get?: (name: string) => unknown }).get
        const service = typeof getter === 'function'
          ? getter.call(ctx, 'sessionPersistence')
          : (ctx as unknown as { sessionPersistence?: unknown }).sessionPersistence
        return service as ForkPersistenceLike | undefined
      } catch {
        return undefined
      }
    },
  }
  const baker = new Lod2Baker(ctx, {
    guard,
    logger: ctx.logger,
    getProjections: () => ctx.sessions.messageProjections,
    resolveSession: sessionId => ctx.sessions.get(sessionId as Parameters<typeof ctx.sessions.get>[0]),
    forkLookup,
    ...(resolvedConfig.summaryProvider !== undefined && resolvedConfig.summaryModel !== undefined
      ? { route: { provider: resolvedConfig.summaryProvider, model: resolvedConfig.summaryModel } }
      : {}),
  })
  let orchestrator: Orchestrator | undefined
  const turnSummarizer = new TurnSummarizer(ctx, {
    guard,
    configHash,
    logger: ctx.logger,
    getProjections: () => ctx.sessions.messageProjections,
    thresholdTokens: resolvedConfig.rules.turnSummaryThresholdTokens,
    lod0PrebakeTokens: resolvedConfig.rules.lod0PrebakeTokens,
    getRules: session => orchestrator?.effectiveRulesFor(session),
    forkLookup,
  })
  orchestrator = new Orchestrator(ctx, {
    configHash,
    guard,
    logger: ctx.logger,
    artifactSource: baker,
    brickSource: turnSummarizer,
    solverRules: resolvedConfig.rules,
    onPrebakeRequest: (request, trigger) => {
      return baker.submit(request, trigger).admission
    },
  })
  let tornDown = false
  const disposers: (() => void)[] = []

  disposers.push(ctx.effect(() => ctx.tools.register(createRecallTool({
    onRecalled: ({ session, returnedSeqs, result }) => {
      const cardSpans = result.events.flatMap(event =>
        event.card === undefined ? [] : [event.card.sourceSpans])
      orchestrator.recordRecall(session, returnedSeqs, cardSpans)
    },
    backgroundTasks: session => [
      ...baker.listTasks(String(session.id)),
      ...turnSummarizer.listTasks(String(session.id)),
    ],
    diagnostics: session => orchestrator.diagnostics(String(session.id)),
    usageLedger: session => mergeRecallUsageLedgers(
      turnSummarizer.usageLedgerSnapshot(String(session.id)),
      baker.usageLedgerSnapshot(String(session.id)),
    ),
  })), 'ctxlod.ctx_recall'))
  if (resolvedConfig.enableExpTools === true) {
    disposers.push(ctx.effect(() => ctx.tools.register(createExpTurnSummaryTool({
      llm: ctx.llm,
      getMessageProjections: () => ctx.sessions.messageProjections,
    })), 'ctxlod.ctx_exp_turn_summary'))
  }
  guard.attach(ctx)
  orchestrator.attach(ctx)
  turnSummarizer.attach(ctx)
  baker.attach(ctx)
  disposers.push(() => baker.dispose())
  disposers.push(() => orchestrator.dispose())
  disposers.push(() => turnSummarizer.dispose())
  disposers.push(() => guard.dispose())

  ctx.effect(() => () => {
    tornDown = true
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* teardown is best-effort */ }
    }
  }, 'ctxlod.lifecycle')

  // Existing live agents predate agent/created for this plugin; classify them now.
  for (const agent of ctx.agents.list()) void guard.registerAgent(agent)

  // Optional service: profiles without a compaction backend still run ctx_recall.
  // If basic compaction appears later, enforce auto:false again and install the
  // single provider-confirmed overflow bridge only when auto is truly disabled.
  ctx.inject(['compaction'], (compactionCtx) => {
    if (tornDown) return
    const compaction = compactionCtx.compaction
    try {
      assertCompactionAutoDisabled(compaction)
    } catch (error: unknown) {
      tornDown = true
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* rollback is best-effort */ }
      }
      throw error
    }
    const bridge = createOverflowBridge(compaction, ctx.logger)
    // 0.3.0-rc.2..rc.3 emit agent/request-error; 0.3.0-rc.4+ emit
    // agent/request-finish with reason.failure. Listen to both so one runtime
    // bridge covers old and new harness versions without double compaction.
    compactionCtx.on('agent/request-error', bridge)
    compactionCtx.on(
      'agent/request-finish' as Parameters<typeof compactionCtx.on>[0],
      createOverflowFinishBridge(compaction, bridge) as never,
    )
  })

  // Optional rc4 Host integration: publish a read-only view of the current
  // surface by ctxlod level. Older profiles without sessionProjections keep
  // all existing behavior and the Client panels simply render nothing.
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    if (tornDown) return
    const registrar = (projectionCtx as unknown as {
      sessionProjections?: {
        register(definition: typeof contextLedgerProjectionDefinition): Promise<unknown>
      }
    }).sessionProjections
    if (registrar === undefined || typeof registrar.register !== 'function') return
    let active = true
    let disposeHandle: (() => void) | undefined
    const release = (): void => {
      active = false
      projectionHandle = undefined
      disposeHandle?.()
      disposeHandle = undefined
    }
    // The service can be reloaded independently of this plugin. Bind the
    // handle to the injected child scope rather than the plugin-wide
    // disposer list so that a projection is never left registered with an
    // already-disposed service context.
    if (typeof projectionCtx.effect === 'function') {
      projectionCtx.effect(() => release, 'ctxlod: ctxlodLayers')
    } else {
      disposers.push(release)
    }
    void (async () => {
      try {
        const registered = await registrar.register(contextLedgerProjectionDefinition) as {
          stateOf?(session: any): any
          dispose?: () => Promise<void>
        }
        if (!active || tornDown) {
          void registered?.dispose?.()
          return
        }
        projectionHandle = registered
        const dispose = typeof registered?.dispose === 'function'
          ? () => { void Promise.resolve(registered.dispose!()).catch(() => {}) }
          : undefined
        if (dispose === undefined) return
        if (!active || tornDown) {
          dispose()
          return
        }
        disposeHandle = dispose
      } catch (error: unknown) {
        ctx.logger.warn(
          'dsh-ctx-lod: could not register ' + CONTEXT_LEDGER_PROJECTION_KEY
          + ': ' + (error instanceof Error ? error.message : String(error)),
        )
      }
    })()
  })
}

export * from './guard.js'
export * from './recall.js'
export * from './commit.js'
export * from './orchestrator.js'
export * from './baker.js'
export * from './exp-turn-summary.js'
export * from './hot-prefix.js'
export * from './turn-summarizer.js'
export * from './task-registry.js'
export * from './context-ledger.js'
export * from '../core/solver.js'
export * from '../core/token-calibrator.js'
export * from '../core/lod1.js'
export * from '../core/lod2.js'
export * from '../core/spans.js'
export * from '../core/tokens.js'
export * from '../core/tools-anchor.js'
export * from '../core/transcript.js'
export * from '../core/turn-summary.js'
export * from '../types.js'
export { liveConfig } from '../config.js'
