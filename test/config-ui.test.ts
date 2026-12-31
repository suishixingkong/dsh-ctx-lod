import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

interface FakeNode {
  type: any
  props: any
}

const DEFAULTS = {
  mode: 'default',
  enableExpTools: false,
  lod0PrebakeTokens: 150_000,
  lod0PrebakeRatio: 0.225,
  lod0ReplaceTokens: 200_000,
  lod0ReplaceRatio: 0.3,
  lod1PrebakeTokens: 75_000,
  lod1PrebakeRatio: 0.1125,
  lod1ReplaceTokens: 100_000,
  lod1ReplaceRatio: 0.15,
  lod2PlusPrebakeTokens: 35_000,
  lod2PlusPrebakeRatio: 0.0525,
  lod2PlusReplaceTokens: 50_000,
  lod2PlusReplaceRatio: 0.075,
  turnSummaryThresholdTokens: 80_000,
  turnSummaryThresholdRatio: 0.12,
  emergencyCeilingRatio: 0.85,
  lodMeterHeightPx: 16,
}

/** Execute the real browser client with a tiny synchronous React/hook runtime. */
function createConfigUi(initialValue: Record<string, unknown>) {
  let registered: any
  let definition: any
  let cursor = 0
  const states: unknown[] = []
  const mutations: any[] = []
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => ({ value: initialValue, writable: true, revision: 1 }),
    mutate: async (ops: unknown, revision: number) => {
      mutations.push({ ops, revision })
      return true
    },
  }
  const React = {
    createElement(type: any, props: any, ...children: any[]): FakeNode {
      return {
        type,
        props: {
          ...(props ?? {}),
          children: children.length === 1 ? children[0] : children,
        },
      }
    },
    useState(initial: any) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (next: any) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
      }]
    },
    useCallback(fn: any) { return fn },
    useSyncExternalStore(_subscribe: any, getSnapshot: any) { return getSnapshot() },
  }
  runInNewContext(source, {
    window: { __ModuleLoader__: { load(value: unknown) { definition = value } } },
  })
  const plugin = definition.factory((name: string) => {
    if (name === 'react') return React
    throw new Error('unexpected browser module: ' + name)
  })
  const service = { get: () => form }
  const conversation = { events: { register: () => () => {} } }
  plugin.apply({
    get: (name: string) => name === 'configForms' ? service : undefined,
    uiConversation: conversation,
    effect: (fn: () => unknown) => fn(),
    slots: {
      inject: (_name: string, fn: () => void) => fn(),
      register: (config: any, component: any) => {
        if (config?.name === 'plugins.bundle.config') registered = component
        return () => {}
      },
    },
  })

  function walk(node: any, out: FakeNode[]): void {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, out)
      return
    }
    if (node === null || node === undefined || typeof node !== 'object') return
    if (typeof node.type === 'function') {
      walk(node.type(node.props), out)
      return
    }
    out.push(node)
    walk(node.props?.children, out)
  }

  function render(): FakeNode[] {
    cursor = 0
    const out: FakeNode[] = []
    walk(React.createElement(registered, {}), out)
    return out
  }

  function controls(): FakeNode[] {
    return render().filter(node => node.type === 'input' || node.type === 'select' || node.type === 'button')
  }

  function change(name: string, value: string): void {
    const control = controls().find(node => node.type !== 'button' && node.props.name === name)
    expect(control, name).toBeDefined()
    control!.props.onChange({ target: { value } })
  }

  function saveButton(): FakeNode {
    const button = controls().find(node => node.type === 'button' && node.props.children === '保存')
    expect(button).toBeDefined()
    return button!
  }

  return {
    change,
    saveButton,
    text: () => render().map(node => typeof node.props.children === 'string' ? node.props.children : '').join('\n'),
    async save() {
      const button = saveButton()
      expect(button.props.disabled).toBe(false)
      await button.props.onClick()
      return mutations.at(-1)
    },
  }
}

describe('v1.1 visual config form validation', () => {
  it('accepts turnSummaryThresholdTokens=0 while other numeric fields remain strictly positive', async () => {
    const ui = createConfigUi({ ...DEFAULTS })
    ui.change('turnSummaryThresholdTokens', '0')
    const button = ui.saveButton()
    expect(button.props.disabled).toBe(false)
    expect(ui.text()).not.toContain('必须大于 0')
    const mutation = await ui.save()
    expect(mutation.ops).toContainEqual({ op: 'set', path: ['turnSummaryThresholdTokens'], value: 0 })
  })

  it('compares a single-sided threshold edit against the schema default of the omitted side', async () => {
    const {
      lod0ReplaceTokens: _omitted,
      lod0PrebakeRatio: _preRatio,
      lod0ReplaceRatio: _replaceRatio,
      ...withoutReplace
    } = DEFAULTS
    const ui = createConfigUi({ ...withoutReplace })
    // Explicitly disable ratio mode for LOD0 so the token pair is active.
    ui.change('lod0PrebakeRatio', '0')
    ui.change('lod0ReplaceRatio', '0')
    ui.change('lod0PrebakeTokens', '250000')
    expect(ui.saveButton().props.disabled).toBe(true)
    expect(ui.text()).toContain('lod0PrebakeTokens 不得大于或等于 lod0ReplaceTokens')

    ui.change('lod0ReplaceTokens', '300000')
    expect(ui.saveButton().props.disabled).toBe(false)
    const mutation = await ui.save()
    expect(mutation.ops).toEqual(expect.arrayContaining([
      { op: 'set', path: ['lod0PrebakeTokens'], value: 250000 },
      { op: 'set', path: ['lod0ReplaceTokens'], value: 300000 },
    ]))
  })

  it('trims text fields and emits unset for whitespace-only provider/model values', async () => {
    const blank = createConfigUi({ ...DEFAULTS })
    blank.change('summaryProvider', '   ')
    blank.change('summaryModel', ' \t ')
    expect(blank.saveButton().props.disabled).toBe(false)
    const blankMutation = await blank.save()
    expect(blankMutation.ops).toEqual([
      { op: 'unset', path: ['summaryProvider'] },
      { op: 'unset', path: ['summaryModel'] },
    ])

    const padded = createConfigUi({ ...DEFAULTS })
    padded.change('summaryProvider', '  summary-provider  ')
    padded.change('summaryModel', ' summary-model ')
    const trimmedMutation = await padded.save()
    expect(trimmedMutation.ops).toEqual([
      { op: 'set', path: ['summaryProvider'], value: 'summary-provider' },
      { op: 'set', path: ['summaryModel'], value: 'summary-model' },
    ])
  })

  it('accepts an integer LOD meter height from 8 to 48 and rejects fractions or out-of-range values', async () => {
    const ui = createConfigUi({ ...DEFAULTS })
    ui.change('lodMeterHeightPx', '28')
    expect(ui.saveButton().props.disabled).toBe(false)
    expect((await ui.save()).ops).toContainEqual({
      op: 'set', path: ['lodMeterHeightPx'], value: 28,
    })

    for (const invalid of ['7', '49', '16.5']) {
      const rejected = createConfigUi({ ...DEFAULTS })
      rejected.change('lodMeterHeightPx', invalid)
      expect(rejected.saveButton().props.disabled, invalid).toBe(true)
      expect(rejected.text()).toMatch(/LOD 计量条高度（px）：(?:必须不小于 8|必须不大于 48|必须是整数)/)
    }
  })

  it('ships active ratio defaults, supports 0 to disable them, and validates the active threshold pair', async () => {
    const overridden = createConfigUi({
      ...DEFAULTS,
      lod0PrebakeTokens: 250_000,
      lod0ReplaceTokens: 200_000,
    })
    // Mark the form dirty without disturbing the active default ratio pair.
    overridden.change('lodMeterHeightPx', '20')
    expect(overridden.saveButton().props.disabled).toBe(false)

    const ui = createConfigUi({ ...DEFAULTS })
    ui.change('lod0PrebakeRatio', '0.4')
    ui.change('lod0ReplaceRatio', '0.3')
    expect(ui.saveButton().props.disabled).toBe(true)
    expect(ui.text()).toContain('lod0PrebakeRatio 不得大于或等于 lod0ReplaceRatio')

    ui.change('lod0ReplaceRatio', '0.5')
    expect(ui.saveButton().props.disabled).toBe(false)
    expect((await ui.save()).ops).toEqual(expect.arrayContaining([
      { op: 'set', path: ['lod0PrebakeRatio'], value: 0.4 },
      { op: 'set', path: ['lod0ReplaceRatio'], value: 0.5 },
    ]))

    const tokenMode = createConfigUi({
      ...DEFAULTS,
      lod0PrebakeTokens: 250_000,
      lod0ReplaceTokens: 200_000,
      lod0PrebakeRatio: 0,
      lod0ReplaceRatio: 0,
    })
    expect(tokenMode.saveButton().props.disabled).toBe(true)
    expect(tokenMode.text()).toContain('lod0PrebakeTokens 不得大于或等于 lod0ReplaceTokens')
    tokenMode.change('lod0ReplaceTokens', '300000')
    expect(tokenMode.saveButton().props.disabled).toBe(false)

    const disabled = createConfigUi({ ...DEFAULTS })
    disabled.change('lod0ReplaceRatio', '0')
    expect(disabled.saveButton().props.disabled).toBe(false)

    // Equal P0 == M0 must also be rejected: the pair requires P0 < M0.
    const equal = createConfigUi({ ...DEFAULTS })
    equal.change('lod0PrebakeRatio', '0.3')
    expect(equal.saveButton().props.disabled).toBe(true)
    expect(equal.text()).toContain('lod0PrebakeRatio 不得大于或等于 lod0ReplaceRatio')
    equal.change('lod0PrebakeRatio', '0.299')
    expect(equal.saveButton().props.disabled).toBe(false)

    for (const invalid of ['-0.1', '1.01']) {
      const rejected = createConfigUi({ ...DEFAULTS })
      rejected.change('lod0ReplaceRatio', invalid)
      expect(rejected.saveButton().props.disabled, invalid).toBe(true)
    }
  })
})
