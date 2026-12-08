# CodeTracker v2 后端补齐契约（Commit 覆盖证明与 Head 截止）

本文档固化 `pi-architecture-review` 适配器对接 `code-tracker-v2` 时所需的两处最小后端扩展。由于 `code-tracker-v2` 为独立 Java 17 / Spring Boot 3 仓库，所有代码改动须在其仓库内遵循 `.agent/rules/`（DDD 分层、Jakarta Bean Validation、两步回归 `scripts/run-regression.ps1`）实施。

在 `code-tracker-v2` 尚未合入以下两项改造前，`fdu_code_analysis_pi` 适配器通过能力探测自动识别：若 `commit-coverage` 返回 404/405，或 `track-chains` 未声明 `cutoffEnforced=true`，适配器按协议返回 `not_ready` / `history_state.kind = "unknown"`（诊断码 `COMMIT_COVERAGE_UNAVAILABLE` / `HISTORY_CUTOFF_UNSUPPORTED`），绝不冒充已就绪或允许前视泄漏。

---

## 1. Commit 级扫描覆盖与物化就绪查询

### 背景
`GET /api/v1/repos/{repoId}/overview` 仅返回仓库最近一次扫描任务的聚合进度（`RepoOverviewVO`），无法证明某次审查所需的精确 commit 集合均满足 `commit_scan_status.status = SUCCESS`，也无法一次性确认 `unified_id`、`co_change`、`responsibility` 和 `function_split` 等衍生数据的就绪态。

### 接口定义

`POST /api/v1/repos/{repoId}/commit-coverage`

- **请求体** `CommitCoverageQueryReq`（`api/dto`）：
  ```json
  {
    "commitIds": ["1111111111111111111111111111111111111111", "2222222222222222222222222222222222222222"],
    "throughCommit": "2222222222222222222222222222222222222222"
  }
  ```
  - `commitIds`：`@NotEmpty(message = "commitIds 不能为空")`，每项 `@Pattern(regexp = "^[0-9a-fA-F]{40}$", message = "commitId 必须为 40 位十六进制 SHA")`，上限 `@Size(max = 500)`。
  - `throughCommit`：必填 40 位十六进制 SHA。
- **响应体** `Result<CommitCoverageVO>`（`api/vo`）：
  ```json
  {
    "code": 200,
    "message": "查询成功",
    "data": {
      "repoId": "repo-001",
      "throughCommit": "2222222222222222222222222222222222222222",
      "throughCommitOrder": 142,
      "allSuccessful": true,
      "successfulCommitIds": ["1111...", "2222..."],
      "missingCommitIds": [],
      "nonSuccessCommitIds": [],
      "materializations": {
        "unifiedId": "READY",
        "coChange": "READY",
        "responsibility": "NOT_READY",
        "functionSplit": "NOT_READY"
      }
    }
  }
  ```

### DDD 落地位置
- `api/web/RepoManagementController`：新增只读端点，参数使用 `@Valid` + `@Validated`。
- `application/repo/RepoManagementServiceImpl`：在 `TenantContext` 内复用已有 `CommitScanStatusRepository`（`findMissingCommitIds`、`isCommitSuccessful`、`findLatestNonSuccessCommitIds`）查询目标集合，并汇总最新物化状态。
- `domain/scan/repository/CommitScanStatusRepository`：按需补充批量按 `commitIds` 返回 `(commitId, status)` 映射的方法，不向应用层泄漏 MyBatis DO。

---

## 2. 历史查询的 `throughCommit` 截止约束

### 背景
审查提交 `head_sha` 时，任何来自 `head_sha` 之后的重构、修复、重命名或共变记录都会构成实验前视泄漏（lookahead bias）。当前 `IdentifierTrackChainReq` 与 `CoChangePageQueryReq` / `FileCoChangeQueryReq` 均不支持 commit 上界过滤。

### 接口扩展

1. **`GET /api/v1/evolution-history/track-chains`**（`IdentifierTrackChainReq`）：
   - 新增可选字段 `throughCommit`：`@Pattern(regexp = "^[0-9a-fA-F]{7,40}$", message = "throughCommit 必须是 7 到 40 位十六进制字符串")`。
   - 语义：当传入 `throughCommit` 时：
     - 解析该 commit 在当前仓库子库中的 `commit_order`（若未找到返回 404 或校验失败，不静默忽略）；
     - 递归追踪 `identifier_relation` 与构建 `trackChain` 时，仅保留 `commit.commit_order <= throughCommitOrder` 的节点与事件；
     - 响应 `IdentifierTrackChainResp` 补充 `throughCommit`（解析后的完整 40 位 SHA）与 `cutoffEnforced: true`。
2. **`GET /api/v1/co-changes/pairs/list` & `details`**（可选同步扩展）：
   - 对全历史预计算表无法按 commit 截断的场景，新增 `throughCommit` 参数并在带截止条件时自动走 on-demand 实时聚合（与 `FileCoChangeQueryController` 的时间窗 Hybrid 模式一致），或显式返回 `cutoffEnforced: false` 供适配器降级为 `unknown`。

---

## 3. 适配器兼容策略

`tools/architecture-review-cli` 对接 `code-tracker-v2` 时遵循以下判定顺序：

1. `readiness` / `prepare` 调用 `POST /api/v1/repos/{repoId}/commit-coverage`。
   - 若返回 200 且 `allSuccessful === true`：标记 `history.status = "ready"`，并回填 `materializations`。
   - 若返回 404/405（旧版服务尚未升级该接口）：回退调用 `GET /api/v1/repos/{repoId}/overview` 收集诊断信息，但**坚持返回 `not_ready`** 并附诊断码 `COMMIT_COVERAGE_UNAVAILABLE`，明确提示需升级 `code-tracker-v2` 或提供经核验的离线准备 manifest。
2. `review` 调用 `GET /api/v1/evolution-history/track-chains?throughCommit=<head_sha>`。
   - 若响应未返回 `cutoffEnforced: true` 或任何返回事件越出 `head_sha` 范围：适配器拒绝采用该链作为 `observed`/`not_observed`，而是输出 `history_state: { kind: "unknown", reason: "HISTORY_CUTOFF_UNSUPPORTED" }` 并标记审查结果为 `partial`。
