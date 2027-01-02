/**
 * Dry-run: build every suite scenario, assert every fact line is hidden from
 * the model-visible context, and print card stats. No LLM calls.
 *
 * Run: node experiments/recall-eval/dry-run.mjs
 */
const { buildScenarios, stripHighlight } = await import('./suite-scenarios.mjs')

const scenarios = buildScenarios()
let failures = 0
console.log('scenario'.padEnd(26), 'cards', 'batchTurns', 'slices', 'contextMsgs', 'contextChars', 'hidden')
for (const s of scenarios) {
  const built = s.built
  const factLines = s.factLines ?? [s.factLine ?? s.fact]
  const hidden = factLines.every(line => !built.visibleText.includes(line))
  const cardCount = s.meta?.cardCount ?? s.sliceCount ?? '-'
  const cards = built.session.surface.nodes
    .map(seq => built.session.events[seq])
    .filter(e => e?.data?.source?.kind === 'ctxlod-lod1')
  const expected = typeof cardCount === 'number' ? cardCount : cards.length
  if (!hidden) failures++
  if (cards.length !== expected) failures++
  console.log(
    s.id.padEnd(26),
    String(cards.length).padEnd(5),
    String(s.meta?.batchedTurnCount ?? '-').padEnd(9),
    String(s.sliceCount ?? '-').padEnd(6),
    String(built.context.length).padEnd(11),
    String(built.visibleText.length).padEnd(12),
    hidden ? '✓' : '✗ FAIL fact visible!')
  for (const line of factLines) {
    if (built.visibleText.includes(line)) console.log('  VISIBLE FACT: ' + line)
  }
}
console.log(failures === 0 ? '\nALL CHECKS PASSED' : '\nFAILURES: ' + failures)
process.exit(failures === 0 ? 0 : 1)
