import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  CONTEXT_LEDGER_PROJECTION_KEY,
  CONTEXT_LEDGER_STATE_VERSION,
  CONTEXT_LEDGER_VIEW_VERSION,
  applyContextLedgerEvent,
  contextLedgerNodeOf,
  contextLedgerProjectionDefinition,
  contextLedgerView,
  CTXLOD_HOST_PROTOCOL,
  parseContextLedgerView,
  type ContextLedgerState,
} from '../src/host/context-ledger.js'

const NO_SURFACE = Symbol('no-surface')
const APPEND_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

function event(
  seq: number,
  type: string,
  data: unknown = {},
  surfaceOp: unknown = NO_SURFACE,
): SessionEvent {
  const value: Record<string, unknown> = { seq, time: 1_700_000_000_000 + seq, type, data }
  if (surfaceOp !== NO_SURFACE) value.surfaceOp = surfaceOp
  else if (APPEND_TYPES.has(type)) value.surfaceOp = 'append'
  return value as unknown as SessionEvent
}

/** dsh-context display estimator: one text block plus its message envelope. */
function messageTokens(text: string): number {
  return Math.ceil(text.length / 4) + 4 + 4
}

/** Shared rawEventText character-class meter (the archive trigger pricing). */
function surfaceTokens(text: string): number {
  let weighted = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if ((cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0x20000 && cp <= 0x2fa1f) || (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7af)) weighted += 0.65
    else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) weighted += 0.28
    else weighted += 0.45
  }
  return Math.ceil(weighted)
}

/** dsh-context display estimator: one system text block plus envelope. */
function systemTokens(text: string): number {
  return Math.ceil(text.trim().length / 4) + 4
}

function toolsTokens(tools: unknown): number {
  return Math.ceil(JSON.stringify(tools).length / 4) + 4
}

function textMessage(text: string): unknown {
  return { message: { role: 'user', content: [{ type: 'text', text }] }, content: [{ type: 'text', text }] }
}

function cardSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'ctxlod-lod1',
    form: 'notice',
    summary: 'L1-1 · 覆盖 seq 0-2 · 原始 → 卡片',
    schemaVersion: 1,
    configHash: 'test',
    coveredMinSeq: 0,
    coveredMaxSeq: 2,
    sourceSpans: [[0, 2]],
    rawTokens: 1000,
    cardTokens: 100,
    nodeCount: 3,
    level: 1,
    cardId: 'L1-1',
    ...overrides,
  }
}

function card(
  seq: number,
  startSeq: number,
  endSeq: number,
  source: Record<string, unknown>,
  body = 'MODEL-VISIBLE-CARD-BODY',
): SessionEvent {
  const kind = source.kind
  return event(seq, 'user/message', {
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: {
      ...(kind === 'ctxlod-segment' ? { kind } : {}),
      ...source,
    },
  }, { op: 'replace', startSeq, endSeq })
}

function init(): ContextLedgerState {
  return contextLedgerProjectionDefinition.init()
}

function applyAll(events: readonly SessionEvent[], state = init()): ContextLedgerState {
  return events.reduce(applyContextLedgerEvent, state)
}

const CARD_BODY_TOKENS = surfaceTokens('MODEL-VISIBLE-CARD-BODY')

describe('ctxlod context ledger projection', () => {
  it('prices raw nodes with the shared surface meter and keeps system/tools/developer ahead of raw messages', () => {
    const tools = [{ name: 'read_file', description: 'Read one file', inputSchema: { type: 'object' } }, { name: 'bash' }]
    const system = 'SYSTEM PROMPT 系统提示'
    const developer = 'developer instructions'
    const user = '你好，检查当前上下文的分层占用'
    const assistant = '我会读取项目配置并检查测试。'
    const state = applyAll([
      event(0, 'system/message', { message: { content: [{ type: 'text', text: system }] } }),
      event(1, 'developer/message', { message: { content: [{ type: 'text', text: developer }] } }),
      event(2, 'user/message', { content: [{ type: 'text', text: user }] }),
      event(3, 'assistant/message', textMessage(assistant)),
      event(4, 'request/header', { header: { tools } }),
      event(5, 'request/context', { contextWindow: 1_000_000 }),
      // The calibrator never touches this read-only UI projection: raw and
      // card nodes now share the archive-trigger surface meter (no k).
      event(6, 'plugin:ctxlod/state', { schemaVersion: 1, managed: true, activeConfigHash: 'h', hostProtocol: CTXLOD_HOST_PROTOCOL, calibrationK: 1.5 }),
    ])
    const view = contextLedgerView(state)
    const expectedSystem = systemTokens(system)
    const expectedDeveloper = surfaceTokens(developer)
    const expectedUser = surfaceTokens(user)
    const expectedAssistant = surfaceTokens(assistant)
    const expectedTools = toolsTokens(tools)
    expect(view.version).toBe(CONTEXT_LEDGER_VIEW_VERSION)
    expect(view.version).toBe(3)
    expect(view.estimated).toBe(true)
    expect(view.managed).toBe(true)
    expect(view.contextWindow).toBe(1_000_000)
    expect(view.systemTokens).toBe(expectedSystem)
    expect(view.developerTokens).toBe(expectedDeveloper)
    expect(view.toolsTokens).toBe(expectedTools)
    expect(view.messageTokens).toBe(expectedDeveloper + expectedUser + expectedAssistant)
    expect(view.totalTokens).toBe(
      expectedSystem + expectedDeveloper + expectedTools + expectedUser + expectedAssistant,
    )
    expect(view.layers).toEqual([{
      level: 0,
      tokens: expectedUser + expectedAssistant,
      count: 2,
      interimCount: 0,
      rawTokens: 0,
      cards: [],
    }])
    expect(view.meterSegments).toEqual([
      {
        key: 'node:0',
        meter: 'system',
        layer: 0,
        tokens: expectedSystem,
        count: 1,
        interimCount: 0,
      },
      {
        key: 'tools',
        meter: 'tools',
        layer: 0,
        tokens: expectedTools,
        count: 1,
        interimCount: 0,
      },
      {
        key: 'node:1',
        meter: 'developer',
        layer: 0,
        tokens: expectedDeveloper,
        count: 1,
        interimCount: 0,
      },
      {
        key: 'node:2',
        meter: 'raw',
        layer: 0,
        tokens: expectedUser + expectedAssistant,
        count: 2,
        interimCount: 0,
      },
    ])
    expect(view.meterSegments.reduce((sum, segment) => sum + segment.tokens, 0)).toBe(view.totalTokens)
    expect(parseContextLedgerView(JSON.parse(JSON.stringify(view)))).toEqual(view)
    expect(contextLedgerProjectionDefinition.wire.viewSchema.parse(view)).toEqual(view)
    expect(contextLedgerProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state)
  })

  it('replaces the old surface contribution exactly and never double-counts an L2 summary', () => {
    const raw = [
      event(0, 'user/message', { content: [{ type: 'text', text: '原始用户输入'.repeat(20) }] }),
      event(1, 'assistant/message', textMessage('原始助手回答'.repeat(20))),
      event(2, 'tool/result', { message: { content: [{ type: 'text', text: '原始工具输出'.repeat(20) }] } }),
    ]
    const withContext = [
      ...raw,
      event(3, 'request/context', { contextWindow: 10_000 }),
      card(4, 0, 2, cardSource()),
    ]
    const l1 = applyAll(withContext)
    const l1View = contextLedgerView(l1)
    expect(l1.nodes).toHaveLength(1)
    expect(l1.nodes[0]).toMatchObject({
      kind: 'card', layer: 1, seq: 4, id: 'L1-1', tokens: CARD_BODY_TOKENS, rawTokens: 1000,
    })
    const saved = 1000 - CARD_BODY_TOKENS
    expect(l1View.totalTokens).toBe(CARD_BODY_TOKENS)
    expect(l1View.archivedRawTokens).toBe(1000)
    expect(l1View.surfaceCardTokens).toBe(CARD_BODY_TOKENS)
    expect(l1View.savedTokens).toBe(saved)
    expect(l1View.savedPercent).toBe(Math.round(saved / 1000 * 1000) / 10)
    expect(l1View.layers).toEqual([{
      level: 1,
      tokens: CARD_BODY_TOKENS,
      count: 1,
      interimCount: 0,
      rawTokens: 1000,
      cards: [{ id: 'L1-1', seq: 4, tokens: CARD_BODY_TOKENS, rawTokens: 1000 }],
    }])

    const l2Event = card(5, 4, 4, cardSource({
      kind: 'ctxlod-lod2',
      cardId: 'L2-1',
      level: 2,
      cardTokens: 20,
      rawTokens: 1000,
      sourceSpans: [[0, 2]],
      coveredMinSeq: 0,
      coveredMaxSeq: 2,
      childCardIds: ['L1-1'],
    }))
    const l2 = applyContextLedgerEvent(l1, l2Event)
    expect(l1.nodes).toHaveLength(1)
    expect(l2.nodes).toHaveLength(1)
    const l2View = contextLedgerView(l2)
    expect(l2View.totalTokens).toBe(CARD_BODY_TOKENS)
    expect(l2View.archivedRawTokens).toBe(1000)
    expect(l2View.surfaceCardTokens).toBe(CARD_BODY_TOKENS)
    expect(l2View.savedTokens).toBe(saved)
    expect(l2View.savedPercent).toBe(Math.round(saved / 1000 * 1000) / 10)
    expect(l2View.layers.map(layer => layer.level)).toEqual([2])
    expect(l2View.layers[0]!.cards[0]).toMatchObject({
      id: 'L2-1', tokens: CARD_BODY_TOKENS, rawTokens: 1000,
    })
    expect(JSON.stringify(l2View)).not.toContain('MODEL-VISIBLE-CARD-BODY')
    expect(l2View.contextWindow).toBe(10_000)
  })

  it('keeps layer accounting grouped while publishing prompt/raw/LOD runs in model-visible order', () => {
    const system = '系统提示约束'
    const developer = 'developer guidance'
    const rawA = '早期原文'.repeat(40)
    const rawB = '早期回答'.repeat(40)
    const rawC = '仍在原文层的消息'.repeat(20)
    const tools = [{ name: 'read', description: 'read a file' }]
    const state = applyAll([
      event(0, 'system/message', { message: { content: [{ type: 'text', text: system }] } }),
      event(1, 'developer/message', { message: { content: [{ type: 'text', text: developer }] } }),
      event(2, 'request/header', { header: { tools } }),
      event(3, 'request/context', { contextWindow: 1_000_000 }),
      event(4, 'user/message', { content: [{ type: 'text', text: rawA }] }),
      event(5, 'assistant/message', textMessage(rawB)),
      card(6, 4, 5, cardSource({
        kind: 'ctxlod-lod2',
        cardId: 'L2-1',
        level: 2,
        cardTokens: 20,
        rawTokens: 5000,
        sourceSpans: [[4, 5]],
        coveredMinSeq: 4,
        coveredMaxSeq: 5,
      })),
      event(7, 'user/message', { content: [{ type: 'text', text: '新问题原始文本'.repeat(30) }] }),
      card(8, 7, 7, cardSource({
        cardId: 'L1-2',
        cardTokens: 40,
        rawTokens: 1200,
        sourceSpans: [[7, 7]],
        coveredMinSeq: 7,
        coveredMaxSeq: 7,
      })),
      event(9, 'user/message', { content: [{ type: 'text', text: rawC }] }),
      event(10, 'user/message', { content: [{ type: 'text', text: '本轮的临时阶段内容'.repeat(30) }] }),
      card(11, 10, 10, {
        kind: 'ctxlod-segment',
        form: 'notice',
        summary: 'S2-1 · 阶段卡',
        schemaVersion: 1,
        configHash: 'test',
        coveredMinSeq: 10,
        coveredMaxSeq: 10,
        sourceSpans: [[10, 10]],
        rawTokens: 300,
        cardTokens: 30,
        nodeCount: 1,
        stage: 'in-turn-segment',
        segmentId: 'S2-1',
        level: 1,
      }),
    ])
    const view = contextLedgerView(state)
    const raw0Tokens = surfaceTokens(rawC)
    expect(view.layers.map(layer => layer.level)).toEqual([2, 1, 0])
    const l2 = view.layers.find(layer => layer.level === 2)!
    const l1 = view.layers.find(layer => layer.level === 1)!
    const l0 = view.layers.find(layer => layer.level === 0)!
    expect(l2).toMatchObject({
      tokens: CARD_BODY_TOKENS, count: 1, interimCount: 0, rawTokens: 5000,
    })
    expect(l2.cards).toEqual([{
      id: 'L2-1', seq: 6, tokens: CARD_BODY_TOKENS, rawTokens: 5000,
    }])
    expect(l1).toMatchObject({
      tokens: CARD_BODY_TOKENS * 2, count: 2, interimCount: 1, rawTokens: 1500,
    })
    expect(l1.cards).toEqual([
      { id: 'L1-2', seq: 8, tokens: CARD_BODY_TOKENS, rawTokens: 1200 },
      { id: 'S2-1', seq: 11, tokens: CARD_BODY_TOKENS, rawTokens: 300, interim: true },
    ])
    expect(l0).toMatchObject({ tokens: raw0Tokens, count: 1, cards: [] })
    expect(view.systemTokens).toBe(systemTokens(system))
    expect(view.developerTokens).toBe(surfaceTokens(developer))
    expect(view.toolsTokens).toBe(toolsTokens(tools))
    expect(view.messageTokens).toBe(view.developerTokens + l2.tokens + l1.tokens + l0.tokens)
    expect(view.totalTokens).toBe(
      view.systemTokens + view.developerTokens + view.toolsTokens + l2.tokens + l1.tokens + l0.tokens,
    )
    expect(view.archivedRawTokens).toBe(5000 + 1200 + 300)
    expect(view.surfaceCardTokens).toBe(CARD_BODY_TOKENS * 3)
    expect(view.savedTokens).toBe(6500 - CARD_BODY_TOKENS * 3)
    expect(view.savedPercent).toBe(Math.round(view.savedTokens / 6500 * 1000) / 10)
    expect(view.meterSegments.map(segment => [
      segment.key,
      segment.meter,
      segment.layer,
      segment.count,
      segment.interimCount,
      segment.firstId ?? null,
      segment.lastId ?? null,
    ])).toEqual([
      ['node:0', 'system', 0, 1, 0, null, null],
      ['tools', 'tools', 0, 1, 0, null, null],
      ['node:1', 'developer', 0, 1, 0, null, null],
      ['card:6', 'lod', 2, 1, 0, 'L2-1', 'L2-1'],
      ['card:8', 'lod', 1, 1, 0, 'L1-2', 'L1-2'],
      ['node:9', 'raw', 0, 1, 0, null, null],
      ['card:11', 'lod', 1, 1, 1, 'S2-1', 'S2-1'],
    ])
    expect(view.meterSegments.map(segment => segment.tokens)).toEqual([
      view.systemTokens,
      view.toolsTokens,
      view.developerTokens,
      CARD_BODY_TOKENS,
      CARD_BODY_TOKENS,
      surfaceTokens(rawC),
      CARD_BODY_TOKENS,
    ])
    expect(view.meterSegments.reduce((sum, segment) => sum + segment.tokens, 0)).toBe(view.totalTokens)
    expect(parseContextLedgerView(view)).toEqual(view)
  })

  it('counts an injected raw run between folded cards at its actual model position', () => {
    const middle = '夹在两段归档之间的原文'.repeat(15)
    const state = applyAll([
      event(0, 'user/message', { content: [{ type: 'text', text: 'old A'.repeat(50) }] }),
      event(1, 'user/message', { content: [{ type: 'text', text: 'old B'.repeat(50) }] }),
      card(2, 0, 1, cardSource({ coveredMaxSeq: 1, sourceSpans: [[0, 1]] })),
      event(3, 'user/message', { content: [{ type: 'text', text: middle }] }),
      event(4, 'user/message', { content: [{ type: 'text', text: 'new A'.repeat(50) }] }),
      event(5, 'user/message', { content: [{ type: 'text', text: 'new B'.repeat(50) }] }),
      card(6, 4, 5, cardSource({
        cardId: 'L1-2', coveredMinSeq: 4, coveredMaxSeq: 5, sourceSpans: [[4, 5]],
      })),
      event(7, 'user/message', { content: [{ type: 'text', text: 'tail raw'.repeat(30) }] }),
    ])
    const view = contextLedgerView(state)
    expect(view.meterSegments.map(segment => [segment.key, segment.meter])).toEqual([
      ['card:2', 'lod'],
      ['node:3', 'raw'],
      ['card:6', 'lod'],
      ['node:7', 'raw'],
    ])
    expect(view.meterSegments.reduce((sum, segment) => sum + segment.tokens, 0)).toBe(view.totalTokens)
  })

  it('replaces by surface position even when asynchronous commits made startSeq greater than endSeq', () => {
    const initial = applyAll([
      event(0, 'user/message', { content: [{ type: 'text', text: 'earlier turn raw'.repeat(20) }] }),
      event(1, 'user/message', { content: [{ type: 'text', text: 'later turn raw'.repeat(20) }] }),
    ])
    // Turn 16 commits first (seq 8707); delayed turn 15 commits after it
    // (seq 8708). The current surface is therefore [8708: L1-15, 8707: L1-16].
    const laterTurn = card(8707, 1, 1, cardSource({
      cardId: 'L1-16', coveredMinSeq: 1, coveredMaxSeq: 1, sourceSpans: [[1, 1]],
    }))
    const earlierTurn = card(8708, 0, 0, cardSource({
      cardId: 'L1-15', coveredMinSeq: 0, coveredMaxSeq: 0, sourceSpans: [[0, 0]],
    }))
    const both = applyAll([laterTurn, earlierTurn], initial)
    expect(both.nodes.map(node => [node.seq, node.id])).toEqual([[8708, 'L1-15'], [8707, 'L1-16']])

    const parent = card(10000, 8708, 8707, cardSource({
      kind: 'ctxlod-lod2',
      level: 2,
      cardId: 'L2-8',
      coveredMinSeq: 0,
      coveredMaxSeq: 1,
      sourceSpans: [[0, 1]],
      childCardIds: ['L1-15', 'L1-16'],
      rawTokens: 2000,
      cardTokens: 100,
    }))
    const l2 = applyContextLedgerEvent(both, parent)
    expect(l2).not.toBe(both)
    expect(l2.nodes.map(node => [node.seq, node.id, node.layer])).toEqual([[10000, 'L2-8', 2]])
    expect(contextLedgerView(l2).totalTokens).toBe(CARD_BODY_TOKENS)

    const root = card(10001, 10000, 10000, cardSource({
      kind: 'ctxlod-lod3',
      level: 3,
      cardId: 'L3-1',
      coveredMinSeq: 0,
      coveredMaxSeq: 1,
      sourceSpans: [[0, 1]],
      childCardIds: ['L2-8'],
      rawTokens: 2000,
      cardTokens: 100,
    }))
    const l3 = applyContextLedgerEvent(l2, root)
    expect(l3.nodes.map(node => [node.seq, node.id, node.layer])).toEqual([[10001, 'L3-1', 3]])
    const view = contextLedgerView(l3)
    expect(view.totalTokens).toBe(CARD_BODY_TOKENS)
    expect(view.meterSegments).toEqual([expect.objectContaining({
      key: 'card:10001', meter: 'lod', layer: 3, count: 1, interimCount: 0,
    })])
    expect(view.archivedRawTokens).toBe(2000)
  })

  it('counts empty and whitespace-only system messages as zero so an empty session stays hidden', () => {
    const state = applyAll([
      event(0, 'system/message', { message: { content: [] } }),
      event(1, 'system/message', { message: { content: [{ type: 'text', text: '  \n\t ' }] } }),
    ])
    const view = contextLedgerView(state)
    expect(view.systemTokens).toBe(0)
    expect(view.totalTokens).toBe(0)
    expect(view.meterSegments).toEqual([])
    expect(view.layers).toEqual([])
  })

  it('ignores sidecars, unrelated events, unmatched replacements, and never mutates input', () => {
    const state = applyAll([
      event(0, 'user/message', { content: [{ type: 'text', text: 'raw A' }] }),
      event(1, 'plugin:ctxlod/lod1-brick', { text: 'sidecar only' }, null),
    ])
    expect(state.nodes).toHaveLength(1)
    const frozen = JSON.stringify(state)
    const unrelated = applyContextLedgerEvent(state, event(9, 'turn/end', { turn: 1 }))
    expect(unrelated).toBe(state)
    const sidecar = applyContextLedgerEvent(state, event(10, 'plugin:ctxlod/lod2-artifact', { text: 'artifact' }, 'append'))
    expect(sidecar).toBe(state)
    const unmatchedReplace = applyContextLedgerEvent(state, event(11, 'user/message', {
      content: [{ type: 'text', text: 'foreign compacted card' }],
    }, { op: 'replace', startSeq: 4, endSeq: 8 }))
    expect(unmatchedReplace).toBe(state)
    const badRange = applyContextLedgerEvent(state, event(12, 'user/message', {
      content: [{ type: 'text', text: 'bad range' }],
    }, { op: 'replace', startSeq: 0, endSeq: -1 }))
    expect(badRange).toBe(state)
    expect(JSON.stringify(state)).toBe(frozen)
    expect(contextLedgerNodeOf(event(13, 'system/message', { message: { content: [{ type: 'text', text: 's' }] } }))).toMatchObject({ kind: 'system', layer: 0 })
    expect(contextLedgerNodeOf(event(14, 'developer/message', { message: { content: [{ type: 'text', text: 'd' }] } }))).toMatchObject({ kind: 'developer', layer: 0 })
    expect(contextLedgerNodeOf(event(15, 'plugin:ctxlod/lod2-artifact', { text: 'sidecar' }))).toBeUndefined()
  })

  it('publishes the rc4 projection key/version and falls back cleanly on absent or invalid wire values', () => {
    expect(CONTEXT_LEDGER_PROJECTION_KEY).toBe('ctxlodLayers')
    expect(CONTEXT_LEDGER_STATE_VERSION).toBe(8)
    expect(contextLedgerProjectionDefinition.key).toBe(CONTEXT_LEDGER_PROJECTION_KEY)
    expect(contextLedgerProjectionDefinition.stateVersion).toBe(CONTEXT_LEDGER_STATE_VERSION)
    // The full layer/card inspector is on demand. Session-list summaries omit
    // it just like the built-in contextPressure/contextBreakdown projections.
    expect(contextLedgerProjectionDefinition.wire.summary).toBe(false)
    const empty = contextLedgerView(init())
    expect(empty).toMatchObject({
      version: 3,
      estimated: true,
      managed: false,
      totalTokens: 0,
      systemTokens: 0,
      developerTokens: 0,
      toolsTokens: 0,
      messageTokens: 0,
      meterSegments: [],
      layers: [],
      archivedRawTokens: 0,
      surfaceCardTokens: 0,
      savedTokens: 0,
      savedPercent: 0,
    })
    expect(empty.hostProtocol).toBe(CTXLOD_HOST_PROTOCOL)
    expect(parseContextLedgerView(empty)).toEqual(empty)
    expect(() => parseContextLedgerView({ ...empty, totalTokens: -1 })).toThrow()
    expect(() => parseContextLedgerView({ ...empty, meterSegments: [{ key: 'x', tokens: 1 }] })).toThrow()
    expect(() => parseContextLedgerView({ ...empty, managed: 'yes' })).toThrow()
  })

  it('publishes managed status only after a valid durable ctxlod state marker', () => {
    const conversation = [
      event(0, 'user/message', { content: [{ type: 'text', text: 'legacy conversation' }] }),
      event(1, 'assistant/message', textMessage('legacy reply')),
    ]
    const legacy = applyAll(conversation)
    expect(legacy.managed).toBe(false)
    expect(contextLedgerView(legacy).managed).toBe(false)

    // Invalid state records must not flip a legacy session to managed.
    for (const bad of [
      event(2, 'plugin:ctxlod/state', { schemaVersion: 1, managed: false, activeConfigHash: 'h' }),
      event(2, 'plugin:ctxlod/state', { schemaVersion: 1, managed: true }),
      event(2, 'plugin:ctxlod/state', { schemaVersion: 2, managed: true, activeConfigHash: 'h' }),
    ]) {
      expect(applyContextLedgerEvent(legacy, bad)).toBe(legacy)
    }

    // Older sessions were marked before hostProtocol existed; a valid legacy
    // shape still proves durable management and must stay visible for the
    // current Host build.
    const legacyShapeMarker = event(3, 'plugin:ctxlod/state', { schemaVersion: 1, managed: true, activeConfigHash: 'h' })
    const legacyManaged = applyAll([...conversation, legacyShapeMarker])
    expect(legacyManaged.managed).toBe(true)
    expect(contextLedgerView(legacyManaged).managed).toBe(true)
    expect(contextLedgerView(legacyManaged).hostProtocol).toBe(CTXLOD_HOST_PROTOCOL)

    const marker = event(3, 'plugin:ctxlod/state', { schemaVersion: 1, managed: true, activeConfigHash: 'h', hostProtocol: CTXLOD_HOST_PROTOCOL })
    const managed = applyAll([...conversation, marker])
    expect(managed.managed).toBe(true)
    expect(contextLedgerView(managed).managed).toBe(true)
    expect(contextLedgerView(managed).hostProtocol).toBe(CTXLOD_HOST_PROTOCOL)
    expect(parseContextLedgerView(contextLedgerView(managed)).managed).toBe(true)
    // A later valid marker is idempotent and preserves state identity.
    expect(applyContextLedgerEvent(managed, event(4, 'plugin:ctxlod/state', {
      schemaVersion: 1, managed: true, activeConfigHash: 'h2',
    }))).toBe(managed)
  })

  it('hides a marked session once the native compactor has rewritten its surface', () => {
    const marker = event(0, 'plugin:ctxlod/state', { schemaVersion: 1, managed: true, activeConfigHash: 'h' })
    const conversation = [
      event(1, 'user/message', { content: [{ type: 'text', text: 'long original question' }], source: { kind: 'user' } }, 'append'),
      event(2, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'long original answer' }] } }, 'append'),
    ]
    const healthy = applyAll([marker, ...conversation])
    expect(contextLedgerView(healthy).managed).toBe(true)
    expect(contextLedgerView(healthy).nativeCompacted).toBe(false)

    for (const comp of [
      event(3, 'compaction/start', { compactionId: 'c1', turn: 1 }),
      event(3, 'compaction/summary', { compactionId: 'c1', turn: 1, summary: [] }),
      event(3, 'compaction/end', { compactionId: 'c1', turn: 1 }),
      event(3, 'user/message', { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'checkpoint' }] }, 'append'),
    ]) {
      const polluted = applyAll([marker, ...conversation, comp])
      expect(polluted.nativeCompacted).toBe(true)
      const view = contextLedgerView(polluted)
      expect(view.nativeCompacted).toBe(true)
      expect(view.managed).toBe(false)
      expect(parseContextLedgerView(view).managed).toBe(false)
    }

    // Tool-result pruning is routine and healthy; it must NOT hide the panel.
    const pruned = applyAll([marker, ...conversation, event(3, 'compaction/prune', {
      shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [1], shadowedTokenCount: 10,
    })])
    expect(pruned.nativeCompacted).toBe(false)
    expect(contextLedgerView(pruned).managed).toBe(true)

    // One polluted event is enough and later marker refreshes cannot clear it.
    const polluted = applyAll([marker, ...conversation, event(3, 'compaction/end', { compactionId: 'c1', turn: 1 })])
    const refreshed = applyContextLedgerEvent(polluted, event(4, 'plugin:ctxlod/state', {
      schemaVersion: 1, managed: true, activeConfigHash: 'h2',
    }))
    expect(contextLedgerView(refreshed).managed).toBe(false)
  })

  it('prices image blocks through the shared surface meter (compact placeholder text)', () => {
    const imageBlock = {
      type: 'image',
      attachment: { id: 'img-1', width: 4096, height: 4096, mediaType: 'image/png' },
      offloaded: false,
    }
    const state = applyAll([
      event(0, 'user/message', { content: [imageBlock] }),
      event(1, 'assistant/message', textMessage('described')),
    ])
    const view = contextLedgerView(state)
    // rawEventText renders image blocks as their compact attachment placeholder
    // ('[image attachmentId=… mime=…]') and prices it with the same
    // character-class meter as every other raw node.
    const expectedImage = surfaceTokens('[image attachmentId=? mime=image/png]')
    expect(view.messageTokens).toBe(expectedImage + surfaceTokens('described'))
    expect(view.layers[0]!.tokens).toBe(view.messageTokens)
    expect(parseContextLedgerView(JSON.parse(JSON.stringify(view)))).toEqual(view)
  })
})
