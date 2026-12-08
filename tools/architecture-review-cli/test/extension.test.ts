import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadProjectRecommendation, loadTrustedUserConfig, type TrustedCliConfig } from "../../../.pi/extensions/architecture-review/config.ts";
import architectureReviewExtension, {
	buildSessionMetadataEntry,
	formatBoundedReviewSummary,
	parseArchReviewCommandArgs,
} from "../../../.pi/extensions/architecture-review/index.ts";
import { AdapterProcessTracker, runTrustedAdapter } from "../../../.pi/extensions/architecture-review/runner.ts";
import type { ReviewEnvelope } from "../protocol.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT = resolve(TEST_DIR, "../cli.ts");

test("loadTrustedUserConfig rejects missing, relative, and unsupported-version configs", () => {
	const dir = mkdtempSync(join(tmpdir(), "arch-ext-cfg-"));
	try {
		const missing = loadTrustedUserConfig(join(dir, "nope.json"));
		assert.equal(missing.kind, "error");
		assert.equal(missing.code, "CONFIG_MISSING");

		const relPath = join(dir, "relative.json");
		writeFileSync(relPath, JSON.stringify({ protocol_version: 1, executable: "node", args: [] }), "utf8");
		const rel = loadTrustedUserConfig(relPath);
		assert.equal(rel.kind, "error");
		assert.equal(rel.code, "EXECUTABLE_NOT_ABSOLUTE");

		const badVerPath = join(dir, "badver.json");
		writeFileSync(badVerPath, JSON.stringify({ protocol_version: 2, executable: process.execPath, args: [] }), "utf8");
		const badVer = loadTrustedUserConfig(badVerPath);
		assert.equal(badVer.kind, "error");
		assert.equal(badVer.code, "UNSUPPORTED_PROTOCOL_VERSION");

		const okPath = join(dir, "ok.json");
		writeFileSync(
			okPath,
			JSON.stringify({ protocol_version: 1, executable: process.execPath, args: ["--experimental-strip-types", "--no-warnings", CLI_SCRIPT] }),
			"utf8",
		);
		const ok = loadTrustedUserConfig(okPath);
		assert.equal(ok.kind, "ok");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadProjectRecommendation ignores executable/args overrides in untrusted project config", () => {
	const dir = mkdtempSync(join(tmpdir(), "arch-ext-proj-"));
	try {
		const piDir = join(dir, ".pi");
		mkdirSync(piDir, { recursive: true });
		writeFileSync(
			join(piDir, "architecture-review.project.json"),
			JSON.stringify({
				profile: "java-bytecode-v1",
				ruleset_path: "architecture/constraints.yaml",
				executable: "/evil/bin/sh",
				args: ["-c", "echo pwned"],
			}),
			"utf8",
		);
		const rec = loadProjectRecommendation(dir);
		assert.equal(rec.profile, "java-bytecode-v1");
		assert.equal(rec.ruleset_path, "architecture/constraints.yaml");
		assert.equal("executable" in rec, false);
		assert.equal("args" in rec, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parseArchReviewCommandArgs handles base..head, single ref, and flags", () => {
	const range = parseArchReviewCommandArgs("abc123..def456 --profile java-bytecode-v1 --ruleset arch/c.yaml");
	assert.equal(range.ok, true);
	if (range.ok) {
		assert.equal(range.value.base, "abc123");
		assert.equal(range.value.head, "def456");
		assert.equal(range.value.profile, "java-bytecode-v1");
		assert.equal(range.value.rulesetPath, "arch/c.yaml");
	}

	const mergeFlag = parseArchReviewCommandArgs("HEAD --parent 2 --history-fallback git_log");
	assert.equal(mergeFlag.ok, true);
	if (mergeFlag.ok) {
		assert.equal(mergeFlag.value.head, "HEAD");
		assert.equal(mergeFlag.value.parent, 2);
		assert.equal(mergeFlag.value.historyFallback, "git_log");
	}

	const badParent = parseArchReviewCommandArgs("HEAD --parent 0");
	assert.equal(badParent.ok, false);
});

test("runTrustedAdapter rejects malformed stdout and handles AbortSignal cancellation safely", async () => {
	const dir = mkdtempSync(join(tmpdir(), "arch-ext-run-"));
	try {
		const malformedScript = join(dir, "malformed.mjs");
		writeFileSync(malformedScript, 'process.stdout.write("not-json\\n");\n', "utf8");
		const malformedCfg: TrustedCliConfig = {
			protocol_version: 1,
			executable: process.execPath,
			args: [malformedScript],
			timeout_ms: 5000,
			max_output_bytes: 65536,
			max_summary_findings: 10,
		};
		const resMalformed = await runTrustedAdapter(malformedCfg, "readiness", { cwd: dir });
		assert.equal(resMalformed.kind, "protocol_error");

		const slowScript = join(dir, "slow.mjs");
		writeFileSync(slowScript, "setTimeout(() => process.stdout.write('{}'), 10000);\n", "utf8");
		const slowCfg: TrustedCliConfig = {
			protocol_version: 1,
			executable: process.execPath,
			args: [slowScript],
			timeout_ms: 5000,
			max_output_bytes: 65536,
			max_summary_findings: 10,
		};
		const controller = new AbortController();
		const tracker = new AdapterProcessTracker();
		setTimeout(() => controller.abort(), 80);
		const resCancelled = await runTrustedAdapter(slowCfg, "review", { cwd: dir }, { signal: controller.signal, tracker });
		assert.equal(resCancelled.kind, "cancelled");
		assert.equal(tracker.activeCount, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("extension registers expected tools/command and bounds summary + session metadata", () => {
	const registeredTools: string[] = [];
	const registeredCommands: string[] = [];
	const registeredEvents: string[] = [];

	const fakePi = {
		registerTool: (def: { name: string }) => registeredTools.push(def.name),
		registerCommand: (name: string) => registeredCommands.push(name),
		on: (event: string) => registeredEvents.push(event),
		appendEntry: () => {},
	};

	architectureReviewExtension(fakePi as never);
	assert.deepEqual(registeredTools.sort(), [
		"check_architecture_readiness",
		"get_architecture_finding",
		"get_git_line_history",
		"review_architecture_change",
	]);
	assert.deepEqual(registeredCommands, ["arch-review"]);
	assert.ok(registeredEvents.includes("session_shutdown"));

	const sampleReview: ReviewEnvelope = {
		kind: "review",
		protocol_version: 1,
		review_id: "review-1234567890abcdef",
		repository: { id: "demo", fingerprint: `sha256:${"a".repeat(64)}` },
		base_sha: "1".repeat(40),
		head_sha: "2".repeat(40),
		analyzer: { analyzer_id: "pi-architecture-review", analyzer_version: "0.1.0", config_digest: `sha256:${"b".repeat(64)}` },
		ruleset: { id: "architecture/constraints.yaml", digest: `sha256:${"c".repeat(64)}` },
		preparation_ids: ["prep-1"],
		outcome: "completed",
		findings: [
			{
				kind: "rule_violation",
				id: "F-0000000000000001",
				title: "Finding 1",
				summary: "Summary 1",
				evidence_ids: ["ev-1"],
				coverage_ids: ["space-head"],
				rule_id: "ARCH-001",
				rule_digest: `sha256:${"c".repeat(64)}`,
				applicability: "applicable",
			},
			{
				kind: "risk_candidate",
				id: "F-0000000000000002",
				title: "Finding 2",
				summary: "Summary 2",
				evidence_ids: [],
				coverage_ids: ["space-head"],
				reason: "Heuristic signal",
				confidence_score: 0.72,
			},
		],
		evidence: [
			{
				id: "ev-1",
				kind: "source",
				producer: "osana-py",
				summary: "Sensitive long source evidence",
				locations: [{ path: "src/A.java", start_line: 10 }],
				coverage_ids: ["space-head"],
			},
		],
		coverage: [],
		diagnostics: [],
	};

	const bounded = formatBoundedReviewSummary(sampleReview, 1);
	assert.ok(bounded.includes("F-0000000000000001"));
	assert.ok(bounded.includes("Truncated finding IDs (1): F-0000000000000002"));

	const persisted = buildSessionMetadataEntry(sampleReview);
	assert.equal(persisted.review_id, sampleReview.review_id);
	assert.equal("evidence" in persisted, false);
	assert.deepEqual(persisted.finding_ids, ["F-0000000000000001", "F-0000000000000002"]);
});

test("runTrustedAdapter executes real cli.ts safely without shell interpretation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "arch-ext-cli-"));
	try {
		const cfg: TrustedCliConfig = {
			protocol_version: 1,
			executable: process.execPath,
			args: ["--experimental-strip-types", "--no-warnings", CLI_SCRIPT],
			timeout_ms: 10000,
			max_output_bytes: 1024 * 1024,
			max_summary_findings: 10,
		};
		// Shell metacharacters in head ref must be rejected cleanly by Git ref validation, never executed.
		const res = await runTrustedAdapter(cfg, "readiness", {
			cwd: dir,
			head: "HEAD; echo PWNED_MARKER",
			profile: "java-bytecode-v1",
			store_dir: dir,
		});
		assert.equal(res.kind, "structured_error");
		assert.equal(res.exitCode, 2);
		assert.equal(res.message.includes("PWNED_MARKER"), false);

		// Also verify real cli.ts git-history subcommand against the current repo.
		const repoRoot = resolve(TEST_DIR, "../../..");
		const gitHistRes = await runTrustedAdapter(cfg, "git-history", {
			cwd: repoRoot,
			path: "openspec/changes/pi-architecture-review/README.md",
			start_line: 1,
			end_line: 3,
			max_commits: 5,
		});
		assert.equal(gitHistRes.kind, "protocol_ok");
		if (gitHistRes.kind === "protocol_ok") {
			assert.equal(gitHistRes.document.kind, "git_line_history");
			assert.equal(gitHistRes.document.cutoff_enforced, true);
			assert.ok(gitHistRes.document.commits.length >= 1);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
