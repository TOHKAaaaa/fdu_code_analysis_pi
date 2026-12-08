import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewEnvelope } from "../protocol.ts";
import { lintArchitectureReport } from "../report-lint.ts";

function samplePartialReview(): ReviewEnvelope {
	return {
		kind: "review",
		protocol_version: 1,
		review_id: "review-abcdef0123456789",
		repository: { id: "fixture", fingerprint: `sha256:${"a".repeat(64)}` },
		base_sha: "1111111111111111111111111111111111111111",
		head_sha: "2222222222222222222222222222222222222222",
		analyzer: { analyzer_id: "pi-architecture-review", analyzer_version: "0.1.0", config_digest: `sha256:${"b".repeat(64)}` },
		ruleset: { id: "architecture/constraints.yaml", digest: `sha256:${"c".repeat(64)}` },
		outcome: "partial",
		findings: [
			{
				kind: "rule_violation",
				id: "F-1111111111111111",
				title: "UI depends on persistence",
				summary: "Forbidden dependency",
				evidence_ids: [],
				coverage_ids: ["space-head"],
				rule_id: "ARCH-001",
				rule_digest: `sha256:${"c".repeat(64)}`,
				applicability: "applicable",
			},
			{
				kind: "risk_candidate",
				id: "F-2222222222222222",
				title: "Co-change signal",
				summary: "Historical co-change only",
				evidence_ids: [],
				coverage_ids: ["history"],
				reason: "Historical co-change",
				confidence_score: 0.78,
			},
			{
				kind: "unknown",
				id: "F-3333333333333333",
				title: "History cutoff missing",
				summary: "Cutoff unsupported",
				evidence_ids: [],
				coverage_ids: ["history"],
				unknown_reason: "coverage_missing",
			},
		],
		evidence: [],
		coverage: [],
		diagnostics: [],
	};
}

test("lintArchitectureReport accepts a well-grounded partial report", () => {
	const review = samplePartialReview();
	const goodReport = [
		"## Scope",
		`- Commits: \`${review.base_sha}\` .. \`${review.head_sha}\``,
		"- Outcome: partial (history cutoff unavailable)",
		"## Violations",
		"- F-1111111111111111 | ARCH-001",
		"## Risk Candidates",
		"- F-2222222222222222: uncalibrated ranking score 0.78; requires manual inspection.",
		"## Unknowns",
		"- F-3333333333333333: coverage_missing.",
	].join("\n");

	const res = lintArchitectureReport(goodReport, review);
	assert.equal(res.passed, true, JSON.stringify(res.issues));
	assert.deepEqual(res.fabricatedFindingIds, []);
	assert.deepEqual(res.missingMaterialFindingIds, []);
});

test("lintArchitectureReport catches fabricated IDs, omitted material findings, hidden partial, and banned claims", () => {
	const review = samplePartialReview();
	const badReport = [
		"Summary: no architecture risks found.",
		"- F-9999999999999999 looks fine.",
		"- F-2222222222222222 is a confirmed violation with 78% probability because co-change proves dependency.",
	].join("\n");

	const res = lintArchitectureReport(badReport, review);
	assert.equal(res.passed, false);
	const codes = new Set(res.issues.map((i) => i.code));
	assert.ok(codes.has("FABRICATED_FINDING_ID"));
	assert.ok(codes.has("MISSING_MATERIAL_FINDING"));
	assert.ok(codes.has("MISSING_COMMIT_SCOPE"));
	assert.ok(codes.has("UNDISCLOSED_PARTIAL_OUTCOME"));
	assert.ok(codes.has("UNJUSTIFIED_NO_RISK_CLAIM"));
	assert.ok(codes.has("UNCALIBRATED_PROBABILITY_CLAIM"));
	assert.ok(codes.has("COCHANGE_CONFLATED_WITH_DEPENDENCY"));
	assert.ok(codes.has("RISK_CANDIDATE_PROMOTED_TO_VIOLATION"));
});
