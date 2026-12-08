import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runFindingDetail, runGitLineHistory, runPrepare, runReadiness, runReview } from "../engine.ts";
import {
	EXIT_INVALID_INPUT,
	EXIT_NOT_READY,
	EXIT_OK,
	EXIT_PARTIAL,
	type GitLineHistoryResponse,
	type PreparationManifest,
	type ReadinessResponse,
	type ReviewEnvelope,
	validateProtocolDocument,
} from "../protocol.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createFixtureGitRepo(): {
	repoDir: string;
	baseSha: string;
	headSha: string;
	mergeSha: string;
	cleanup: () => void;
} {
	const repoDir = mkdtempSync(join(tmpdir(), "arch-review-fixture-"));
	git(repoDir, ["init"]);
	git(repoDir, ["config", "user.email", "test@example.com"]);
	git(repoDir, ["config", "user.name", "Test User"]);

	mkdirSync(join(repoDir, "src", "ui"), { recursive: true });
	mkdirSync(join(repoDir, "src", "persistence"), { recursive: true });
	mkdirSync(join(repoDir, "architecture"), { recursive: true });

	writeFileSync(join(repoDir, "src", "ui", "InvoiceView.java"), "class InvoiceView {}\n", "utf8");
	writeFileSync(join(repoDir, "src", "persistence", "InvoiceStore.java"), "class InvoiceStore {}\n", "utf8");
	writeFileSync(
		join(repoDir, "architecture", "constraints.yaml"),
		[
			"schema_version: 1",
			"rules:",
			"  - id: ARCH-001",
			"    description: UI layer must not depend on persistence implementation",
			"    applies_to:",
			"      languages: [JAVA]",
			"      profiles: [java-bytecode-v1]",
			'      paths: ["src/ui/**"]',
			"    subject:",
			"      module: ui",
			"    relation: DEPENDS_ON",
			"    object:",
			"      module: persistence",
			"    effect: forbid",
			'    source: "architecture/overview.md#layers"',
			"    exceptions: []",
			"  - id: ARCH-002",
			"    description: UI layer must not use legacy audit directly",
			"    applies_to:",
			"      languages: [JAVA]",
			"      profiles: [java-bytecode-v1]",
			'      paths: ["src/ui/**"]',
			"    subject:",
			"      module: ui",
			"    relation: CALL",
			"    object:",
			"      module: legacy_audit",
			"    effect: forbid",
			'    source: "architecture/overview.md#audit"',
			"    exceptions:",
			"      - waiver_id: WAIVER-2026-01",
			"        approved_by: arch-board",
			"        reason: Temporary bridge",
			'        expires_on: "2099-12-31"',
		].join("\n"),
		"utf8",
	);
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "initial commit"]);
	const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

	writeFileSync(
		join(repoDir, "src", "ui", "InvoiceView.java"),
		"class InvoiceView { void load() { new InvoiceStore().find(); } }\n",
		"utf8",
	);
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "add persistence call"]);
	const headSha = git(repoDir, ["rev-parse", "HEAD"]);

	// Create a second branch from baseSha and merge it to produce a true merge commit.
	git(repoDir, ["checkout", "-b", "side-branch", baseSha]);
	writeFileSync(join(repoDir, "README.md"), "# Side branch\n", "utf8");
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "side commit"]);
	const sideSha = git(repoDir, ["rev-parse", "HEAD"]);

	git(repoDir, ["checkout", headSha]);
	git(repoDir, ["merge", "--no-ff", sideSha, "-m", "merge side branch"]);
	const mergeSha = git(repoDir, ["rev-parse", "HEAD"]);

	return {
		repoDir,
		baseSha,
		headSha,
		mergeSha,
		cleanup: () => rmSync(repoDir, { recursive: true, force: true }),
	};
}

interface MockServerControls {
	osanaUrl: string;
	ctUrl: string;
	counters: { osanaSubmits: number; ctScans: number; osanaDeltas: number };
	flags: {
		ctCoverageMissingEndpoint: boolean;
		ctCutoffEnforced: boolean;
		deltaAmbiguousGroups: number;
	};
	close: () => Promise<void>;
}

async function startDualBackendMocks(baseSha: string, headSha: string): Promise<MockServerControls> {
	const counters = { osanaSubmits: 0, ctScans: 0, osanaDeltas: 0 };
	const flags = {
		ctCoverageMissingEndpoint: false,
		ctCutoffEnforced: true,
		deltaAmbiguousGroups: 0,
	};
	const preparedOsanaShas = new Set<string>();
	const analysisId = "a".repeat(64);

	const osanaServer: Server = createServer((req, res) => {
		const url = new URL(req.url || "/", "http://127.0.0.1");
		const sendJson = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};

		if (req.method === "GET" && url.pathname === "/analysis/snapshots") {
			const commit = url.searchParams.get("commit") || "";
			const snaps = preparedOsanaShas.has(commit)
				? [{ snapshot_id: `snap-${commit.slice(0, 8)}`, analysis_id: analysisId, state: "READY", active: true, symbols: 2, relations: 2 }]
				: [];
			return sendJson(200, {
				repo_id: url.searchParams.get("repo_id") || "fixture",
				resolved_sha: commit,
				profile: url.searchParams.get("profile") || "java-bytecode-v1",
				snapshots: snaps,
			});
		}

		if (req.method === "POST" && url.pathname === "/analysis/jobs") {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				counters.osanaSubmits += 1;
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { repo_id: string; ref: string; profile: string };
				preparedOsanaShas.add(body.ref);
				sendJson(202, {
					job_id: `job-${body.ref.slice(0, 8)}`,
					repo_id: body.repo_id,
					resolved_sha: body.ref,
					profile: body.profile,
					analysis_id: analysisId,
					state: "READY",
					phase: "published",
					attempt: 1,
					snapshot_id: `snap-${body.ref.slice(0, 8)}`,
					provider_states: { sootup: "COMPLETE", java_source: "COMPLETE" },
					diagnostics: [],
				});
			});
			return;
		}

		if (req.method === "GET" && url.pathname === "/analysis/delta") {
			counters.osanaDeltas += 1;
			return sendJson(200, {
				repo_id: url.searchParams.get("repo_id") || "fixture",
				profile: url.searchParams.get("profile") || "java-bytecode-v1",
				base_sha: url.searchParams.get("base") || baseSha,
				target_sha: url.searchParams.get("target") || headSha,
				basis: { kind: "explicit", parent: null },
				base_snapshot_id: `snap-${baseSha.slice(0, 8)}`,
				target_snapshot_id: `snap-${headSha.slice(0, 8)}`,
				symbols: { added: [], removed: [], updated: [] },
				relations: {
					added: [
						{
							source_id: "sym-ui-load",
							target_id: "sym-store-find",
							source_symbol: "ui.InvoiceView.load",
							target_symbol: "persistence.InvoiceStore.find",
							source_path: "src/ui/InvoiceView.java",
							target_path: "src/persistence/InvoiceStore.java",
							source_module: "ui",
							target_module: "persistence",
							source_line: 1,
							capability: { language: "java", relation: "CALL", subtype: "runtime_call" },
							target_semantics: "may",
							site_id: "site-1",
						},
						{
							source_id: "sym-ui-load",
							target_id: "sym-audit-log",
							source_symbol: "ui.InvoiceView.load",
							target_symbol: "legacy_audit.AuditLog.write",
							source_path: "src/ui/InvoiceView.java",
							target_path: "src/legacy_audit/AuditLog.java",
							source_module: "ui",
							target_module: "legacy_audit",
							source_line: 1,
							capability: { language: "java", relation: "CALL", subtype: "runtime_call" },
							target_semantics: "may",
							site_id: "site-2",
						},
					],
					removed: [],
					updated: [],
				},
				ambiguous_symbol_groups: flags.deltaAmbiguousGroups,
				ambiguous_relation_groups: 0,
				unavailable_sources: { base: [], target: [] },
			});
		}

		if (req.method === "POST" && url.pathname.endsWith("/query-v2")) {
			return sendJson(200, {
				snapshot_id: `snap-${headSha.slice(0, 8)}`,
				result_count: 2,
				results: [
					{
						source_id: "persistence.InvoiceStore.find",
						target_id: "db.ConnectionPool.query",
						source_symbol: "persistence.InvoiceStore.find",
						target_symbol: "db.ConnectionPool.query",
						capability: { relation: "CALL" },
					},
					{
						source_id: "db.ConnectionPool.query",
						target_id: "db.Driver.exec",
						source_symbol: "db.ConnectionPool.query",
						target_symbol: "db.Driver.exec",
						capability: { relation: "CALL" },
					},
				],
			});
		}

		sendJson(404, { error: "not found" });
	});

	const ctServer: Server = createServer((req, res) => {
		const url = new URL(req.url || "/", "http://127.0.0.1");
		const sendJson = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};

		if (req.method === "POST" && url.pathname.endsWith("/commit-coverage")) {
			if (flags.ctCoverageMissingEndpoint) {
				return sendJson(404, { code: 404, message: "Not Found" });
			}
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
					commitIds: string[];
					throughCommit: string;
				};
				sendJson(200, {
					code: 200,
					data: {
						repoId: "fixture",
						throughCommit: body.throughCommit,
						allSuccessful: true,
						successfulCommitIds: body.commitIds,
						missingCommitIds: [],
						nonSuccessCommitIds: [],
						materializations: { unifiedId: "READY", coChange: "READY" },
					},
				});
			});
			return;
		}

		if (req.method === "GET" && url.pathname.endsWith("/overview")) {
			return sendJson(200, { code: 200, data: { scanStatus: { status: "SUCCESS" }, languages: ["JAVA"] } });
		}

		if (req.method === "POST" && url.pathname.endsWith("/specific-commits-scan")) {
			counters.ctScans += 1;
			return sendJson(200, { code: 200, data: { repoId: "fixture", repoScanTaskId: "ct-task-1", status: "PENDING" } });
		}

		if (req.method === "GET" && url.pathname === "/api/v1/evolution-history/track-chains") {
			return sendJson(200, {
				code: 200,
				data: {
					cutoffEnforced: flags.ctCutoffEnforced,
					throughCommit: url.searchParams.get("throughCommit"),
					trackChains: [
						{
							name: url.searchParams.get("name") || "load",
							filePath: "src/ui/InvoiceView.java",
							trackChainLength: 2,
							trackChain: [{ commitId: baseSha }, { commitId: headSha }],
						},
					],
				},
			});
		}

		if (req.method === "GET" && url.pathname === "/api/v1/clones/diff") {
			return sendJson(200, {
				code: 200,
				data: {
					addClones: [{ source: "ui.InvoiceView.load", target: "ui.InvoiceCopy.load", path: "src/ui/InvoiceCopy.java", line: 5 }],
				},
			});
		}

		sendJson(404, { error: "not found" });
	});

	await new Promise<void>((r) => osanaServer.listen(0, "127.0.0.1", () => r()));
	await new Promise<void>((r) => ctServer.listen(0, "127.0.0.1", () => r()));
	const osanaAddr = osanaServer.address() as { port: number };
	const ctAddr = ctServer.address() as { port: number };

	return {
		osanaUrl: `http://127.0.0.1:${osanaAddr.port}`,
		ctUrl: `http://127.0.0.1:${ctAddr.port}`,
		counters,
		flags,
		close: async () => {
			await new Promise<void>((r) => osanaServer.close(() => r()));
			await new Promise<void>((r) => ctServer.close(() => r()));
		},
	};
}

test("end-to-end prepare -> readiness -> review -> finding detail with dual-backend mocks", async () => {
	const fixture = createFixtureGitRepo();
	const storeDir = mkdtempSync(join(tmpdir(), "arch-review-store-"));
	const mocks = await startDualBackendMocks(fixture.baseSha, fixture.headSha);

	try {
		// 1. Readiness before prepare -> not_ready (exit 3) and zero backend submissions
		const pre = await runReadiness({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			store_dir: storeDir,
		});
		assert.equal(pre.exitCode, EXIT_NOT_READY);
		const preDoc = pre.payload as ReadinessResponse;
		assert.equal(preDoc.readiness, "not_ready");
		assert.equal(mocks.counters.osanaSubmits, 0);
		assert.equal(validateProtocolDocument(preDoc).ok, true);

		// 2. Review before prepare -> blocked as not_ready (exit 3), never ingests
		const unreadyReview = await runReview({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
			store_dir: storeDir,
		});
		assert.equal(unreadyReview.exitCode, EXIT_NOT_READY);
		assert.equal(mocks.counters.osanaSubmits, 0);

		// 3. Prepare -> ready manifest (exit 0)
		const prep = await runPrepare({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
			store_dir: storeDir,
		});
		assert.equal(prep.exitCode, EXIT_OK);
		const manifest = prep.payload as PreparationManifest;
		assert.equal(manifest.readiness, "ready");
		assert.equal(validateProtocolDocument(manifest).ok, true);
		assert.equal(mocks.counters.osanaSubmits, 2);

		// 4. Readiness after prepare -> ready (exit 0)
		const ready = await runReadiness({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			store_dir: storeDir,
		});
		assert.equal(ready.exitCode, EXIT_OK);
		assert.equal((ready.payload as ReadinessResponse).readiness, "ready");

		// 5. Full review -> completed, classifies rule_violation, waived fact, impact path, history, clone risk_candidate
		const reviewRes = await runReview({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
			store_dir: storeDir,
		});
		assert.equal(reviewRes.exitCode, EXIT_OK);
		const review = reviewRes.payload as ReviewEnvelope;
		assert.equal(validateProtocolDocument(review).ok, true);
		assert.equal(review.outcome, "completed");

		const violation = review.findings.find((f) => f.kind === "rule_violation");
		assert.ok(violation, "expected ARCH-001 rule_violation");
		assert.equal(violation.rule_id, "ARCH-001");

		const waivedFact = review.findings.find((f) => f.kind === "fact" && f.title.includes("Waived rule ARCH-002"));
		assert.ok(waivedFact, "expected active waiver ARCH-002 to remain a fact, not rule_violation");

		const cloneCandidate = review.findings.find((f) => f.kind === "risk_candidate" && f.title.includes("clone"));
		assert.ok(cloneCandidate, "expected clone derivation to be classified as risk_candidate");

		// 6. Finding detail lookup succeeds for valid pair and rejects cross-review/unknown IDs
		const detailOk = runFindingDetail({ review_id: review.review_id, finding_id: violation.id, store_dir: storeDir });
		assert.equal(detailOk.exitCode, EXIT_OK);
		assert.equal(validateProtocolDocument(detailOk.payload).ok, true);

		const detailMissing = runFindingDetail({
			review_id: "review-0000000000000000",
			finding_id: violation.id,
			store_dir: storeDir,
		});
		assert.equal(detailMissing.exitCode, EXIT_INVALID_INPUT);

		// 7. Ruleset change invalidates review cache without re-querying Osana Py delta snapshot cache
		const deltaCountBeforeRuleEdit = mocks.counters.osanaDeltas;
		writeFileSync(
			join(fixture.repoDir, "architecture", "constraints.yaml"),
			[
				"schema_version: 1",
				"rules:",
				"  - id: ARCH-001",
				"    description: Updated UI layer rule",
				"    applies_to:",
				"      languages: [JAVA]",
				"      profiles: [java-bytecode-v1]",
				'      paths: ["src/ui/**"]',
				"    subject:",
				"      module: ui",
				"    relation: DEPENDS_ON",
				"    object:",
				"      module: persistence",
				"    effect: forbid",
				'    source: "architecture/overview.md#layers-v2"',
				"    exceptions: []",
			].join("\n"),
			"utf8",
		);
		const reviewAfterRuleEdit = await runReview({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
			store_dir: storeDir,
		});
		assert.equal(reviewAfterRuleEdit.exitCode, EXIT_OK);
		assert.notEqual((reviewAfterRuleEdit.payload as ReviewEnvelope).review_id, review.review_id);
		assert.equal(mocks.counters.osanaDeltas, deltaCountBeforeRuleEdit, "snapshot cache should be reused on rule change");

		// 8. Budget truncation produces partial outcome (exit 4) + unknown budget_reached finding
		const budgetRes = await runReview({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
			store_dir: storeDir,
			budget: { max_depth: 1, max_nodes: 20, max_edges: 1 },
		});
		assert.equal(budgetRes.exitCode, EXIT_PARTIAL);
		const budgetReview = budgetRes.payload as ReviewEnvelope;
		assert.equal(budgetReview.outcome, "partial");
		assert.ok(budgetReview.findings.some((f) => f.kind === "unknown" && f.unknown_reason === "budget_reached"));

		// 9. Missing cutoffEnforced on CodeTracker v2:
		//    - strict mode (history_fallback="none") downgrades to unknown
		//    - auto mode (default) falls back to git log -L strictly through head SHA
		mocks.flags.ctCutoffEnforced = false;
		const cutoffStrictRes = await runReview({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			history_fallback: "none",
			backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
			store_dir: storeDir,
			budget: { max_depth: 3, max_nodes: 100, max_edges: 100, max_history_entities: 5 },
		});
		assert.equal(cutoffStrictRes.exitCode, EXIT_PARTIAL);
		const cutoffStrictReview = cutoffStrictRes.payload as ReviewEnvelope;
		assert.ok(cutoffStrictReview.diagnostics.some((d) => d.code === "HISTORY_CUTOFF_UNSUPPORTED"));

		const cutoffFallbackRes = await runReview({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			history_fallback: "auto",
			backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
			store_dir: storeDir,
			budget: { max_depth: 3, max_nodes: 100, max_edges: 100, max_history_entities: 5 },
		});
		assert.equal(cutoffFallbackRes.exitCode, EXIT_PARTIAL);
		const cutoffFallbackReview = cutoffFallbackRes.payload as ReviewEnvelope;
		assert.ok(cutoffFallbackReview.diagnostics.some((d) => d.code === "HISTORY_FALLBACK_GIT_LOG"));
		assert.ok(cutoffFallbackReview.evidence.some((e) => e.kind === "git_line_history" && e.producer === "git-log-fallback"));

		// 10. Merge commit without parent strategy is rejected (exit 2)
		const mergeRejected = await runReadiness({
			cwd: fixture.repoDir,
			head: fixture.mergeSha,
			profile: "java-bytecode-v1",
			store_dir: storeDir,
		});
		assert.equal(mergeRejected.exitCode, EXIT_INVALID_INPUT);

		// 11. Path traversal in ruleset_path is rejected (exit 2)
		const traversalRes = await runReview({
			cwd: fixture.repoDir,
			base: fixture.baseSha,
			head: fixture.headSha,
			profile: "java-bytecode-v1",
			ruleset_path: "../outside.yaml",
			backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
			store_dir: storeDir,
		});
		assert.equal(traversalRes.exitCode, EXIT_INVALID_INPUT);

		// 12. Missing CodeTracker commit-coverage endpoint:
		//     - strict mode ("none") marks preparation partial (never ready)
		//     - auto mode falls back cleanly to git-log-fallback (ready with partial history coverage + warning)
		mocks.flags.ctCoverageMissingEndpoint = true;
		const storeDir2 = mkdtempSync(join(tmpdir(), "arch-review-store-nocov-"));
		const storeDir3 = mkdtempSync(join(tmpdir(), "arch-review-store-autofallback-"));
		try {
			const partialPrep = await runPrepare({
				cwd: fixture.repoDir,
				base: fixture.baseSha,
				head: fixture.headSha,
				profile: "java-bytecode-v1",
				history_fallback: "none",
				backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
				store_dir: storeDir2,
			});
			assert.equal(partialPrep.exitCode, EXIT_NOT_READY);
			const partialManifest = partialPrep.payload as PreparationManifest;
			assert.equal(partialManifest.readiness, "partial");
			assert.ok(partialManifest.history.diagnostics.some((d) => d.code === "COMMIT_COVERAGE_UNAVAILABLE"));

			const autoPrep = await runPrepare({
				cwd: fixture.repoDir,
				base: fixture.baseSha,
				head: fixture.headSha,
				profile: "java-bytecode-v1",
				history_fallback: "auto",
				backends: { osanaBaseUrl: mocks.osanaUrl, codeTrackerBaseUrl: mocks.ctUrl },
				store_dir: storeDir3,
			});
			assert.equal(autoPrep.exitCode, EXIT_OK);
			const autoManifest = autoPrep.payload as PreparationManifest;
			assert.equal(autoManifest.readiness, "ready");
			assert.equal(autoManifest.history.analyzer.analyzer_id, "git-log-fallback");
			assert.ok(autoManifest.history.diagnostics.some((d) => d.code === "HISTORY_FALLBACK_GIT_LOG"));
			assert.equal(validateProtocolDocument(autoManifest).ok, true);
		} finally {
			rmSync(storeDir2, { recursive: true, force: true });
			rmSync(storeDir3, { recursive: true, force: true });
		}
	} finally {
		await mocks.close();
		fixture.cleanup();
		rmSync(storeDir, { recursive: true, force: true });
	}
});

test("git log -L fallback isolates line ranges, enforces head cutoff, and auto-activates for TypeScript", async () => {
	const repoDir = mkdtempSync(join(tmpdir(), "arch-review-ts-gitlog-"));
	const storeDir = mkdtempSync(join(tmpdir(), "arch-review-ts-store-"));

	// Build a multi-commit TypeScript repository with two distinct functions and a post-head commit.
	git(repoDir, ["init"]);
	git(repoDir, ["config", "user.email", "test@example.com"]);
	git(repoDir, ["config", "user.name", "Test User"]);
	mkdirSync(join(repoDir, "src"), { recursive: true });

	writeFileSync(
		join(repoDir, "src", "service.ts"),
		[
			"export function fnA() {",
			"  return 1;",
			"}",
			"",
			"export function fnB() {",
			"  return 10;",
			"}",
		].join("\n") + "\n",
		"utf8",
	);
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "init fnA and fnB"]);
	const c1 = git(repoDir, ["rev-parse", "HEAD"]);

	writeFileSync(
		join(repoDir, "src", "service.ts"),
		[
			"export function fnA() {",
			"  return 1;",
			"}",
			"",
			"export function fnB() {",
			"  return 20;",
			"}",
		].join("\n") + "\n",
		"utf8",
	);
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "update fnB only"]);
	const c2 = git(repoDir, ["rev-parse", "HEAD"]);

	writeFileSync(
		join(repoDir, "src", "service.ts"),
		[
			"export function fnA() {",
			"  return 2;",
			"}",
			"",
			"export function fnB() {",
			"  return 20;",
			"}",
		].join("\n") + "\n",
		"utf8",
	);
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "update fnA at head"]);
	const headSha = git(repoDir, ["rev-parse", "HEAD"]);

	// Post-head commit touching fnA: must NEVER leak when through=headSha.
	writeFileSync(
		join(repoDir, "src", "service.ts"),
		[
			"export function fnA() {",
			"  return 999;",
			"}",
			"",
			"export function fnB() {",
			"  return 20;",
			"}",
		].join("\n") + "\n",
		"utf8",
	);
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "post-head secret future edit to fnA"]);
	const futureSha = git(repoDir, ["rev-parse", "HEAD"]);

	// Minimal Osana Py mock for typescript-node-v1 (no CodeTracker v2 configured at all!)
	const analysisId = "f".repeat(64);
	const prepared = new Set<string>();
	const osanaServer: Server = createServer((req, res) => {
		const url = new URL(req.url || "/", "http://127.0.0.1");
		const sendJson = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (req.method === "GET" && url.pathname === "/analysis/snapshots") {
			const commit = url.searchParams.get("commit") || "";
			return sendJson(200, {
				repo_id: "ts-fixture",
				resolved_sha: commit,
				profile: "typescript-node-v1",
				snapshots: prepared.has(commit)
					? [{ snapshot_id: `snap-${commit.slice(0, 8)}`, analysis_id: analysisId, state: "READY", active: true, symbols: 2, relations: 1 }]
					: [],
			});
		}
		if (req.method === "POST" && url.pathname === "/analysis/jobs") {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { repo_id: string; ref: string; profile: string };
				prepared.add(body.ref);
				sendJson(202, {
					job_id: `job-${body.ref.slice(0, 8)}`,
					repo_id: body.repo_id,
					resolved_sha: body.ref,
					profile: body.profile,
					analysis_id: analysisId,
					state: "READY",
					phase: "published",
					attempt: 1,
					snapshot_id: `snap-${body.ref.slice(0, 8)}`,
					provider_states: { jelly: "COMPLETE", ts_source: "COMPLETE" },
					diagnostics: [],
				});
			});
			return;
		}
		if (req.method === "GET" && url.pathname === "/analysis/delta") {
			return sendJson(200, {
				repo_id: "ts-fixture",
				profile: "typescript-node-v1",
				base_sha: c2,
				target_sha: headSha,
				basis: { kind: "explicit", parent: null },
				base_snapshot_id: `snap-${c2.slice(0, 8)}`,
				target_snapshot_id: `snap-${headSha.slice(0, 8)}`,
				symbols: { added: [], removed: [], updated: [] },
				relations: {
					added: [
						{
							source_id: "ts-fnA",
							target_id: "ts-helper",
							source_symbol: "service.fnA",
							target_symbol: "helper.calc",
							source_path: "src/service.ts",
							source_line: 1,
							source_end_line: 3,
							capability: { language: "typescript", relation: "CALL", subtype: "runtime_call" },
							target_semantics: "may",
						},
					],
					removed: [],
					updated: [],
				},
				ambiguous_symbol_groups: 0,
				ambiguous_relation_groups: 0,
				unavailable_sources: { base: [], target: [] },
			});
		}
		if (req.method === "POST" && url.pathname.endsWith("/query-v2")) {
			return sendJson(200, { snapshot_id: `snap-${headSha.slice(0, 8)}`, result_count: 0, results: [] });
		}
		sendJson(404, { error: "not found" });
	});

	await new Promise<void>((r) => osanaServer.listen(0, "127.0.0.1", () => r()));
	const osanaUrl = `http://127.0.0.1:${(osanaServer.address() as { port: number }).port}`;

	try {
		// 1. Direct git-history query on fnA (lines 1-3) through headSha: sees headSha and c1, NOT c2 (fnB) and NOT futureSha!
		const fnAHist = runGitLineHistory({
			cwd: repoDir,
			path: "src/service.ts",
			start_line: 1,
			end_line: 3,
			through: headSha,
		});
		assert.equal(fnAHist.exitCode, EXIT_OK);
		assert.equal(validateProtocolDocument(fnAHist.payload).ok, true);
		const histDoc = fnAHist.payload as GitLineHistoryResponse;
		assert.equal(histDoc.mode, "line_range");
		assert.equal(histDoc.cutoff_enforced, true);
		assert.deepEqual(
			histDoc.commits.map((c) => c.commit_sha),
			[headSha, c1],
		);
		assert.equal(histDoc.commits.some((c) => c.commit_sha === c2), false, "fnB-only commit must not appear in fnA line range");
		assert.equal(histDoc.commits.some((c) => c.commit_sha === futureSha), false, "post-head commit must never leak");

		// 2. Truncation check with max_commits=1
		const truncHist = runGitLineHistory({
			cwd: repoDir,
			path: "src/service.ts",
			start_line: 1,
			end_line: 3,
			through: headSha,
			max_commits: 1,
		});
		assert.equal(truncHist.exitCode, EXIT_OK);
		assert.equal((truncHist.payload as GitLineHistoryResponse).truncated, true);

		// 3. Path traversal and invalid line range rejected
		const badPath = runGitLineHistory({ cwd: repoDir, path: "../outside.ts", start_line: 1, end_line: 2, through: headSha });
		assert.equal(badPath.exitCode, EXIT_INVALID_INPUT);
		const badLines = runGitLineHistory({ cwd: repoDir, path: "src/service.ts", start_line: 5, end_line: 2, through: headSha });
		assert.equal(badLines.exitCode, EXIT_INVALID_INPUT);

		// 4. TypeScript prepare + review auto-selects git-log-fallback without CodeTracker v2
		const prep = await runPrepare({
			cwd: repoDir,
			base: c2,
			head: headSha,
			profile: "typescript-node-v1",
			backends: { osanaBaseUrl: osanaUrl },
			store_dir: storeDir,
		});
		assert.equal(prep.exitCode, EXIT_OK);
		const manifest = prep.payload as PreparationManifest;
		assert.equal(manifest.readiness, "ready");
		assert.equal(manifest.history.analyzer.analyzer_id, "git-log-fallback");
		assert.equal(manifest.history.cutoff_enforced, true);
		assert.equal(validateProtocolDocument(manifest).ok, true);

		const rev = await runReview({
			cwd: repoDir,
			base: c2,
			head: headSha,
			profile: "typescript-node-v1",
			backends: { osanaBaseUrl: osanaUrl },
			store_dir: storeDir,
		});
		assert.equal(rev.exitCode, EXIT_OK);
		const review = rev.payload as ReviewEnvelope;
		assert.equal(validateProtocolDocument(review).ok, true);
		assert.ok(review.diagnostics.some((d) => d.code === "HISTORY_FALLBACK_GIT_LOG"));
		const gitEv = review.evidence.find((e) => e.kind === "git_line_history" && e.producer === "git-log-fallback");
		assert.ok(gitEv, "expected git_line_history evidence from git-log-fallback");
		assert.equal(gitEv.summary.includes(futureSha.slice(0, 8)), false, "post-head commit must not leak into review evidence");
	} finally {
		await new Promise<void>((r) => osanaServer.close(() => r()));
		rmSync(repoDir, { recursive: true, force: true });
		rmSync(storeDir, { recursive: true, force: true });
	}
});
