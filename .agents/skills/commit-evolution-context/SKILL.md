---
name: commit-evolution-context
description: Supplement an architecture review with present-anchored file responsibility context, function-split checks, and method decision history using CodeTracker v2 and fixed-SHA Git evidence. Use when a user asks why a modified hotspot file or method evolved into its current boundary or whether a commit split a function.
---

# Commit Evolution Context

Use this skill to enrich architecture review `risk_candidate` findings with historical evolution context:
- **File responsibility context** (present-anchored: what responsibilities the file holds at `head_sha`, where they came from, what moved out, and open caveats).
- **Commit function-split verification** (whether `head_sha` extracted a contiguous responsibility from a modified source function into a semantically added function).
- **Method key decision history** (responsibility / performance / reliability / API contract decisions for a touched method).

## Safety & Read-Only Rules

1. Never connect directly to a database with hardcoded credentials or print passwords/tokens.
2. Anchor all source inspection to the exact review `head_sha` (and `base_sha`) using read-only Git commands (`git show`, `git diff`, `git log`). Never `checkout` or mutate the repo.
3. Respect the head cutoff (`through_sha = head_sha`): never cite commits after `head_sha` when performing a commit-level architecture review (prevents lookahead bias).
4. Historical context never creates a `rule_violation` on its own; it explains context or informs `risk_candidate` triage.
5. **Backend selection & `git log -L` fallback**: CodeTracker v2 requires offline scanning and supports **C, C++, and Java** only. For **TypeScript, Python**, or unscanned repositories, use `get_git_line_history(path, start_line, end_line, through=head_sha)` as the read-only line-range fallback and explicitly note that cross-file `unified_id`, co-change, and clone detection are unavailable in fallback mode.

## Three Modes (Select Only What the Question Needs)

### Mode A: Present-Anchored File Context
1. Anchor the target file at `head_sha` (track renames/directory moves; distinguish full directory migration from partial extraction per `../architecture-review/references/backend-pitfalls.md`).
2. Group current live responsibilities by reading code semantics at `head_sha` — **never** cluster responsibilities by `co-change`.
3. Separate:
   - **Current responsibilities** (anchored to live symbols at `head_sha`)
   - **Origin & migration** (when introduced, whether destination was newly created vs merged into an existing module)
   - **Extracted responsibilities** (members moved out to sibling modules)
   - **Data caveats** (hub noise, uncertain lineage birth, full-directory move artifacts)

### Mode B: Commit Function-Split Check
1. Require exact `base_sha` and `head_sha`. For merge commits without explicit parent strategy, stop and ask.
2. Read the three full function bodies at fixed SHAs: `extracted@head_sha`, `source@head_sha`, and `source@base_sha` (disambiguated by scope + signature).
3. Check in order:
   - Non-trivial lexical size of `extracted@head_sha`
   - Contiguous semantic region match in `source@base_sha`
   - Responsibility actually moved out of `source@head_sha`
   - Concrete call path from `source@head_sha` to `extracted@head_sha` (within 3 hops; mark `unknown` if dynamic dispatch/reflection/macros prevent proof)
4. Remember: empty materialized `function_split_pair` is not negative proof; only live analysis with `COMPLETED` status supports a negative verdict.

### Mode C: Method Decision History
1. Trace the method's logical identity (`unified_id`) through `head_sha`, keeping overloaded signatures as separate lineages.
2. Categorize key historical commits along four lenses: **responsibility**, **performance**, **reliability/safety**, and **API/concept contract**.
3. For body-only commits, verify via `git show <sha> -- <path>` that the commit actually changed the target method body rather than touching the file incidentally.
4. Label commit messages strictly as **author-stated intent (Layer 3)** paired with **structural/code evidence (Layer 1/2)**.

## Output Contract

- State the exact anchor SHA (`head_sha`), target file/method, and evidence sources used.
- Separate **Observed Facts (Layer 1/2)** from **Author-Stated Intent (Layer 3)** and **Inferences**.
- Disclose any blind spots (cutoff limitations, ambiguous renames, hub co-change noise) explicitly.
