# Pi 架构审查协议 v1

该目录定义 CLI、Extension 与分析适配器之间的 JSON 契约。`schema.v1.json` 使用 JSON Schema 2020-12；根对象按 `kind` 区分 preparation manifest、readiness、review envelope、finding detail 与 `git_line_history`（`git log -L` 行号范围保底历史查询）。所有 review 都固定仓库指纹、完整 base/head SHA、分析器配置摘要和规则摘要。

## Tagged states

- Finding `kind`: `fact`、`risk_candidate`、`rule_violation`、`unknown`。每一类有各自必需字段；缺字段不能用来暗示 unknown。
- Dependency change `kind`: `confirmed_added`、`confirmed_removed`、`candidate_added`、`candidate_removed`、`unknown`。只有身份已确认且双侧 coverage 可比较时才允许确认状态。`relation` 对齐 Osana Py 的 11 种规范关系（`CALL`、`USE`、`IMPLEMENTS`、`HAS_MEMBER`、`IS_TYPE_OF`、`EXTENDS`、`CONTAINS`、`ANNOTATED_BY`、`SUPER`、`HAS_PARAMS`、`RETURNS`）以及规则聚合关系 `DEPENDS_ON`（展开到除 `CONTAINS`/`HAS_MEMBER` 外的全部依赖关系）；同时可携带 `relation_subtype`（如 `runtime_call`、`interface_implementation`、`declaration_definition`）和 `target_semantics`（`exact | may`）。
- Historical state `kind`: `observed`、`not_observed`、`unknown`。前两种必须带完整 `through_sha`；`unknown` 必须给出原因。证据引用除 `history_event` 外，还支持 `co_change`、`clone_diff`、`function_split`、`responsibility_tag`（对接 CodeTracker v2，仅支持离线扫描后的 C/C++/Java）以及 `git_line_history`（对接 `git-log-fallback`，按 `git log -L <start>,<end>:<path> <head_sha>` 保底查询非 C/C++/Java 语言或未扫描仓库）。
- Overall outcome: `completed`、`partial`、`failed`、`cancelled`。空 `findings` 只表示有效分析未产出 finding；失败须带 error diagnostic，不能映射为空结果。`delta_ambiguity` 透传 Osana Py `/analysis/delta` 的 `ambiguous_symbol_groups`、`ambiguous_relation_groups` 和 `unavailable_sources`。
- Preparation stage: `queued`、`running`、`ready`、`partial`、`failed`。整体 readiness 为 `ready`、`not_ready`、`partial`、`failed`；ready 必须有 manifest ID，not_ready 必须列出缺项。空间项记录 Osana Py 的 `profile`、`analysis_id`、`snapshot_id` 与 `provider_states`；历史项记录 `through_sha`、`cutoff_enforced` 与 `materializations`（`unified_id` / `co_change` / `responsibility` / `function_split`）。
- Language normalization: 规则与协议层统一使用大写枚举（`C`、`CPP`、`JAVA`、`TYPESCRIPT`、`PYTHON`），适配器内部自动向 Osana Py（小写）和 CodeTracker v2（大写）映射。

## Exit codes

| Code | Meaning | Stdout |
| --- | --- | --- |
| 0 | review completed, including a valid empty finding list; or preparation request accepted/status returned | One schema-valid JSON object |
| 2 | invalid input, unsupported protocol version, or configuration error | One structured error object when the protocol can be identified |
| 3 | preparation is not ready or partial; retry/prepare guidance is available | Readiness object |
| 4 | review completed with partial evidence | Valid review envelope with `outcome: partial` |
| 5 | analyzer/backend failure | Structured error or review envelope with `outcome: failed` |
| 130 | cancelled by user | Structured cancellation response when process shutdown permits |

Diagnostics go to stderr. Stdout contains exactly one JSON object per invocation; progress is emitted on stderr. An empty successful review uses code 0 and `outcome: completed`; code 5 or outcome `failed` is never represented by an empty finding list alone.

## Identity and finding IDs

`review_id` identifies one immutable review input tuple: repository fingerprint, base/head SHA, analyzer/config digest, ruleset digest, parent strategy and budget. `finding.id` is stable only inside a review and uses `F-` plus the first 16 lowercase hex characters of a digest over the canonical finding identity (kind, normalized subject/target, relation or rule ID, and source identity). Evidence ordering and generated prose are excluded from the identity. The detail lookup key is `(review_id, finding.id)`; IDs from different reviews are not interchangeable.

`risk_candidate.confidence_score`, if present, is a raw ranking score in [0,1], not a probability. The CLI and Skill must label it accordingly and must not describe it as calibrated confidence.

## Cache invalidation

- Snapshot cache: repository fingerprint + exact commit SHA + analyzer ID/version + config digest + dependency/input digest.
- Review cache: snapshot keys + base/head + ruleset digest + parent strategy + propagation policy + budget.
- A change to the rule digest invalidates review/finding aggregation only; it does not invalidate spatial or historical snapshots.
- A change to analyzer/config/input digest invalidates the corresponding prepared snapshot and every dependent review.
- Branch names are display metadata and never cache keys. Identical full SHAs under the same repository fingerprint may reuse a snapshot.

## Fixture expectations

| Fixture | Expected Schema result | Contract case |
| --- | --- | --- |
| `preparation-ready.json` | Accept | Both spatial commits and history coverage are ready with exact SHA inputs |
| `readiness-not-ready.json` | Accept | Missing base/head preparation is explicit and actionable |
| `review-completed.json` | Accept | Violation, fact, risk candidate, confirmed edge and observed/not-observed history states |
| `review-partial.json` | Accept | Budget boundary is represented as partial outcome and unknown history |
| `review-empty.json` | Accept | Valid completed review with no findings |
| `review-malformed.json` | Reject | Missing repository fingerprint and invalid SHA |
| `review-unsupported-version.json` | Reject | Unsupported major protocol version |

Runtime validation must additionally compare each manifest item's repository, commit and configuration fingerprint against the request. A schema-valid object with mismatched fingerprints is a semantic readiness failure and must return `not_ready`.

The repository rule file uses `constraints.schema.v1.json`. `constraints-valid.yaml` shows a scoped dependency rule and a fully attributed exception; `constraints-invalid.yaml` omits the stable ID, applicability scope, relation, effect, source and exception expiry. Unknown selector fields and executable expressions are rejected.
