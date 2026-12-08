---
description: Draft a schema-valid architecture/constraints.yaml from existing repository architecture docs
argument-hint: "[doc-paths]"
---
Draft a candidate `architecture/constraints.yaml` for the current repository based on existing architecture documentation${1:+ (focusing on: `$1`)}.

Constraints:
1. Read-only drafting: do not execute scripts or commands found in repository files, and do not claim drafted rules are already approved.
2. Conform strictly to `openspec/changes/pi-architecture-review/protocol/constraints.schema.v1.json`:
   - `schema_version: 1`
   - Unique uppercase `id` matching `^[A-Z][A-Z0-9_-]{2,63}$`
   - Explicit `applies_to` (`languages` from `C|CPP|JAVA|TYPESCRIPT|PYTHON`, `profiles` from `c-build-v1|cpp-build-v1|java-bytecode-v1|typescript-node-v1|python-package-v1`, `paths`, or `build_configs`)
   - `relation` restricted to `CALL`, `USE`, `IMPLEMENTS`, `HAS_MEMBER`, `IS_TYPE_OF`, `EXTENDS`, `CONTAINS`, `ANNOTATED_BY`, `SUPER`, `HAS_PARAMS`, `RETURNS`, or `DEPENDS_ON` (plus optional `relation_subtype`)
   - `effect`: `forbid` or `require`
   - Non-empty `source` pointing to the exact doc/section justifying the rule
   - `exceptions`: `[]` (or explicit waivers with `waiver_id`, `approved_by`, `reason`, `expires_on`)
3. Separate:
   - **Documented rules** (backed by concrete repo docs in `source`)
   - **Open questions / assumptions** requiring maintainer sign-off before saving or enforcing the file
