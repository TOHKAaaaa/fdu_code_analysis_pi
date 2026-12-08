---
description: Inspect detailed evidence and Layer-1 source verification for one architecture finding
argument-hint: "<review-id> <finding-id>"
---
Inspect architecture finding `$2` in review `$1`.

Follow these steps in order:
1. Call `get_architecture_finding` with `review_id: "$1"` and `finding_id: "$2"`.
   - If lookup fails or the ID does not exist, report the exact error and stop. Never fabricate evidence.
2. Load `.agents/skills/architecture-review/references/backend-pitfalls.md` and `.agents/skills/architecture-review/references/evidence-protocol.md` when interpreting `may` calls, `IMPLEMENTS` subtypes, renames, clones, or co-change evidence.
3. For every source location cited in the finding's evidence, inspect fixed-SHA source using read-only `git show <commit_sha>:<path>` (never mutate the working tree or rely on mutable HEAD).
4. Present a concise breakdown:
   - Finding ID, classification (`rule_violation` | `risk_candidate` | `fact` | `unknown`), and rule ID/digest if applicable.
   - Layer-2 analyzer evidence (Osana Py spatial edge / CodeTracker v2 history state + coverage limits).
   - Layer-1 source check result (whether source confirms or falsifies the mechanism).
   - Final interpretation (keep `risk_candidate` / `unknown` downgraded if Layer-1 or coverage does not confirm a violation; label any `confidence_score` as an uncalibrated ranking score).
