---
description: Independently audit an architecture review report against protocol JSON and fixed-SHA source
argument-hint: "<report-path> <review-json-path>"
---
Audit the architecture review report at `$1` against the protocol review envelope at `$2`.

Load and follow `.agents/skills/architecture-review-audit/SKILL.md`:
1. Run the deterministic lint check:
   `node --experimental-strip-types --no-warnings tools/architecture-review-cli/cli.ts lint-report "$1" "$2"`
2. Verify every finding citation, rule ID/digest, commit range, `outcome=partial` disclosure, and `unknown` boundary against `$2`.
3. Spot-check top `rule_violation` claims against fixed-SHA Git source (`git show <head_sha>:<path>`).
4. Emit one explicit verdict (`ACCEPT`, `REVISE`, `DOWNGRADE`, or `REJECT`) with blocking findings, non-blocking findings, checklist status, and required changes.
