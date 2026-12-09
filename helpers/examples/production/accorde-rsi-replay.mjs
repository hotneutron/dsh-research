import assert from 'node:assert/strict'
import { mkdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  ProjectArtifacts,
  ScientificCapabilityEnvelopeSchema,
  ScientificEvidenceIndexSchema,
  ScientificHandoff,
  canonicalJson,
  evaluateMethodologyPivot,
  freezePivotAssessment,
} from 'dsh-research'

if (!process.argv[2]) {
  throw new Error('Usage: node examples/production/accorde-rsi-replay.mjs <fresh-output-directory>')
}

const rawRoot = resolve(process.argv[2])
await mkdir(rawRoot, { recursive: false, mode: 0o700 })
const root = await realpath(rawRoot)
const artifacts = await ProjectArtifacts.open(root)
const prefix = 'local_artifacts/autoresearch/dsh/accorde-rsi-replay'

const writeJson = (name, value) => artifacts.writeOnce(
  `${prefix}/${name}`,
  Buffer.from(typeof value === 'string' ? value : canonicalJson(value)),
)

// Shared evidence and methodology anchors from the Accorde & Amora repositories
const originalRequest = await writeJson('request.md', {
  goal: 'Predict accelerator kernel execution latency accurately across kernels, shapes, and chips without data leakage',
})
const tpuMethodology = await writeJson('tpu-methodology.json', {
  route: 'chip_envelope_residual',
  source: 'hotneutron/amora@d4e1bc7e:.plan/trackers/20261124-1557-portable-v2-tpu-latency-accorde.md',
})
const tpuEvidence = await writeJson('tpu-evidence.json', {
  corpus: 'TPU7x Portable-core V2 (1,130 measured labels; 904 train / 226 test across 305/76 disjoint canonical program groups)',
  pilots: {
    gemm_fusion_fit_8_holdout_4: { static_ridge: 4.79, chip_envelope_residual: 13.97 },
    non_gemm_module_fit_30_holdout_18: { static_ridge: 6.78, chip_envelope_residual: 15.85 },
  },
  full_v2_904_226: {
    train_median: 16.24,
    static_ridge: 6.86,
    static_extra_trees: 4.16,
    stablehlo_ridge: 6.42,
    accorde_mlp: 7.57,
    chip_envelope_residual: 45.87,
  },
})

// Scenario A: Accorde TPU7x V2 & Pilot Progression (Pivot Trigger)
const cp1 = await writeJson('checkpoints/tpu-cp1-gemm-pilot.json', { stage: 'tpu7x-gemm-fusion-pilot', split: '8/4' })
const cp2 = await writeJson('checkpoints/tpu-cp2-non-gemm-pilot.json', { stage: 'tpu7x-non-gemm-pilot', split: '30/18' })
const cp3 = await writeJson('checkpoints/tpu-cp3-v2-full.json', { stage: 'tpu7x-v2-full-holdout', split: '904/226' })

const tpuSeries = [
  {
    kind: 'baseline_comparison.v1',
    checkpoint: cp1,
    methodology: tpuMethodology,
    evidence: [tpuEvidence],
    metric_name: 'heldout_mape_pct',
    direction: 'lower_is_better',
    baseline_id: 'static_ridge',
    baseline_value: 4.79,
    methodology_value: 13.97,
    comparable_split: true,
    leakage_free: true,
  },
  {
    kind: 'baseline_comparison.v1',
    checkpoint: cp2,
    methodology: tpuMethodology,
    evidence: [tpuEvidence],
    metric_name: 'heldout_mape_pct',
    direction: 'lower_is_better',
    baseline_id: 'static_ridge',
    baseline_value: 6.78,
    methodology_value: 15.85,
    comparable_split: true,
    leakage_free: true,
  },
  {
    kind: 'baseline_comparison.v1',
    checkpoint: cp3,
    methodology: tpuMethodology,
    evidence: [tpuEvidence],
    metric_name: 'heldout_mape_pct',
    direction: 'lower_is_better',
    baseline_id: 'static_extra_trees',
    baseline_value: 4.16,
    methodology_value: 45.87,
    comparable_split: true,
    leakage_free: true,
  },
]

const pivotPolicy = {
  kind: 'methodology_pivot_policy.v1',
  min_consecutive_checkpoints: 2,
  min_absolute_gap: 5,
  min_relative_ratio: 2,
  require_same_baseline: false,
}

const tpuAfterCp1 = evaluateMethodologyPivot(tpuSeries.slice(0, 1), pivotPolicy)
assert.equal(tpuAfterCp1.status, 'continue_inner_loop')
assert.equal(tpuAfterCp1.consecutive_dominated_checkpoints, 1)
assert.equal(tpuAfterCp1.recommend_outer_loop_review, false)
assert.equal(tpuAfterCp1.execution_authority, false)

const tpuAfterCp2 = evaluateMethodologyPivot(tpuSeries.slice(0, 2), pivotPolicy)
assert.equal(tpuAfterCp2.status, 'recommend_outer_loop_pivot')
assert.equal(tpuAfterCp2.consecutive_dominated_checkpoints, 2)
assert.equal(tpuAfterCp2.recommend_outer_loop_review, true)
assert.equal(tpuAfterCp2.recommended_action, 'open_outer_loop_review_with_clean_slate_fork')
assert.equal(tpuAfterCp2.execution_authority, false)

const tpuAfterCp3 = evaluateMethodologyPivot(tpuSeries, pivotPolicy)
assert.equal(tpuAfterCp3.status, 'recommend_outer_loop_pivot')
assert.equal(tpuAfterCp3.consecutive_dominated_checkpoints, 3)
assert.equal(tpuAfterCp3.recommend_outer_loop_review, true)
assert.equal(tpuAfterCp3.recommended_action, 'open_outer_loop_review_with_clean_slate_fork')
assert.ok(Math.abs(tpuAfterCp3.latest_gap.absolute_gap - 41.71) < 1e-9)
assert.ok(Math.abs((tpuAfterCp3.latest_gap.relative_ratio ?? 0) - (45.87 / 4.16)) < 1e-9)
assert.equal(tpuAfterCp3.execution_authority, false)

const frozenCp2 = await freezePivotAssessment(artifacts, prefix, tpuAfterCp2)
const frozenCp3 = await freezePivotAssessment(artifacts, prefix, tpuAfterCp3)
assert.ok(frozenCp2.uri.startsWith(`${prefix}/pivots/`))
assert.ok(frozenCp3.uri.startsWith(`${prefix}/pivots/`))

// Scenario B: Accorde H100 M12-Inclusive 529-Row No-Regression Control (Zero False-Positive Pivot)
const h100Methodology = await writeJson('h100-m12-methodology.json', {
  route: 'm12_inclusive_direct_seconds',
  source: 'accorde/dataset/m12-inclusive-latency-h100-v1/validation/canonical_no_regression.json',
})
const h100Evidence = await writeJson('h100-m12-evidence.json', {
  identity_count: 529,
  m12_inclusive: { mape_pct: 5.57695422825293, mdape_pct: 4.033465969921791 },
  old_canonical_only: { mape_pct: 7.295765446827161, mdape_pct: 5.070219165770717 },
})
const h100Cp1 = await writeJson('checkpoints/h100-cp1-canonical-529.json', { stage: 'canonical_no_regression_mape', rows: 529 })
const h100Cp2 = await writeJson('checkpoints/h100-cp2-canonical-529-audit.json', { stage: 'canonical_no_regression_mdape', rows: 529 })

const h100MapeControl = evaluateMethodologyPivot(
  [{
    kind: 'baseline_comparison.v1',
    checkpoint: h100Cp1,
    methodology: h100Methodology,
    evidence: [h100Evidence],
    metric_name: 'mape_pct',
    direction: 'lower_is_better',
    baseline_id: 'old_canonical_only',
    baseline_value: 7.295765446827161,
    methodology_value: 5.57695422825293,
    comparable_split: true,
    leakage_free: true,
  }],
  { kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 1, min_absolute_gap: 1, min_relative_ratio: 1.2 },
)
assert.equal(h100MapeControl.status, 'continue_inner_loop')
assert.equal(h100MapeControl.consecutive_dominated_checkpoints, 0)
assert.equal(h100MapeControl.recommend_outer_loop_review, false)

const h100MdapeControl = evaluateMethodologyPivot(
  [{
    kind: 'baseline_comparison.v1',
    checkpoint: h100Cp2,
    methodology: h100Methodology,
    evidence: [h100Evidence],
    metric_name: 'mdape_pct',
    direction: 'lower_is_better',
    baseline_id: 'old_canonical_only',
    baseline_value: 5.070219165770717,
    methodology_value: 4.033465969921791,
    comparable_split: true,
    leakage_free: true,
  }],
  { kind: 'methodology_pivot_policy.v1', min_consecutive_checkpoints: 1, min_absolute_gap: 0.5, min_relative_ratio: 1.2 },
)
assert.equal(h100MdapeControl.status, 'continue_inner_loop')
assert.equal(h100MdapeControl.consecutive_dominated_checkpoints, 0)
assert.equal(h100MdapeControl.recommend_outer_loop_review, false)

// Scenario C: Accorde A2A3 Cost-Model vs Silicon Label Incomparability Control (Fail-Closed Ineligible)
const a2a3Cp = await writeJson('checkpoints/a2a3-pto-vs-silicon.json', { stage: 'a2a3_cost_model_vs_silicon' })
const a2a3Ineligible = evaluateMethodologyPivot(
  [{
    kind: 'baseline_comparison.v1',
    checkpoint: a2a3Cp,
    methodology: tpuMethodology,
    evidence: [tpuEvidence],
    metric_name: 'heldout_mape_pct',
    direction: 'lower_is_better',
    baseline_id: 'a2a3_pto_costmodel',
    baseline_value: 2.92,
    methodology_value: 45.87,
    comparable_split: false,
    leakage_free: true,
  }],
  pivotPolicy,
)
assert.equal(a2a3Ineligible.status, 'ineligible')
assert.equal(a2a3Ineligible.recommend_outer_loop_review, false)
assert.equal(a2a3Ineligible.recommended_action, 'fix_comparison_validity')
assert.deepEqual(a2a3Ineligible.ineligible_checkpoints, [a2a3Cp])
assert.equal(a2a3Ineligible.execution_authority, false)

// Scenario D: Accorde Multi-Checkpoint Lesson Accumulation (10 real lessons from Accorde & Amora)
const lessonSpecs = [
  ['h100-canonical-shape', 'supported', 'supported_inference', 'H100 canonical held-out-shape MdAPE reached 4.54% (5.81% held-out-regime) after semantic alignment and bounded residual learning.'],
  ['h100-joint-graph-edge', 'supported', 'supported_inference', 'H100 joint graph-edge model reached 1.9899% MdAPE and 4.8765% p95 APE across 16 untouched compound cases (8/8 families, CUDA Graph protocol).'],
  ['h100-m12-529-no-regression', 'supported', 'supported_inference', 'H100 M12-inclusive direct-seconds model improved 529-row canonical validation from 7.30% to 5.58% MAPE (MdAPE 5.07% to 4.03%).'],
  ['m12-unseen-kernel-95pct', 'negative', 'observation', 'Canonical fixed-cycle features yielded 3.84% MdAPE on canonical held-out shapes but 95.91% MdAPE on seven unseen measured M12 points.'],
  ['family-onboarding-72-99pct', 'negative', 'observation', 'Family onboarding experiments hit residual clipping constraints and remained at 72-99% MdAPE even with full target labels.'],
  ['deterministic-stall-93pct', 'negative', 'observation', 'All-corner 14-contract deterministic execution scheduler gave 93.25% median latency error and 27.24% dominant stall cause agreement.'],
  ['ncu-auxiliary-0of8', 'negative', 'observation', 'Component-local NCU auxiliary objective passed 0/8 families (grouped objective reached 7/8 but failed magnitude gate).'],
  ['target-fitted-v100-a2a3', 'superseded', 'limitation', 'Earlier pooled V100/H100/A2A3 2.92%/4.46% results relied on target-fitted baseline constants and A2A3 PTO cost-model labels rather than held-out silicon.'],
  ['old-canonical-only-730pct', 'superseded', 'observation', 'Previous canonical-only baseline produced 7.30% MAPE and 19.78% p95 APE on the 529-row H100 direct-seconds slice, superseded by m12_inclusive.'],
  ['tpu7x-envelope-45pct', 'unresolved', 'limitation', 'TPU7x chip-envelope residual reached 45.87% MAPE vs Static Extra Trees 4.16% MAPE; no true zero-shot cross-chip holdout has succeeded yet.'],
]

const lessonRefs = []
for (const [id, status, classification, finding] of lessonSpecs) {
  lessonRefs.push(await writeJson(`lessons/${id}.json`, {
    kind: 'scientific_lesson.v1',
    id,
    status,
    classification,
    finding,
    tested_scope: 'Accorde / Amora reported evaluation slices',
    uncertainty: 'Replayed from retained project scorecards; not a fresh GPU run',
    support: [tpuEvidence, h100Evidence],
    invalidation_conditions: ['Different hardware target, software stack, or timing endpoint'],
    supersedes: [],
    applicable_decisions: ['Select inner-loop follow-up or escalate to outer-loop representation fork'],
  }))
}

const evidenceIndex = ScientificEvidenceIndexSchema.parse({
  kind: 'scientific_evidence_index.v1',
  revision: 'accorde-replay-r1',
  previous_index: null,
  original_request: originalRequest,
  methodology: tpuMethodology,
  lessons: lessonRefs,
  evidence: [
    { reference: tpuEvidence, purpose: 'TPU7x V2 and pilot scorecard', access: 'released', delivery: 'model_readable' },
    { reference: h100Evidence, purpose: 'H100 M12-inclusive 529-row no-regression scorecard', access: 'released', delivery: 'model_readable' },
  ],
})
const indexRef = await writeJson('indices/accorde-replay-r1.json', evidenceIndex)
const envelopeRef = await writeJson('capabilities.json', ScientificCapabilityEnvelopeSchema.parse({
  kind: 'scientific_capability_envelope.v1',
  methodology: tpuMethodology,
  capabilities: [
    {
      id: 'eval_static_baseline',
      operation: 'evaluate_static_baseline',
      question: 'Does a simple static baseline beat the current physical residual route?',
      observable: 'Held-out MAPE on matched canonical program splits',
      prerequisites: [],
    },
    {
      id: 'audit_canonical_slice',
      operation: 'audit_canonical_slice',
      question: 'Does the M12-inclusive model regress on canonical identities?',
      observable: '529-row direct seconds MAPE/MdAPE',
      prerequisites: [],
    },
  ],
}))

const unlimitedHandoff = new ScientificHandoff({
  artifacts: artifacts.withReadPrefixes(['local_artifacts/autoresearch/dsh/']),
  artifactPrefix: prefix,
  evidenceIndex: indexRef,
  capabilityEnvelope: envelopeRef,
  maxContextBytes: 512 * 1024,
  maxIndexHistory: 16,
  assertActiveAuthority: async () => {},
})

const legacyFull = await unlimitedHandoff.context()
const activeFull = await unlimitedHandoff.activeContext({
  kind: 'active_context_policy.v1',
  mode: 'full',
  rationale: 'Measure full active context baseline across 10 Accorde lessons',
})
const activeCurated = await unlimitedHandoff.activeContext({
  kind: 'active_context_policy.v1',
  mode: 'curated',
  include_statuses: ['supported', 'unresolved'],
  rationale: 'Retain verified positive findings and open limitations while withholding negative/superseded anchors',
})
const activeCleanSlate = await unlimitedHandoff.activeContext({
  kind: 'active_context_policy.v1',
  mode: 'clean_slate',
  rationale: 'Reset author context for unbiased representation fork after pivot trigger',
})

const bytesLegacyFull = Buffer.byteLength(canonicalJson(legacyFull))
const bytesActiveFull = Buffer.byteLength(canonicalJson(activeFull))
const bytesCurated = Buffer.byteLength(canonicalJson(activeCurated))
const bytesCleanSlate = Buffer.byteLength(canonicalJson(activeCleanSlate))

assert.equal(activeCurated.active_lessons.length, 4)
assert.equal(activeCurated.withheld_lessons.length, 6)
assert.equal(activeCurated.audit_summary.total_lessons, 10)
assert.equal(activeCleanSlate.active_lessons.length, 0)
assert.equal(activeCleanSlate.withheld_lessons.length, 10)
assert.equal(activeCleanSlate.audit_summary.total_lessons, 10)

// Enforce a tight active context budget where legacy context() overflows, while curated & clean_slate succeed
const tightBudget = bytesCurated + 128
assert.ok(tightBudget < bytesLegacyFull)
const boundedHandoff = new ScientificHandoff({
  artifacts: artifacts.withReadPrefixes(['local_artifacts/autoresearch/dsh/']),
  artifactPrefix: prefix,
  evidenceIndex: indexRef,
  capabilityEnvelope: envelopeRef,
  maxContextBytes: tightBudget,
  maxIndexHistory: 16,
  assertActiveAuthority: async () => {},
})

let legacyOverflowThrown = false
try {
  await boundedHandoff.context()
} catch (error) {
  legacyOverflowThrown = error instanceof Error && error.message.includes('exceeds declared input bound')
}
assert.equal(legacyOverflowThrown, true)

const boundedCurated = await boundedHandoff.activeContext({
  kind: 'active_context_policy.v1',
  mode: 'curated',
  include_statuses: ['supported', 'unresolved'],
  rationale: 'Operate safely within tight context budget',
})
const boundedClean = await boundedHandoff.activeContext({
  kind: 'active_context_policy.v1',
  mode: 'clean_slate',
  rationale: 'Clean-slate representation fork within tight context budget',
})
assert.equal(boundedCurated.active_lessons.length, 4)
assert.equal(boundedClean.active_lessons.length, 0)

const disc = await boundedHandoff.discovery()
assert.equal(disc.lesson_catalog.total_lessons, 10)
const recoveredNegative = await boundedHandoff.readContext(lessonRefs[3])
assert.match(recoveredNegative.text, /95\.91% MdAPE/)

const pctSaved = bytes => Number((((bytesLegacyFull - bytes) / bytesLegacyFull) * 100).toFixed(2))
console.log(JSON.stringify({
  status: 'passed',
  root: join(root, prefix),
  scenario_a_tpu7x_pivot: {
    after_cp1: { status: tpuAfterCp1.status, streak: tpuAfterCp1.consecutive_dominated_checkpoints, recommend_pivot: tpuAfterCp1.recommend_outer_loop_review },
    after_cp2: { status: tpuAfterCp2.status, streak: tpuAfterCp2.consecutive_dominated_checkpoints, recommend_pivot: tpuAfterCp2.recommend_outer_loop_review, frozen_sha256: frozenCp2.sha256 },
    after_cp3: { status: tpuAfterCp3.status, streak: tpuAfterCp3.consecutive_dominated_checkpoints, recommend_pivot: tpuAfterCp3.recommend_outer_loop_review, absolute_gap: tpuAfterCp3.latest_gap.absolute_gap, relative_ratio: Number((tpuAfterCp3.latest_gap.relative_ratio ?? 0).toFixed(4)), frozen_sha256: frozenCp3.sha256 },
  },
  scenario_b_h100_no_regression: {
    mape_control: { status: h100MapeControl.status, streak: h100MapeControl.consecutive_dominated_checkpoints, absolute_gap: Number(h100MapeControl.latest_gap.absolute_gap.toFixed(4)) },
    mdape_control: { status: h100MdapeControl.status, streak: h100MdapeControl.consecutive_dominated_checkpoints, absolute_gap: Number(h100MdapeControl.latest_gap.absolute_gap.toFixed(4)) },
  },
  scenario_c_a2a3_ineligible: {
    status: a2a3Ineligible.status,
    recommended_action: a2a3Ineligible.recommended_action,
    ineligible_count: a2a3Ineligible.ineligible_checkpoints.length,
  },
  scenario_d_10_lesson_archive: {
    total_lessons: 10,
    tight_budget_bytes: tightBudget,
    legacy_full_bytes: bytesLegacyFull,
    legacy_overflow_under_tight_budget: legacyOverflowThrown,
    active_full_bytes: bytesActiveFull,
    curated_bytes: bytesCurated,
    curated_reduction_pct: pctSaved(bytesCurated),
    clean_slate_bytes: bytesCleanSlate,
    clean_slate_reduction_pct: pctSaved(bytesCleanSlate),
    discovery_total_lessons: disc.lesson_catalog.total_lessons,
  },
}, null, 2))
