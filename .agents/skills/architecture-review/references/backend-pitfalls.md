# Backend Semantic Pitfalls (Osana Py & CodeTracker v2)

Check every item below before promoting a candidate finding or writing strong conclusions in an architecture review report.

## Part 1: Osana Py (Spatial Analysis)

1. **`TargetSemantics.MAY` vs `EXACT`**:
   - Runtime `CALL` edges produced by SVF, SootUp, Jelly, or PyCG carry `target_semantics: "may"` (over-approximated pointer/dispatch targets).
   - Source-declared relations (`EXTENDS`, `IMPLEMENTS`, `CONTAINS`, explicit type `USE`) carry `exact`.
   - Never describe a `may` call edge or static impact path as guaranteed runtime execution.
2. **`ambiguous_mapping` / `unresolved` stay in `RawReference`**:
   - When a native symbol maps to >=2 source candidates or 0 source candidates, Osana Py preserves a `RawReference` and diagnostic instead of emitting a canonical graph edge.
   - Absence of an edge when ambiguity or `unavailable_sources` is non-zero is `unknown`, never proof of deletion or absence.
3. **`IMPLEMENTS` has distinct subtypes across languages**:
   - In `c-build-v1` / `cpp-build-v1`: `prototype -[IMPLEMENTS:declaration_definition]-> function`.
   - In `java-bytecode-v1` / `typescript-node-v1`: `class -[IMPLEMENTS:interface_implementation]-> interface`.
   - Always check `relation_subtype` when applying layer or interface constraints.
4. **C/C++ Macros and Inactive Preprocessor Branches**:
   - SVF records `entry -[CALL:runtime_call]-> target`; Clang/source records `entry -[CALL:macro_expansion]-> MACRO` and `MACRO -[CALL:macro_body_call]-> target`.
   - Unexpanded macros and inactive `#ifdef` branches have conditional source facts only; do not infer resolved runtime call targets across inactive build configurations.
5. **Synthetic Entities and External Symbols**:
   - Compiler-generated constructors, enum helpers, bridge methods, and lambdas carry `source_declared=false` / `synthetic` evidence.
   - External library targets carry `origin="external"` with no repository source path. Do not treat external/synthetic nodes as new repository modules.
6. **Profile Non-Commitments (Declared Blind Spots)**:
   - `c-build-v1`: does not cover uncompiled `#ifdef` branches or all build configs.
   - `java-bytecode-v1`: does not promise complete reflection targets, primitive/void graph nodes, generic specialization edges, or exception propagation.
   - `cpp-build-v1`: does not treat abstract base classes as Java interfaces or resolve uninstantiated templates.
   - `typescript-node-v1`: static Jelly only (no DOM, Vue SFC, ArkTS, dynamic `import()`, or `approx/dynamic` mode).
   - `python-package-v1`: does not guess direct inheritance from MRO or undeclared `Protocol`/`ABC` implementations.
7. **Merge Commit Default in `/analysis/delta`**:
   - `GET /analysis/delta` defaults to `parent=1` when neither `base` nor `parent` is passed. Always enforce explicit base or parent strategy before invoking delta.

## Part 2: CodeTracker v2 (Temporal / Historical Analysis)

8. **Co-Change != Call or Dependency**:
   - `physical_co_change_pair` and `logical_co_change_pair` measure co-modification in the same commit only.
   - Co-change may come from parallel feature edits, test mirrors, IDL/AIDL mirrors, formatting sweeps, or huge commits. Never cite co-change as proof of `CALL` or architectural dependency.
9. **Anonymous Inner Class Hub Noise**:
   - High-frequency co-change pairs involving common callback names (e.g., `performReceive`, `run`, `onClick`) across anonymous inner classes create universal hubs. Always disambiguate by `logicalModule` and `signature`.
10. **Rename Is Physical Similarity, Not Semantic Succession**:
    - CodeTracker v2 pairs renames by body similarity; during a `1 -> N` decomposition it may link the old function to the largest private helper rather than the public semantic successor.
    - Before drawing conclusions from a rename, verify bidirectional caller continuity at Layer 1 (`references/evidence-protocol.md`).
11. **`FILE_DIR_CHANGE` Full Move vs Partial Split**:
    - Full directory migration moves almost all live identifiers and leaves the old path inactive -> structural milestone, not function splitting.
    - Partial move leaves active code in the old path -> responsibility redistribution.
12. **`hashed_uid` Event Window != Source Lifetime**:
    - Last recorded change event (`last_event`) is not deletion time; an identifier may simply stop changing while still alive in `head_sha`.
    - Never conclude "coupling disappeared" unless both endpoints remain alive after the change or Layer-1 Git confirms deletion.
13. **Clone & Homonym Are Derivations, Not Identity Continuity**:
    - `IN_FILE_CLONE`, `CROSS_FILE_CLONE`, and `LOW_SIM_HOMONYM` are derived/homonym relations, never automatic continuation of logical `unified_id` identity.
14. **Materialized `function_split_pair` Absence != Negative Proof**:
    - Missing records in materialized `function_split_pair` mean "no positive materialized fact", not "confirmed no split". Only the real-time `GET /api/v1/function-splits` endpoint reports `COMPLETED` vs `INCOMPLETE`.
15. **Head Cutoff Enforcement (Preventing Lookahead Bias)**:
    - Any history query whose backend does not enforce `throughCommit <= head_sha` (`cutoffEnforced !== true`) leaks post-head fixes/refactorings and must be treated as `unknown` (or fall back to `git log -L ... <head_sha>` when `history_fallback: "auto"` is active).
16. **Language & Real-Time Scope (`git log -L` Fallback Limits)**:
    - CodeTracker v2 requires offline repository scanning into MySQL and currently supports **C, C++, and Java only**.
    - For **TypeScript, Python**, or unscanned/unavailable repositories, the adapter falls back to `git log -L <start>,<end>:<path> <head_sha>` (`producer: "git-log-fallback"`), and the agent may also call `get_git_line_history`.
    - `git log -L` strictly enforces `through_sha = head_sha` (zero lookahead bias), but it **cannot** track cross-file method moves (`unified_id`), compute `co-change` pairs, or detect code clones. If `git log -L` falls back to file-level `--follow` (`GIT_LOG_FILE_FOLLOW_FALLBACK`) or truncates at `max_commits` (`GIT_LOG_HISTORY_TRUNCATED`), report the exact scope limit instead of claiming full symbol lineage.
