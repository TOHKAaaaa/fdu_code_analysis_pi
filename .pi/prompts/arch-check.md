---
description: Check read-only Osana Py and CodeTracker v2 data readiness before an architecture review
argument-hint: "<base..head | commit> [profile]"
---
Check architecture review data readiness for target `${1:-HEAD}`${2:+ using profile `$2`}.

Follow these rules strictly:
1. Do not start parsing, indexing, snapshot building, or historical scanning. This check is read-only.
2. Parse `${1:-HEAD}`:
   - If formatted as `<base>..<head>`, pass both `base` and `head`.
   - If a single ref is given, pass `head` only and verify whether it is a single-parent or merge commit.
   - If it is a merge commit with multiple parents and no explicit base or parent strategy was provided, stop and list all parent SHAs, asking the user to specify `base` or `parent`.
3. Invoke `check_architecture_readiness` with the resolved refs${2:+ and `profile: "$2"`}.
4. Report concisely:
   - Repository ID, full `base_sha`, full `head_sha`, and profile.
   - Readiness status (`ready`, `not_ready`, `partial`, or `failed`) and `manifest_id` if ready.
   - Any missing items (`spatial.base`, `spatial.head`, `history.through_head`) and diagnostics.
   - If not ready, tell the operator to run `/skill:architecture-prepare` rather than invoking review.
