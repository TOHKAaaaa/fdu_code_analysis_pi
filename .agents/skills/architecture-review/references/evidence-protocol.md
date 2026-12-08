# Layer-1 Evidence & Falsification Protocol

Use this protocol when an architecture review finding (`rule_violation` or high-impact `risk_candidate`) depends on verifying source calls, rename continuity, responsibility extraction, or historical disappearance.

## Core Principle: Git Is a Falsifier

- Always query Git at exact immutable commit SHAs (`base_sha`, `head_sha`, or `commit^` / `commit`), never mutable working-tree `HEAD`.
- All Git inspection must be strictly read-only (`git show`, `git grep`, `git diff`, `git rev-list`, `git log -S`). Never `checkout`, `reset`, or mutate the repository.
- Layer 1 verifies whether the concrete code mechanism required by a Layer-2 claim actually exists in source. If the required mechanism is absent, downgrade the claim (never force-upgrade).

## Anti-Patterns (Prohibited)

| Anti-pattern | Why it fails |
|---|---|
| `git grep -c '\bSYM('` used as caller count | Counts self-definitions, interface/IDL declarations, comments, and string literals (2x–5x overcount). |
| Reading only 1 matching line of `git grep` | Misses enclosing caller method and static receiver type. |
| Matching `obj.SYM(...)` without checking receiver type | Merges unrelated classes sharing a method name. |
| Merging overloaded signatures | Different arities/signatures are distinct identifiers and lineages. |
| Checking only BEFORE or only AFTER | Rename and dependency removal claims require bidirectional comparison. |
| Reading truncated function bodies to claim a split | Incomplete bodies cause false positives; mark `unknown` if full bodies cannot be isolated. |

## Verification Recipes

### 1. Dependency Addition / Removal (`CALL`, `USE`, `IMPLEMENTS`, `EXTENDS`)
1. Inspect the exact source location in `base_sha` and `head_sha`:
   ```sh
   git show <base_sha>:<path>
   git show <head_sha>:<path>
   ```
2. Confirm scope, signature, receiver/import type, and `#ifdef` / conditional guards around the site.
3. If the edge is a `may`-call from pointer/bytecode analysis, verify whether the call site exists and note dynamic dispatch / interface indirection explicitly rather than claiming deterministic runtime execution.

### 2. Rename / Decomposition / 1-to-N Split Check
For any claim that symbol `A` became `B` (or split into `B, C`):
1. Run `git grep -nE '\bA\(' <base_sha> -- <language-glob>` and `<head_sha> -- <language-glob>`, and repeat for candidate successors.
2. For each relevant hit, inspect ±2–5 lines via `git show <sha>:<file>` and record:
   - `file:line`
   - Receiver type (target class / subclass / `this` / other class / self-definition)
   - Enclosing caller method (disambiguated by scope + signature)
   - Classification: true call vs self-def vs interface/header declaration vs comment/string vs unrelated type
3. Keep overloaded signatures separate. Only true callers count toward caller continuity.

### 3. Responsibility Extraction / Function Split Verification
When expanding a `function_split` or responsibility move candidate (`b_parent -> b_current` extracting `a@head`):
1. Read all three full bodies at fixed SHAs: `a@head`, `b@head`, and `b@base`.
2. Disambiguate by `logicalModule`/scope + `signature`, never by bare name.
3. Verify: (a) contiguous semantic logic migrated out of `b`, (b) `b@head` no longer duplicates that responsibility inline, and (c) explicit call path from `b@head` to `a@head` exists (marking `unknown` when reflection/function pointers/macros obscure targets).

### 4. Co-Change Claim Verification
When `code-tracker-v2` reports a high-support co-change pair `(A, B)`:
1. Sample representative shared commits using `git show --stat <sha>` and `git show <sha> -- <pathA> <pathB>`.
2. Distinguish real code coupling (shared state/contract/call) from accidental co-occurrence (formatting, bulk rename, mirror edits in a god file).
3. Record co-change strictly as a `risk_candidate` unless an explicit spatial fact + applicable rule establishes a `rule_violation`.
