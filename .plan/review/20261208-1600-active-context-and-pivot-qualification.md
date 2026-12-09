# Active context decoupling and pivot guard qualification

Evaluated on 2026-12-08 on branch `feat/active-context-and-pivot-guard` (`helpers/`, Node `v22.22.2`, `pnpm 11.7.0`).

## Summary of verification scope

Three complementary verification layers were executed after implementing `ScientificHandoff.activeContext` (`helpers/src/steering.ts`) and `evaluateMethodologyPivot` / `freezePivotAssessment` (`helpers/src/pivot.ts`):

- **Existing `dsh-research` native qualification and synthetic CPU smoke suites:** verifies zero regression across existing DSH production and synthetic workflows (`steering-qualification.mjs`, `m1:smoke`–`m6:smoke`, `scientific-handoff.test.ts`, and `helpers/tests/*.test.ts`).
- **Accorde & Amora scorecard replay (`helpers/examples/production/accorde-rsi-replay.mjs`):** replays published scorecards from the Accorde and Amora repositories through the real `ProjectArtifacts`, `ScientificHandoff`, and `pivot` TypeScript implementations. This is a deterministic CPU artifact replay over published scorecards.
- **Prospective paired A/B pilots (outside-repo harness):** evaluates original `ScientificHandoff.context()` under an inner-loop contract vs `ScientificHandoff.activeContext()` + `evaluateMethodologyPivot()` on held-out latency/OPC prediction splits across two regimes: Pilot v1 on H100 M12 within-contract splits, and Pilot v2 on V100 cross-kernel zero-shot splits under a strict `10,500 B` context-budget gate.

## Built-in `dsh-research` checks and smoke runs

| Check | Command | Result | Notes |
|---|---|---|---|
| TypeScript build | `pnpm --config.verify-deps-before-run=false run build` | Exit `0` | Built `dist/` and copied qualification lock cleanly |
| Typecheck | `pnpm --config.verify-deps-before-run=false run typecheck` | Exit `0` | `tsc -p tsconfig.check.json` after `build` |
| Targeted steering & pivot tests | `node --import tsx --test tests/scientific-handoff.test.ts tests/active-context-and-pivot.test.ts` | `17/17` pass (`0` fail) | `10` existing `scientific-handoff` tests + `7` new `activeContext` / `pivot` tests |
| Full helper test suite | `pnpm --config.verify-deps-before-run=false test` | `225/246` pass (`21` fail) | `0` regressions (`218` baseline + `7` new pass). Same `21` pre-existing failures as unmodified `main` (`a2ec509`): `20` in `settled-science-retry.test.ts` (`ENOENT` on `/Users/bytedance/wk/accorde/...`) and `1` in `gpu.test.ts:37` |
| Production steering qualification | `node examples/production/steering-qualification.mjs /private/tmp/...` | Exit `0` (`passed: 11`) | Exercises `NativeProductionResearch`, `TokenMeter`, `ToolResultPruner`, `ScientificHandoff`, `research_status`, `research_decision`, `research_propose`, `research_review`, `research_run`, and settlement (requires resolved `/private/tmp/...` root on macOS because `/tmp` symlinks to `/private/tmp`) |
| M1 smoke | `pnpm --config.verify-deps-before-run=false run m1:smoke /tmp/...` | Exit `0` (`status: "passed"`) | `0` external provider calls; `0.088s` wall |
| M2 smoke | `pnpm --config.verify-deps-before-run=false run m2:smoke /tmp/...` | Exit `0` (`status: "passed"`) | `11` cases, `6` synthetic admitted attempts |
| M3 smoke | `pnpm --config.verify-deps-before-run=false run m3:smoke /tmp/...` | Exit `0` (`status: "passed"`) | `8` cases, `2` attempts, `3` reviews |
| M4 smoke | `pnpm --config.verify-deps-before-run=false run m4:smoke /tmp/...` | Exit `0` (`status: "passed"`) | `2` fixtures, `1` evaluator dispatch |
| M6 smoke | `pnpm --config.verify-deps-before-run=false run m6:smoke /tmp/...` | Exit `0` (`continuity: "passed"`) | `stale_rollback: "refused"`, `78` files |

## Accorde and Amora scorecard replay (`accorde-rsi-replay.mjs`)

Executed via `node examples/production/accorde-rsi-replay.mjs <disposable-dir>` (exit `0`, `status: "passed"`).

### TPU7x V2 and pilot progression (`hotneutron/amora@d4e1bc7e`)

Source scorecard: `.plan/trackers/20261124-1557-portable-v2-tpu-latency-accorde.md` (`904` train / `226` test full V2 split; policy `min_consecutive_checkpoints: 2`, `min_absolute_gap: 5`, `min_relative_ratio: 2`, `require_same_baseline: false`).

| Checkpoint | Simpler baseline (`MAPE %`) | `chip_envelope_residual` (`MAPE %`) | `evaluateMethodologyPivot` verdict | Streak |
|---|---:|---:|---|---:|
| CP1: TPU7x GEMM fusion pilot (`8/4`) | `static_ridge`: `4.79` | `13.97` | `continue_inner_loop` (`recommend_outer_loop_review: false`) | `1` |
| CP2: TPU7x non-GEMM pilot (`30/18`) | `static_ridge`: `6.78` | `15.85` | `recommend_outer_loop_pivot` (`open_outer_loop_review_with_clean_slate_fork`) | `2` |
| CP3: TPU7x full V2 holdout (`904/226`) | `static_extra_trees`: `4.16` | `45.87` | `recommend_outer_loop_pivot` (`absolute_gap: 41.71`, `relative_ratio: 11.0264`) | `3` |

Both CP2 and CP3 pivot assessments persisted via `freezePivotAssessment` with `execution_authority: false` (SHA-256 `a2bbd9c821fd243d50712ae9c4b2c3975826a137e087e4a947660263d277af70` and `25d157609c399f52f905513d062c0101db75958a599cd16bf7fc7f08eac5251d`).

### H100 M12-inclusive 529-row no-regression control (`accorde/dataset/m12-inclusive-latency-h100-v1`)

Source scorecard: `validation/canonical_no_regression.json` (`529` matched identities).

| Metric | `old_canonical_only` | `m12_inclusive` | Verdict |
|---|---:|---:|---|
| `mape_pct` | `7.2958%` | `5.5770%` | `continue_inner_loop` (streak `0`, gap `-1.7188`, no false-positive pivot) |
| `mdape_pct` | `5.0702%` | `4.0335%` | `continue_inner_loop` (streak `0`, gap `-1.0368`, no false-positive pivot) |

### A2A3 cost-model vs silicon incomparability control

Evaluating a comparison with `comparable_split: false` (modeling A2A3 PTO analytical cost-model labels against measured silicon labels) fails closed with `status: "ineligible"`, `recommend_outer_loop_review: false`, and `recommended_action: "fix_comparison_validity"`.

### Accorde 10-lesson archive: audit ledger vs active author context

Populated `ScientificEvidenceIndexSchema` with 10 lessons transcribed from Accorde and Amora reports (`3` `supported`, `4` `negative`, `2` `superseded`, `1` `unresolved`) and measured canonical JSON sizes alongside a `10,534 B` context budget:

| Context mode | Active lessons | Withheld lessons | Canonical JSON bytes | Reduction vs legacy `context()` | Under `10,534 B` budget |
|---|---:|---:|---:|---:|---|
| Legacy `context()` | `10` | `0` | `17,703` | `—` | Fails (`exceeds declared input bound`) |
| `activeContext('full')` | `10` | `0` | `15,048` | `15.00%` | Not tested separately |
| `activeContext('curated')` (`supported` + `unresolved`) | `4` | `6` | `10,406` | `41.22%` | Passes |
| `activeContext('clean_slate')` | `0` | `10` | `6,764` | `61.79%` | Passes |

Under the `10,534 B` budget, `discovery()` still reports `total_lessons: 10` and `readContext()` retrieves the withheld `95.91% MdAPE` M12 negative lesson byte-for-byte.

## Prospective paired A/B pilots (outside-repo harness)

### Pilot v1: H100 M12 within-contract interpolation (`n = 2` pairs)

Evaluated using `DeepSeek-V4.1-Flash` (`model_reasoning_effort=low`, `rounds=3`, `timeout=240s`) on `accorde/dataset/m12-inclusive-latency-h100-v1/validation/fresh_audit_final_rows.csv` (`192` rows = `6` contracts × `32`; `108` train / `36` dev / `48` blind sealed test per pair, stripped of `predicted_seconds` and `absolute_relative_error`):

| Pair | Arm | Selected Round | Best Dev MdAPE (%) | Sealed MdAPE (%) | Sealed MAPE (%) | Sealed p95 APE (%) | R1 Context Bytes | Timeouts (of 3) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| pair_0 | `_ref: roofline_initial_` | 0 | 87.2039 | 91.1446 | 84.1219 | 96.6941 | — | — |
| pair_0 | `_ref: static_tree_baseline_` | — | 4.9810 | 4.1620 | 8.5111 | 19.4746 | — | — |
| pair_0 | `original_dsh` | 2 | 3.3997 | 2.8270 | 6.7340 | 21.6002 | 11,846 | 1 (`r3`) |
| pair_0 | `upgraded_dsh` | 1 | 3.4328 | 4.2941 | 7.6705 | 26.4869 | 5,195 (`-56.1%`) | 2 (`r2`, `r3`) |
| pair_1 | `_ref: roofline_initial_` | 0 | 89.8246 | 88.3088 | 83.5158 | 96.8967 | — | — |
| pair_1 | `_ref: static_tree_baseline_` | — | 4.2146 | 5.2775 | 10.3436 | 43.7416 | — | — |
| pair_1 | `original_dsh` | 3 | 2.8337 | 3.0670 | 4.7052 | 13.4552 | 11,847 | 0 |
| pair_1 | `upgraded_dsh` | 2 | 3.1291 | 2.9847 | 4.9844 | 14.9695 | 5,195 (`-56.1%`) | 1 (`r3`) |

Interpretation: accuracy differences in Pilot v1 are null/inconclusive because (a) with all `6` contracts represented in `train`, per-contract power-law calibration inside the inner roofline family already reaches ~3% MdAPE, and (b) `4/12` model calls timed out at `240s` (`3/4` in `upgraded_dsh`), reducing effective rounds. Round-1 context size still decreased `-56.1%` (`11,846 B` → `5,195 B`).

### Pilot v2: V100 cross-kernel zero-shot transfer and strict `10,500 B` budget (`n = 2` pairs)

Evaluated using `gpt-6.1-terra` (`model_reasoning_effort=low`, `rounds=3`, `timeout=120s`, `0/12` timeouts) on real V100 measurements from `accorde/reports/ppp_ir_mlp/v100_full_v1/archconfig_primary_details_from_shape_dataset.csv` filtered strictly to `baseline == analytical_primary_overlap_opc` (`2,222` unique rows across `8` kernels). All `6` post-execution/leakage columns (`abs_log_error`, `ratio`, `clipped`, `measured_cycles`, `baseline`, `fixture_path`) were stripped, retaining only `41` pre-execution observable columns plus target `ground_truth_opc`.

- **Disjoint splits:** `pair_0` trains on `6` kernels (`1,666` rows), validates on unseen `gelu` (`278` rows), and evaluates once on blind sealed `aligned_gemm_fp16` (`278` rows); `pair_1` trains on `6` kernels (`1,667` rows), validates on unseen `rmsnorm_gemm_fp16` (`277` rows), and evaluates once on blind sealed `gelu_gemm_fp16` (`278` rows).
- **Strict budget gate:** live `ScientificHandoff` instances enforced `maxContextBytes = 10,500 B`. For accuracy comparability, overflowed `original_dsh` rounds recorded `OVERFLOW` and were then delivered uncapped so both arms completed all `3` candidate rounds.

| Pair | Arm | Selected Round | Best Dev MdAPE (%) | Sealed MdAPE (%) | Sealed MAPE (%) | Sealed p95 APE (%) | R1 Context (10.5 KB Gate) | Total Tokens |
|---|---|---:|---:|---:|---:|---:|---|---:|
| pair_0 | `_ref: analytical_initial_` | 0 | 66.7520 | 68.6698 | 153.3104 | 555.3145 | — | — |
| pair_0 | `_ref: static_tree_baseline_` | — | 30.7162 | 13.2313 | 22.2618 | 87.0929 | — | — |
| pair_0 | `original_dsh` | 0 | 66.7520 | 68.6698 | 153.3104 | 555.3145 | `12,657 B` (`OVERFLOW`) | 103,905 |
| pair_0 | `upgraded_dsh` | 2 | 48.6065 | 6.2565 | 13.5312 | 46.4336 | `5,393 B` (`PASS`, `-57.4%`) | 95,703 (`-7.9%`) |
| pair_1 | `_ref: analytical_initial_` | 0 | 71.6055 | 37.3919 | 114.1069 | 463.7848 | — | — |
| pair_1 | `_ref: static_tree_baseline_` | — | 16.2375 | 25.1027 | 26.7057 | 47.9012 | — | — |
| pair_1 | `original_dsh` | 1 | 22.8091 | 96.5261 | 94.6880 | 97.7409 | `12,800 B` (`OVERFLOW`) | 103,402 |
| pair_1 | `upgraded_dsh` | 2 | 23.4957 | 39.4446 | 43.8826 | 69.5432 | `5,403 B` (`PASS`, `-57.8%`) | 96,818 (`-6.4%`) |

Paired sealed deltas (`upgraded_dsh` minus `original_dsh`) and context-gate tallies:
- `pair_0` (`aligned_gemm_fp16`): `-62.4133` pts MdAPE, `-139.7792` pts MAPE, `-508.8809` pts p95 APE, `-7,264 B` R1 context.
- `pair_1` (`gelu_gemm_fp16`): `-57.0815` pts MdAPE, `-50.8054` pts MAPE, `-28.1977` pts p95 APE, `-7,397 B` R1 context.
- Strict `10,500 B` context gate across all `6` rounds (`2` pairs × `3` rounds): `original_dsh` `0/6 PASS` (`12,657 B`–`16,422 B`), `upgraded_dsh` `6/6 PASS` (`5,393 B`–`9,565 B`), with `evaluateMethodologyPivot` firing `recommend_outer_loop_pivot` in all `6/6` `upgraded_dsh` rounds.

Caveats: (1) `n = 2` is an exploratory paired pilot rather than a powered significance test; (2) in `pair_0`, `upgraded_dsh` round 2 computed unsupervised batch medians of the observable `eval_rows` features to weight training kernels (zero target leakage, but batch-dependent); (3) in `pair_1`, `upgraded_dsh` round 2 (`39.44%` MdAPE) beat `original_dsh` (`96.53%`) by `57.08` pts yet still trailed the static `HistGradientBoostingRegressor` baseline (`25.10%` MdAPE).

## Revision History

| Revision | Timestamp | Change |
|---|---|---|
| r1 | 2026-12-08 | Recorded built-in `dsh-research` smoke/qualification runs and the `accorde-rsi-replay.mjs` verification over Accorde and Amora scorecards. |
| r2 | 2026-12-08 | Added Pilot v1 (H100 M12 within-contract) and Pilot v2 (V100 cross-kernel + 10.5 KB strict budget) prospective paired A/B results and boundaries. |
