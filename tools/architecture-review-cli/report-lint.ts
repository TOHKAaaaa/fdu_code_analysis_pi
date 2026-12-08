import type { ReviewEnvelope } from "./protocol.ts";

export interface ReportLintIssue {
	code:
		| "FABRICATED_FINDING_ID"
		| "MISSING_MATERIAL_FINDING"
		| "MISSING_COMMIT_SCOPE"
		| "UNDISCLOSED_PARTIAL_OUTCOME"
		| "UNJUSTIFIED_NO_RISK_CLAIM"
		| "UNCALIBRATED_PROBABILITY_CLAIM"
		| "COCHANGE_CONFLATED_WITH_DEPENDENCY"
		| "RISK_CANDIDATE_PROMOTED_TO_VIOLATION";
	severity: "error" | "warning";
	message: string;
}

export interface ReportLintResult {
	passed: boolean;
	citedFindingIds: string[];
	missingMaterialFindingIds: string[];
	fabricatedFindingIds: string[];
	issues: ReportLintIssue[];
}

const FINDING_ID_REGEX = /\bF-[0-9a-f]{16}\b/g;

const BANNED_PROBABILITY_PATTERNS: ReadonlyArray<RegExp> = [
	/confidence[_\s-]*score[^.\n]{0,40}\b(probability|likelihood|chance)\b/i,
	/\b\d{1,3}(?:\.\d+)?%\s*(?:probability|chance|confidence)\b/i,
	/(?:置信度|分数|评分)[^。\n]{0,20}(?:概率|把握)/,
];

const BANNED_COCHANGE_DEPENDENCY_PATTERNS: ReadonlyArray<RegExp> = [
	/co-?change[^.\n]{0,40}\b(?:proves?|means?)\b[^.\n]{0,40}\b(?:call|depends?\s+on|dependency)\b/i,
	/(?:共变|协同变更)[^。\n]{0,20}(?:证明|说明|等同于|就是)[^。\n]{0,20}(?:调用|依赖关系)/,
];

const BANNED_NO_RISK_PATTERNS: ReadonlyArray<RegExp> = [
	/\bno architecture risks?\b/i,
	/\bfree of architecture (?:issues|risks|violations)\b/i,
	/没有(?:任何)?架构(?:风险|问题)/,
	/不存在(?:任何)?架构(?:风险|违规)/,
];

export function lintArchitectureReport(reportMarkdown: string, review: ReviewEnvelope): ReportLintResult {
	const issues: ReportLintIssue[] = [];
	const knownIds = new Set(review.findings.map((f) => f.id));
	const citedMatches = reportMarkdown.match(FINDING_ID_REGEX) ?? [];
	const citedFindingIds = [...new Set(citedMatches)];

	const fabricatedFindingIds = citedFindingIds.filter((id) => !knownIds.has(id));
	for (const id of fabricatedFindingIds) {
		issues.push({
			code: "FABRICATED_FINDING_ID",
			severity: "error",
			message: `Report cites finding ID ${id}, which does not exist in review ${review.review_id}.`,
		});
	}

	const materialFindings = review.findings.filter((f) => f.kind === "rule_violation" || f.kind === "unknown");
	const missingMaterialFindingIds = materialFindings
		.filter((f) => !citedFindingIds.includes(f.id))
		.map((f) => f.id);
	for (const id of missingMaterialFindingIds) {
		issues.push({
			code: "MISSING_MATERIAL_FINDING",
			severity: "error",
			message: `Material finding ${id} from review ${review.review_id} is not cited in the report.`,
		});
	}

	const basePrefix = review.base_sha.slice(0, 12);
	const headPrefix = review.head_sha.slice(0, 12);
	if (!reportMarkdown.includes(basePrefix) || !reportMarkdown.includes(headPrefix)) {
		issues.push({
			code: "MISSING_COMMIT_SCOPE",
			severity: "error",
			message: `Report must state the exact base (${basePrefix}...) and head (${headPrefix}...) commit scope.`,
		});
	}

	if (review.outcome === "partial") {
		const disclosesPartial = /\bpartial\b|部分完成|不完整|覆盖不足|截断/i.test(reportMarkdown);
		if (!disclosesPartial) {
			issues.push({
				code: "UNDISCLOSED_PARTIAL_OUTCOME",
				severity: "error",
				message: "Review outcome is partial, but the report does not disclose incomplete or truncated coverage.",
			});
		}
	}

	if (review.outcome !== "completed" || review.findings.length === 0) {
		for (const pattern of BANNED_NO_RISK_PATTERNS) {
			if (pattern.test(reportMarkdown)) {
				issues.push({
					code: "UNJUSTIFIED_NO_RISK_CLAIM",
					severity: "error",
					message:
						'Report makes an absolute "no architecture risks" claim; use "no findings in the reported scope" and state coverage limits.',
				});
				break;
			}
		}
	}

	for (const pattern of BANNED_PROBABILITY_PATTERNS) {
		if (pattern.test(reportMarkdown)) {
			issues.push({
				code: "UNCALIBRATED_PROBABILITY_CLAIM",
				severity: "error",
				message: "Uncalibrated confidence_score must be described as a ranking score, never a calibrated probability.",
			});
			break;
		}
	}

	for (const pattern of BANNED_COCHANGE_DEPENDENCY_PATTERNS) {
		if (pattern.test(reportMarkdown)) {
			issues.push({
				code: "COCHANGE_CONFLATED_WITH_DEPENDENCY",
				severity: "error",
				message: "Co-change is a co-occurrence signal and must not be claimed as proof of a call or dependency relation.",
			});
			break;
		}
	}

	for (const candidate of review.findings) {
		if (candidate.kind !== "risk_candidate") continue;
		const idPos = reportMarkdown.indexOf(candidate.id);
		if (idPos === -1) continue;
		const windowText = reportMarkdown.slice(Math.max(0, idPos - 80), Math.min(reportMarkdown.length, idPos + 160));
		if (/\bconfirmed\s+(?:rule\s+)?violation\b|确认违规|确定违规/i.test(windowText)) {
			issues.push({
				code: "RISK_CANDIDATE_PROMOTED_TO_VIOLATION",
				severity: "error",
				message: `Risk candidate ${candidate.id} is described as a confirmed violation near its citation.`,
			});
		}
	}

	return {
		passed: issues.every((issue) => issue.severity !== "error"),
		citedFindingIds,
		missingMaterialFindingIds,
		fabricatedFindingIds,
		issues,
	};
}
