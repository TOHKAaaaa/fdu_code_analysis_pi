---
name: architecture-review-audit
description: Independently audit an architecture review report against its structured protocol JSON and fixed-SHA Git source. Use when the user asks to audit, verify, or grade an architecture review report before accepting conclusions or recording experiment results.
---

# Architecture Review Audit

Act as an adversarial test gate for an existing architecture review report. Do not rewrite the narrative from scratch; evaluate whether every claim in the report is strictly backed by the review JSON envelope and Layer-1 source evidence.

Core discipline: **When uncertain, downgrade.** An audit may veto acceptance.

## Required Inputs

1. The architecture review report (Markdown text or file path).
2. The corresponding `review` JSON envelope (or `review_id` with access to `get_architecture_finding`).
3. Repository root (for optional Layer-1 spot checks at exact `base_sha` and `head_sha`).

## Step 1: Deterministic Report Lint

When the adapter CLI is available locally, run its deterministic report lint first:

```sh
node --experimental-strip-types --no-warnings tools/architecture-review-cli/cli.ts lint-report <report.md> <review.json>
```

Any `error` from `lint-report` is an automatic blocking finding:
- `FABRICATED_FINDING_ID`: report cites an `F-...` ID absent from `review.findings`.
- `MISSING_MATERIAL_FINDING`: report omits a `rule_violation` or `unknown` finding.
- `MISSING_COMMIT_SCOPE`: report fails to cite `base_sha` and `head_sha`.
- `UNDISCLOSED_PARTIAL_OUTCOME`: `outcome === "partial"` is hidden.
- `UNJUSTIFIED_NO_RISK_CLAIM`: claims "no architecture risks" instead of "no findings in the reported scope".
- `UNCALIBRATED_PROBABILITY_CLAIM`: treats `confidence_score` as probability.
- `COCHANGE_CONFLATED_WITH_DEPENDENCY`: equates `co-change` to call/dependency.
- `RISK_CANDIDATE_PROMOTED_TO_VIOLATION`: describes a `risk_candidate` as confirmed violation.

## Step 2: Semantic & Provenance Audit

Verify manually against the review envelope and (for contested claims) Layer-1 Git source:

1. **Classification discipline**:
   - Every `rule_violation` cites an applicable `rule_id`, `rule_digest`, and has no active waiver.
   - No `may`-call or static impact path is portrayed as guaranteed runtime failure.
   - No `not_observed` history claim is stated when history coverage is incomplete or `cutoffEnforced` is false.
2. **Backend pitfall check**: Check `../architecture-review/references/backend-pitfalls.md` — ensure `IMPLEMENTS` subtype, synthetic entities, rename ambiguity, clone derivation, and co-change hub noise were not misread.
3. **Spot Layer-1 check**: For top `rule_violation` claims, verify at least one source location at `head_sha` via read-only `git show <head_sha>:<path>`.

## Verdict Criteria

Output exactly one top-level verdict:

- **`ACCEPT`**: Deterministic lint passes, all material findings and coverage gaps are accurately represented, facts and inferences are separated, and spot Layer-1 checks hold.
- **`REVISE`**: Evidence exists in the review envelope, but wording, citations, or coverage disclosures must be corrected and re-audited.
- **`DOWNGRADE`**: Claims overreach the available evidence (e.g., `risk_candidate` or `unknown` presented as confirmed violation); conclusions must be downgraded to candidate/unknown.
- **`REJECT`**: Fabricated IDs/evidence, contradicts Layer-1 Git source, or masks a `failed`/`partial` run as a clean pass.

## Output Format

```markdown
Verdict: ACCEPT | REVISE | DOWNGRADE | REJECT

Blocking findings:
- ...

Non-blocking findings:
- ...

Checklist:
- Deterministic lint: PASS | FAIL
- Finding ID & provenance integrity: PASS | FAIL
- Violation / candidate / unknown separation: PASS | FAIL
- Coverage & partial disclosure: PASS | FAIL
- Layer-1 spot check: PASS | FAIL | NOT_RUN (<reason>)

Required changes:
- ...
```
