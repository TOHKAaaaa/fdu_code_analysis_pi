---
name: architecture-prepare
description: Operator workflow to prepare Osana Py spatial snapshots and CodeTracker v2 historical coverage for a specific repository, commit range, and profile before running architecture review.
disable-model-invocation: true
---

# Architecture Data Preparation (Operator Only)

This skill is explicitly disabled from automatic model invocation (`disable-model-invocation: true`). Run it only when an operator intentionally prepares data via `/skill:architecture-prepare`.

## Purpose

Populate the two backends and write a verified `preparation_manifest` to local user storage so subsequent `check_architecture_readiness` and `review_architecture_change` calls remain fast, deterministic, and strictly read-only.

## Prerequisites

1. Target repository root and exact `base` / `head` refs (for merge commits, require explicit `base` or `--parent <N>`).
2. Osana Py service URL and registered `osanaRepoId`, plus one of the five supported profiles:
   - `c-build-v1`
   - `cpp-build-v1`
   - `java-bytecode-v1`
   - `typescript-node-v1`
   - `python-package-v1`
3. CodeTracker v2 service URL and registered `codeTrackerRepoId` (required for full `unified_id`/co-change/clone tracking on **C, C++, and Java**; **TypeScript and Python** automatically use `git-log-fallback` via `git log -L`, and C/C++/Java can also fall back when `history_fallback` is `"auto"` or `"git_log"`).
4. User-level trusted config at `~/.pi/agent/architecture-review.json` (never store credentials or executable overrides in the target repository).

## Procedure

1. Confirm the exact inputs with the operator (never guess `repoId`, profile, or merge parent).
2. Run the local adapter CLI `prepare` subcommand with JSON on stdin:
   ```json
   {
     "cwd": "<absolute-repo-root>",
     "base": "<base-sha-or-ref>",
     "head": "<head-sha-or-ref>",
     "profile": "<profile-id>",
     "history_fallback": "auto",
     "backends": {
       "osanaBaseUrl": "http://127.0.0.1:7778",
       "codeTrackerBaseUrl": "http://127.0.0.1:8080",
       "osanaRepoId": "<osana-repo-id>",
       "codeTrackerRepoId": "<codetracker-repo-id>"
     }
   }
   ```
   Set `"history_fallback": "none"` if you want strict CodeTracker v2 enforcement without falling back to `git log -L`. Set `"history_fallback": "git_log"` (or omit `codeTrackerBaseUrl`) to prepare directly with `git log -L` line-range fallback.
   Invoke via:
   ```sh
   node --experimental-strip-types --no-warnings tools/architecture-review-cli/cli.ts prepare < prepare-request.json
   ```
3. Inspect the emitted `preparation_manifest` JSON:
   - `spatial.base.status === "ready"` and `spatial.head.status === "ready"` (recording `analysis_id`, `snapshot_id`, and `provider_states`).
   - `history.status === "ready"` and `history.through_sha === head_sha` (verifying `cutoff_enforced` and `materializations`).
   - Overall `readiness === "ready"` (exit code 0).
4. If `readiness` is `not_ready`, `partial`, or `failed`:
   - Report the exact failing stage and diagnostic code (for example `COMMIT_COVERAGE_UNAVAILABLE` if `code-tracker-v2` has not yet added `/api/v1/repos/{repoId}/commit-coverage`).
   - Do not mark the data ready or bypass readiness checks.
5. Verify with read-only `check_architecture_readiness` before starting `/arch-review`.
