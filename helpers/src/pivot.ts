import { z } from 'zod'
import { ByteRef, Id } from './records.js'
import type { ArtifactReference } from './records.js'
import { ProjectArtifacts } from './manifest.js'
import { canonicalJson, sha256 } from './bindings.js'
import { equalIdentity } from './admission.js'

export const BaselineComparisonSchema = z.strictObject({
  kind: z.literal('baseline_comparison.v1'),
  checkpoint: ByteRef,
  methodology: ByteRef,
  evidence: z.array(ByteRef).min(1),
  metric_name: Id,
  direction: z.enum(['lower_is_better', 'higher_is_better']),
  baseline_id: Id,
  baseline_value: z.number().finite(),
  methodology_value: z.number().finite(),
  comparable_split: z.boolean(),
  leakage_free: z.boolean(),
})
export type BaselineComparison = z.infer<typeof BaselineComparisonSchema>

export const PivotPolicySchema = z.strictObject({
  kind: z.literal('methodology_pivot_policy.v1'),
  min_consecutive_checkpoints: z.number().int().min(1),
  min_absolute_gap: z.number().finite().nonnegative().default(0),
  min_relative_ratio: z.number().finite().gt(1).nullable().default(null),
  require_same_baseline: z.boolean().default(false),
}).superRefine((value, ctx) => {
  if (value.min_absolute_gap === 0 && value.min_relative_ratio === null)
    ctx.addIssue({ code: 'custom', message: 'Pivot policy requires a positive absolute gap or relative dominance ratio' })
})
export type PivotPolicy = z.infer<typeof PivotPolicySchema>

export const MethodologyPivotAssessmentSchema = z.strictObject({
  kind: z.literal('methodology_pivot_assessment.v1'),
  methodology: ByteRef,
  metric_name: Id,
  direction: z.enum(['lower_is_better', 'higher_is_better']),
  policy: PivotPolicySchema,
  status: z.enum(['continue_inner_loop', 'recommend_outer_loop_pivot', 'ineligible']),
  recommend_outer_loop_review: z.boolean(),
  recommended_action: z.enum(['continue_inner_loop', 'open_outer_loop_review_with_clean_slate_fork', 'fix_comparison_validity']),
  evaluated_checkpoints: z.number().int().min(1),
  consecutive_dominated_checkpoints: z.number().int().nonnegative(),
  dominant_checkpoints: z.array(ByteRef),
  ineligible_checkpoints: z.array(ByteRef),
  latest_gap: z.strictObject({
    baseline_id: Id,
    absolute_gap: z.number().finite(),
    relative_ratio: z.number().finite().nullable(),
  }),
  rationale: Id,
  execution_authority: z.literal(false),
})
export type MethodologyPivotAssessment = z.infer<typeof MethodologyPivotAssessmentSchema>

function computeGap(row: BaselineComparison): { absolute_gap: number; relative_ratio: number | null } {
  if (row.direction === 'lower_is_better') {
    const absolute_gap = row.methodology_value - row.baseline_value
    const relative_ratio = row.baseline_value > 0 && row.methodology_value >= 0
      ? row.methodology_value / row.baseline_value
      : null
    return { absolute_gap, relative_ratio }
  }
  const absolute_gap = row.baseline_value - row.methodology_value
  const relative_ratio = row.methodology_value > 0 && row.baseline_value >= 0
    ? row.baseline_value / row.methodology_value
    : null
  return { absolute_gap, relative_ratio }
}

function isDominated(row: BaselineComparison, policy: PivotPolicy): boolean {
  const { absolute_gap, relative_ratio } = computeGap(row)
  if (policy.min_absolute_gap > 0 && absolute_gap < policy.min_absolute_gap) return false
  if (policy.min_absolute_gap === 0 && absolute_gap <= 0) return false
  if (policy.min_relative_ratio !== null && (relative_ratio === null || relative_ratio < policy.min_relative_ratio))
    return false
  return true
}

/** Deterministic outer-loop escalation check when a comparable, leakage-free simpler baseline dominates the current methodology. */
export function evaluateMethodologyPivot(
  comparisonsInput: readonly unknown[],
  policyInput: unknown,
): MethodologyPivotAssessment {
  const policy = PivotPolicySchema.parse(policyInput)
  if (comparisonsInput.length === 0)
    throw new Error('At least one baseline comparison is required')
  const comparisons = comparisonsInput.map(item => BaselineComparisonSchema.parse(item))
  const seenCheckpoints = new Set<string>()
  const first = comparisons[0]!
  for (const row of comparisons) {
    if (seenCheckpoints.has(row.checkpoint.sha256))
      throw new Error('Duplicate checkpoint in baseline comparison series')
    seenCheckpoints.add(row.checkpoint.sha256)
    if (!equalIdentity(row.methodology, first.methodology) || row.metric_name !== first.metric_name || row.direction !== first.direction)
      throw new Error('Baseline comparison series must share methodology, metric and direction')
  }

  const latest = comparisons[comparisons.length - 1]!
  const latestGap = computeGap(latest)
  const latest_gap = {
    baseline_id: latest.baseline_id,
    absolute_gap: latestGap.absolute_gap,
    relative_ratio: latestGap.relative_ratio,
  }

  const ineligible_checkpoints = comparisons
    .filter(row => !row.comparable_split || !row.leakage_free)
    .map(row => row.checkpoint)
  if (ineligible_checkpoints.length > 0) {
    return MethodologyPivotAssessmentSchema.parse({
      kind: 'methodology_pivot_assessment.v1',
      methodology: first.methodology,
      metric_name: first.metric_name,
      direction: first.direction,
      policy,
      status: 'ineligible',
      recommend_outer_loop_review: false,
      recommended_action: 'fix_comparison_validity',
      evaluated_checkpoints: comparisons.length,
      consecutive_dominated_checkpoints: 0,
      dominant_checkpoints: [],
      ineligible_checkpoints,
      latest_gap,
      rationale: 'Comparison contains non-comparable splits or unverified leakage; resolve comparison validity before evaluating a pivot',
      execution_authority: false,
    })
  }

  const dominant_checkpoints: ArtifactReference[] = []
  for (let i = comparisons.length - 1; i >= 0; i--) {
    const row = comparisons[i]!
    if (policy.require_same_baseline && row.baseline_id !== latest.baseline_id) break
    if (!isDominated(row, policy)) break
    dominant_checkpoints.unshift(row.checkpoint)
  }

  const recommendPivot = dominant_checkpoints.length >= policy.min_consecutive_checkpoints
  return MethodologyPivotAssessmentSchema.parse({
    kind: 'methodology_pivot_assessment.v1',
    methodology: first.methodology,
    metric_name: first.metric_name,
    direction: first.direction,
    policy,
    status: recommendPivot ? 'recommend_outer_loop_pivot' : 'continue_inner_loop',
    recommend_outer_loop_review: recommendPivot,
    recommended_action: recommendPivot ? 'open_outer_loop_review_with_clean_slate_fork' : 'continue_inner_loop',
    evaluated_checkpoints: comparisons.length,
    consecutive_dominated_checkpoints: dominant_checkpoints.length,
    dominant_checkpoints,
    ineligible_checkpoints: [],
    latest_gap,
    rationale: recommendPivot
      ? `Comparable leakage-free baseline ${latest.baseline_id} dominated the current methodology for ${dominant_checkpoints.length} consecutive checkpoints; escalate to reviewed outer-loop representation fork`
      : `Consecutive baseline dominance (${dominant_checkpoints.length}/${policy.min_consecutive_checkpoints}) has not reached the outer-loop pivot threshold`,
    execution_authority: false,
  })
}

/** Persist a verified pivot assessment once inside project-owned artifacts without granting execution authority. */
export async function freezePivotAssessment(
  artifacts: ProjectArtifacts,
  artifactPrefix: string,
  assessmentInput: MethodologyPivotAssessment,
): Promise<ArtifactReference> {
  if (!artifactPrefix.startsWith('local_artifacts/autoresearch/dsh/') || artifactPrefix.split(/[\\/]/).includes('..'))
    throw new Error('Pivot assessment artifacts must be project-owned')
  const assessment = MethodologyPivotAssessmentSchema.parse(assessmentInput)
  await artifacts.read(assessment.methodology)
  for (const ref of [...assessment.dominant_checkpoints, ...assessment.ineligible_checkpoints])
    await artifacts.read(ref)
  const bytes = Buffer.from(canonicalJson(assessment))
  return artifacts.writeOnce(`${artifactPrefix}/pivots/${sha256(bytes)}.json`, bytes)
}
