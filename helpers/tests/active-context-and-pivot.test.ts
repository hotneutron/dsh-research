import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ActiveContextPolicySchema,
  ScientificCapabilityEnvelopeSchema,
  ScientificEvidenceIndexSchema,
  ScientificHandoff,
} from '../src/steering.js'
import {
  BaselineComparisonSchema,
  PivotPolicySchema,
  evaluateMethodologyPivot,
  freezePivotAssessment,
} from '../src/pivot.js'
import { ProjectArtifacts } from '../src/manifest.js'
import { canonicalJson } from '../src/bindings.js'

async function handoffFixture(maxContextBytes = 65536) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'active-context-')))
  const artifacts = await ProjectArtifacts.open(root)
  const prefix = 'local_artifacts/autoresearch/dsh/synthetic-active-context'
  const write = (name: string, value: unknown) => artifacts.writeOnce(
    `${prefix}/${name}`,
    Buffer.from(typeof value === 'string' ? value : canonicalJson(value)),
  )
  const original = await write('request.md', 'Predict kernel latency accurately without leakage')
  const methodology = await write('methodology.md', 'Hand-engineered chip envelope residual')
  const evidence = await write('evidence.json', {
    observed: 'Static tree baseline achieved 4.16% MAPE while chip residual reached 45.87%',
    payload: 'x'.repeat(240),
  })
  const bulk = await write('auditor-bulk.json', { rows: 1130 })

  const lessons = []
  for (const [id, status, classification, finding] of [
    ['l-supported', 'supported', 'supported_inference', 'Leakage-free evaluation splits verified'],
    ['l-negative', 'negative', 'observation', 'First envelope residual attempt exceeded 40% MAPE ' + 'y'.repeat(180)],
    ['l-superseded', 'superseded', 'tentative_explanation', 'Early frequency assumption superseded by dynamic clock measurements'],
    ['l-unresolved', 'unresolved', 'limitation', 'Thermal throttling headroom remains uncalibrated'],
  ] as const) {
    lessons.push(await write(`lessons/${id}.json`, {
      kind: 'scientific_lesson.v1',
      id,
      status,
      classification,
      finding,
      tested_scope: 'Synthetic active-context fixture',
      uncertainty: 'Scoped to synthetic fixture',
      support: [evidence],
      invalidation_conditions: ['Different target hardware or timing protocol'],
      supersedes: [],
      applicable_decisions: ['Next inner-loop experiment or outer-loop pivot'],
    }))
  }

  const index = ScientificEvidenceIndexSchema.parse({
    kind: 'scientific_evidence_index.v1',
    revision: 'r1',
    previous_index: null,
    original_request: original,
    methodology,
    lessons,
    evidence: [
      { reference: evidence, purpose: 'Held-out comparison summary', access: 'released', delivery: 'model_readable' },
      { reference: bulk, purpose: 'Auditor bulk archive', access: 'released', delivery: 'guarded_auditor_only' },
    ],
  })
  const indexRef = await write('index-r1.json', index)
  const envelope = ScientificCapabilityEnvelopeSchema.parse({
    kind: 'scientific_capability_envelope.v1',
    methodology,
    capabilities: [{
      id: 'eval-baseline',
      operation: 'evaluate_baseline',
      question: 'Does a simpler baseline beat the current methodology?',
      observable: 'Held-out MAPE',
      prerequisites: [],
    }],
  })
  const envelopeRef = await write('capabilities.json', envelope)

  let stopped = false
  const config = {
    artifacts: artifacts.withReadPrefixes(['local_artifacts/autoresearch/dsh/']),
    artifactPrefix: prefix,
    evidenceIndex: indexRef,
    capabilityEnvelope: envelopeRef,
    maxContextBytes,
    maxIndexHistory: 16,
    assertActiveAuthority: async () => { if (stopped) throw new Error('Original owner is stopped') },
  }
  const helper = new ScientificHandoff(config)
  return {
    root,
    artifacts,
    prefix,
    write,
    original,
    methodology,
    evidence,
    lessons,
    index,
    indexRef,
    envelopeRef,
    helper,
    stop: () => { stopped = true },
    close: () => rm(root, { recursive: true, force: true }),
  }
}

test('activeContext full mode matches complete audit ledger without withholding lessons', async () => {
  const f = await handoffFixture()
  try {
    const ctx = await f.helper.activeContext({
      kind: 'active_context_policy.v1',
      mode: 'full',
      rationale: 'Load full history for initial audit review',
    })
    assert.equal(ctx.kind, 'active_scientific_context.v1')
    assert.equal(ctx.execution_authority, false)
    assert.equal(ctx.audit_summary.total_lessons, 4)
    assert.equal(ctx.audit_summary.active_lessons, 4)
    assert.equal(ctx.audit_summary.withheld_lessons, 0)
    assert.equal(ctx.active_lessons.length, 4)
    assert.equal(ctx.withheld_lessons.length, 0)
    assert.equal(ctx.evidence.length, 1)
    assert.equal(ctx.omitted.length, 1)
  } finally { await f.close() }
})

test('activeContext curated mode filters negative and superseded lessons while preserving audit counts and pinned IDs', async () => {
  const f = await handoffFixture()
  try {
    const curatedByStatus = await f.helper.activeContext({
      kind: 'active_context_policy.v1',
      mode: 'curated',
      include_statuses: ['supported', 'unresolved'],
      rationale: 'Avoid anchoring on negative attempts while keeping active limitations',
    })
    assert.deepEqual(curatedByStatus.active_lessons.map(row => row.lesson.id), ['l-supported', 'l-unresolved'])
    assert.deepEqual(curatedByStatus.withheld_lessons.map(row => row.id), ['l-negative', 'l-superseded'])
    assert.match(curatedByStatus.withheld_lessons[1]!.reason, /superseded/i)
    assert.equal(curatedByStatus.audit_summary.total_lessons, 4)
    assert.equal(curatedByStatus.audit_summary.counts_by_status.negative, 1)
    assert.equal(curatedByStatus.audit_summary.counts_by_status.superseded, 1)

    const pinnedSuperseded = await f.helper.activeContext({
      kind: 'active_context_policy.v1',
      mode: 'curated',
      include_statuses: ['supported'],
      include_lesson_ids: ['l-superseded'],
      rationale: 'Pin specific superseded lesson for explicit diagnostic contrast',
    })
    assert.deepEqual(pinnedSuperseded.active_lessons.map(row => row.lesson.id), ['l-supported', 'l-superseded'])

    await assert.rejects(f.helper.activeContext({
      kind: 'active_context_policy.v1',
      mode: 'curated',
      include_lesson_ids: ['l-does-not-exist'],
      rationale: 'Should fail closed on unknown lesson identity',
    }), /Unknown lesson identity/)
  } finally { await f.close() }
})

test('activeContext clean_slate avoids anchoring and context overflow while discovery keeps all immutable lessons', async () => {
  const fullFixture = await handoffFixture()
  let cleanSize = 0
  try {
    const clean = await fullFixture.helper.activeContext({
      kind: 'active_context_policy.v1',
      mode: 'clean_slate',
      rationale: 'Reset active working context for unbiased representation fork',
    })
    cleanSize = Buffer.byteLength(canonicalJson(clean))
  } finally { await fullFixture.close() }

  // Budget is large enough for clean_slate context, but too small for full context() with lesson/evidence bodies.
  const tightFixture = await handoffFixture(cleanSize + 64)
  try {
    await assert.rejects(tightFixture.helper.context(), /exceeds declared input bound/)
    const clean = await tightFixture.helper.activeContext({
      kind: 'active_context_policy.v1',
      mode: 'clean_slate',
      rationale: 'Clean-slate fork under tight context budget',
    })
    assert.equal(clean.active_lessons.length, 0)
    assert.equal(clean.withheld_lessons.length, 4)
    assert.equal(clean.evidence.length, 0)
    assert.equal(clean.omitted.length, 2)
    assert.equal(clean.audit_summary.total_lessons, 4)
    assert.equal(clean.execution_authority, false)

    // Audit ledger and individual lessons remain completely discoverable and readable on demand.
    const disc = await tightFixture.helper.discovery()
    assert.equal(disc.lesson_catalog.total_lessons, 4)
    const negativePage = await tightFixture.helper.readContext(tightFixture.lessons[1]!)
    assert.match(negativePage.text, /l-negative/)
  } finally { await tightFixture.close() }
})

test('activeContext policy validation, authority revocation, and byte bounds fail closed', async () => {
  assert.throws(() => ActiveContextPolicySchema.parse({
    kind: 'active_context_policy.v1',
    mode: 'full',
    include_statuses: ['supported'],
    rationale: 'Contradictory filter on full mode',
  }), /does not accept lesson filters/)
  assert.throws(() => ActiveContextPolicySchema.parse({
    kind: 'active_context_policy.v1',
    mode: 'clean_slate',
    include_lesson_ids: ['l-supported'],
    rationale: 'Contradictory filter on clean_slate mode',
  }), /does not accept lesson filters/)
  assert.throws(() => ActiveContextPolicySchema.parse({
    kind: 'active_context_policy.v1',
    mode: 'curated',
    rationale: 'Empty curated filter',
  }), /at least one status or lesson filter/)
  assert.throws(() => ActiveContextPolicySchema.parse({
    kind: 'active_context_policy.v1',
    mode: 'curated',
    include_statuses: ['supported', 'supported'],
    rationale: 'Duplicate status',
  }), /Duplicate status/)
  assert.throws(() => ActiveContextPolicySchema.parse({
    kind: 'active_context_policy.v1',
    mode: 'curated',
    include_lesson_ids: ['l-supported', 'l-supported'],
    rationale: 'Duplicate lesson id',
  }), /Duplicate lesson identity/)

  const tiny = await handoffFixture(64)
  try {
    await assert.rejects(tiny.helper.activeContext({
      kind: 'active_context_policy.v1',
      mode: 'clean_slate',
      rationale: 'Too tiny even for clean_slate',
    }), /exceeds declared input bound/)
    tiny.stop()
    await assert.rejects(tiny.helper.activeContext({
      kind: 'active_context_policy.v1',
      mode: 'full',
      rationale: 'Stopped owner should fail',
    }), /Original owner is stopped/)
  } finally { await tiny.close() }
})

test('evaluateMethodologyPivot triggers outer-loop escalation on consecutive comparable dominance (lower and higher is better)', async () => {
  const f = await handoffFixture()
  try {
    const cp1 = await f.write('cp-1.json', { step: 1 })
    const cp2 = await f.write('cp-2.json', { step: 2 })
    const policy = {
      kind: 'methodology_pivot_policy.v1',
      min_consecutive_checkpoints: 2,
      min_absolute_gap: 10,
      min_relative_ratio: 2,
      require_same_baseline: true,
    }
    const lowerBetterSeries = [
      {
        kind: 'baseline_comparison.v1',
        checkpoint: cp1,
        methodology: f.methodology,
        evidence: [f.evidence],
        metric_name: 'heldout_mape_pct',
        direction: 'lower_is_better',
        baseline_id: 'static_extra_trees',
        baseline_value: 4.16,
        methodology_value: 45.87,
        comparable_split: true,
        leakage_free: true,
      },
      {
        kind: 'baseline_comparison.v1',
        checkpoint: cp2,
        methodology: f.methodology,
        evidence: [f.evidence],
        metric_name: 'heldout_mape_pct',
        direction: 'lower_is_better',
        baseline_id: 'static_extra_trees',
        baseline_value: 4.16,
        methodology_value: 41.20,
        comparable_split: true,
        leakage_free: true,
      },
    ]
    const assessment = evaluateMethodologyPivot(lowerBetterSeries, policy)
    assert.equal(assessment.status, 'recommend_outer_loop_pivot')
    assert.equal(assessment.recommend_outer_loop_review, true)
    assert.equal(assessment.recommended_action, 'open_outer_loop_review_with_clean_slate_fork')
    assert.equal(assessment.consecutive_dominated_checkpoints, 2)
    assert.deepEqual(assessment.dominant_checkpoints, [cp1, cp2])
    assert.equal(assessment.execution_authority, false)

    // Higher-is-better case (e.g., accuracy or pass rate)
    const higherBetterSeries = [
      {
        kind: 'baseline_comparison.v1',
        checkpoint: cp1,
        methodology: f.methodology,
        evidence: [f.evidence],
        metric_name: 'pass_rate',
        direction: 'higher_is_better',
        baseline_id: 'bare_agent',
        baseline_value: 0.80,
        methodology_value: 0.25,
        comparable_split: true,
        leakage_free: true,
      },
      {
        kind: 'baseline_comparison.v1',
        checkpoint: cp2,
        methodology: f.methodology,
        evidence: [f.evidence],
        metric_name: 'pass_rate',
        direction: 'higher_is_better',
        baseline_id: 'bare_agent',
        baseline_value: 0.85,
        methodology_value: 0.30,
        comparable_split: true,
        leakage_free: true,
      },
    ]
    const hbAssessment = evaluateMethodologyPivot(higherBetterSeries, {
      kind: 'methodology_pivot_policy.v1',
      min_consecutive_checkpoints: 2,
      min_absolute_gap: 0.3,
      min_relative_ratio: 2,
    })
    assert.equal(hbAssessment.status, 'recommend_outer_loop_pivot')
    assert.equal(hbAssessment.recommend_outer_loop_review, true)
    assert.equal(hbAssessment.execution_authority, false)
  } finally { await f.close() }
})

test('evaluateMethodologyPivot handles streak resets, require_same_baseline, zero baselines, and ineligible comparisons', async () => {
  const f = await handoffFixture()
  try {
    const cp1 = await f.write('s-cp1.json', { step: 1 })
    const cp2 = await f.write('s-cp2.json', { step: 2 })
    const cp3 = await f.write('s-cp3.json', { step: 3 })
    const cp4 = await f.write('s-cp4.json', { step: 4 })
    const row = (checkpoint: typeof cp1, baseline_id: string, baseline_value: number, methodology_value: number, overrides: Record<string, unknown> = {}) => ({
      kind: 'baseline_comparison.v1',
      checkpoint,
      methodology: f.methodology,
      evidence: [f.evidence],
      metric_name: 'mape',
      direction: 'lower_is_better',
      baseline_id,
      baseline_value,
      methodology_value,
      comparable_split: true,
      leakage_free: true,
      ...overrides,
    })

    // Streak reset: cp1 & cp2 dominated, cp3 catches up, cp4 dominated -> streak is 1 (< 2)
    const resetAssessment = evaluateMethodologyPivot(
      [row(cp1, 'trees', 4, 40), row(cp2, 'trees', 4, 40), row(cp3, 'trees', 4, 5), row(cp4, 'trees', 4, 30)],
      { kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 2, min_absolute_gap: 10 },
    )
    assert.equal(resetAssessment.status, 'continue_inner_loop')
    assert.equal(resetAssessment.consecutive_dominated_checkpoints, 1)
    assert.deepEqual(resetAssessment.dominant_checkpoints, [cp4])

    // require_same_baseline breaks streak when baseline_id switches, while false keeps it
    const switchedSeries = [row(cp1, 'trees', 4, 40), row(cp2, 'ridge', 5, 40)]
    const sameBaselineTrue = evaluateMethodologyPivot(switchedSeries, {
      kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 2, min_absolute_gap: 10, require_same_baseline: true,
    })
    assert.equal(sameBaselineTrue.status, 'continue_inner_loop')
    assert.equal(sameBaselineTrue.consecutive_dominated_checkpoints, 1)

    const sameBaselineFalse = evaluateMethodologyPivot(switchedSeries, {
      kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 2, min_absolute_gap: 10, require_same_baseline: false,
    })
    assert.equal(sameBaselineFalse.status, 'recommend_outer_loop_pivot')
    assert.equal(sameBaselineFalse.consecutive_dominated_checkpoints, 2)

    // Zero baseline_value yields relative_ratio: null and fails relative ratio dominance cleanly without NaN/Infinity
    const zeroBaseline = evaluateMethodologyPivot(
      [row(cp1, 'oracle_zero', 0, 5), row(cp2, 'oracle_zero', 0, 5)],
      { kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 2, min_absolute_gap: 0, min_relative_ratio: 1.5 },
    )
    assert.equal(zeroBaseline.latest_gap.relative_ratio, null)
    assert.equal(zeroBaseline.status, 'continue_inner_loop')
    assert.equal(zeroBaseline.consecutive_dominated_checkpoints, 0)

    // Ineligible comparison (non-comparable split or leakage) must fail closed as ineligible
    const leaky = evaluateMethodologyPivot(
      [row(cp1, 'trees', 4, 40, { leakage_free: false }), row(cp2, 'trees', 4, 40)],
      { kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 1, min_absolute_gap: 10 },
    )
    assert.equal(leaky.status, 'ineligible')
    assert.equal(leaky.recommend_outer_loop_review, false)
    assert.equal(leaky.recommended_action, 'fix_comparison_validity')
    assert.deepEqual(leaky.ineligible_checkpoints, [cp1])
    assert.equal(leaky.execution_authority, false)
  } finally { await f.close() }
})

test('evaluateMethodologyPivot rejects malformed inputs and freezePivotAssessment persists deterministically', async () => {
  const f = await handoffFixture()
  try {
    const cp1 = await f.write('m-cp1.json', { step: 1 })
    const cp2 = await f.write('m-cp2.json', { step: 2 })
    const otherMethodology = await f.write('other-methodology.md', 'Alternative method')
    const basePolicy = { kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 2, min_absolute_gap: 10 }
    const validRow = {
      kind: 'baseline_comparison.v1',
      checkpoint: cp1,
      methodology: f.methodology,
      evidence: [f.evidence],
      metric_name: 'mape',
      direction: 'lower_is_better',
      baseline_id: 'trees',
      baseline_value: 4.16,
      methodology_value: 45.87,
      comparable_split: true,
      leakage_free: true,
    }

    assert.throws(() => PivotPolicySchema.parse({
      kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 2, min_absolute_gap: 0, min_relative_ratio: null,
    }), /positive absolute gap or relative dominance ratio/)
    assert.throws(() => BaselineComparisonSchema.parse({ ...validRow, baseline_value: Number.NaN }))
    assert.throws(() => evaluateMethodologyPivot([], basePolicy), /At least one baseline comparison/)
    assert.throws(() => evaluateMethodologyPivot([validRow, validRow], basePolicy), /Duplicate checkpoint/)
    assert.throws(() => evaluateMethodologyPivot([validRow, { ...validRow, checkpoint: cp2, methodology: otherMethodology }], basePolicy), /share methodology, metric and direction/)
    assert.throws(() => evaluateMethodologyPivot([validRow, { ...validRow, checkpoint: cp2, metric_name: 'p95_ape' }], basePolicy), /share methodology, metric and direction/)
    assert.throws(() => evaluateMethodologyPivot([validRow, { ...validRow, checkpoint: cp2, direction: 'higher_is_better' }], basePolicy), /share methodology, metric and direction/)

    const assessment = evaluateMethodologyPivot(
      [validRow, { ...validRow, checkpoint: cp2, methodology_value: 42.0 }],
      basePolicy,
    )
    const ref1 = await freezePivotAssessment(f.artifacts, f.prefix, assessment)
    const ref2 = await freezePivotAssessment(f.artifacts, f.prefix, assessment)
    assert.deepEqual(ref1, ref2)
    assert.ok(ref1.uri.startsWith(`${f.prefix}/pivots/`))
    await assert.rejects(freezePivotAssessment(f.artifacts, 'outside/prefix', assessment), /project-owned/)
    await assert.rejects(freezePivotAssessment(f.artifacts, `${f.prefix}/../escape`, assessment), /project-owned/)
  } finally { await f.close() }
})
