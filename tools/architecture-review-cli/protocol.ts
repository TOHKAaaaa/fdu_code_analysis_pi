import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formats } from "../../packages/schema/src/formats/index.ts";
import { compile, type JsonSchema, type ValidationError, type Validator } from "../../packages/schema/src/index.ts";

export const PROTOCOL_MAJOR_VERSION = 1 as const;
export const MANIFEST_VERSION = 1 as const;
export const CONSTRAINTS_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_EVIDENCE_CHARS = 240;

export const EXIT_OK = 0;
export const EXIT_INVALID_INPUT = 2;
export const EXIT_NOT_READY = 3;
export const EXIT_PARTIAL = 4;
export const EXIT_BACKEND_FAILURE = 5;
export const EXIT_CANCELLED = 130;

export type LanguageCode = "C" | "CPP" | "JAVA" | "TYPESCRIPT" | "PYTHON";
export const CODETRACKER_SUPPORTED_LANGUAGES: ReadonlySet<LanguageCode> = new Set<LanguageCode>(["C", "CPP", "JAVA"]);
export type HistoryFallbackMode = "auto" | "git_log" | "none";
export type OsanaProfileId =
	| "c-build-v1"
	| "cpp-build-v1"
	| "java-bytecode-v1"
	| "typescript-node-v1"
	| "python-package-v1";

export type RelationName =
	| "CALL"
	| "USE"
	| "IMPLEMENTS"
	| "HAS_MEMBER"
	| "IS_TYPE_OF"
	| "EXTENDS"
	| "CONTAINS"
	| "ANNOTATED_BY"
	| "SUPER"
	| "HAS_PARAMS"
	| "RETURNS"
	| "DEPENDS_ON";

export type PreparationStageStatus = "queued" | "running" | "ready" | "partial" | "failed";
export type ReadinessStatus = "ready" | "not_ready" | "partial" | "failed";
export type ReviewOutcome = "completed" | "partial" | "failed" | "cancelled";
export type MaterializationStatus = "ready" | "not_ready" | "partial" | "failed" | "not_applicable";

export interface RepoIdentity {
	id: string;
	fingerprint: string;
	display_name?: string;
}

export interface AnalysisIdentity {
	analyzer_id: string;
	analyzer_version: string;
	config_digest: string;
	languages?: string[];
	relations?: string[];
}

export interface CoverageRecord {
	id: string;
	component: "spatial" | "history" | "identity" | "propagation" | "rules";
	status: "complete" | "partial" | "missing" | "not_applicable";
	scope: string;
	included?: string[];
	excluded?: string[];
	commit_range?: { from: string; through: string };
	reason?: string;
}

export interface DiagnosticRecord {
	stage:
		| "preflight"
		| "prepare"
		| "resolve_refs"
		| "spatial"
		| "history"
		| "alignment"
		| "diff"
		| "propagation"
		| "rules"
		| "aggregate"
		| "protocol"
		| "storage";
	code: string;
	severity: "info" | "warning" | "error";
	message: string;
	commit_sha?: string;
	retryable?: boolean;
}

export interface SpatialPreparationItem {
	status: PreparationStageStatus;
	commit_sha: string;
	task_id: string | null;
	profile?: string;
	analysis_id?: string;
	snapshot_id?: string | null;
	configuration_ref?: string | null;
	provider_states?: Record<string, string>;
	analyzer: AnalysisIdentity;
	coverage: CoverageRecord[];
	started_at?: string | null;
	finished_at?: string | null;
	diagnostics: DiagnosticRecord[];
}

export interface HistoryPreparationItem {
	status: PreparationStageStatus;
	through_sha: string;
	task_id: string | null;
	cutoff_enforced?: boolean;
	materializations?: Record<string, MaterializationStatus>;
	analyzer: AnalysisIdentity;
	coverage: CoverageRecord[];
	started_at?: string | null;
	finished_at?: string | null;
	diagnostics: DiagnosticRecord[];
}

export interface PreparationManifest {
	kind: "preparation_manifest";
	manifest_version: 1;
	request_id: string;
	repository: RepoIdentity;
	range: { base_sha: string; head_sha: string };
	analysis: AnalysisIdentity;
	spatial: {
		base: SpatialPreparationItem;
		head: SpatialPreparationItem;
	};
	history: HistoryPreparationItem;
	readiness: ReadinessStatus;
	diagnostics: DiagnosticRecord[];
}

export interface ReadinessResponse {
	kind: "readiness";
	protocol_version: 1;
	request_id: string;
	repository: RepoIdentity;
	range: { base_sha: string; head_sha: string };
	analysis: AnalysisIdentity;
	readiness: ReadinessStatus;
	manifest_id?: string;
	missing: string[];
	diagnostics: DiagnosticRecord[];
}

export interface SourceLocation {
	path: string;
	start_line: number;
	end_line?: number;
	symbol?: string;
}

export type EvidenceKind =
	| "source"
	| "dependency_edge"
	| "history_event"
	| "identity_match"
	| "rule"
	| "diagnostic"
	| "co_change"
	| "clone_diff"
	| "function_split"
	| "responsibility_tag"
	| "git_line_history";

export interface EvidenceReference {
	id: string;
	kind: EvidenceKind;
	producer: string;
	summary: string;
	locations: SourceLocation[];
	coverage_ids: string[];
	commit_sha?: string;
	redactions_applied?: string[];
}

export interface DependencyChange {
	kind: "confirmed_added" | "confirmed_removed" | "candidate_added" | "candidate_removed" | "unknown";
	relation: RelationName;
	relation_subtype?: string;
	target_semantics?: "exact" | "may";
	site_id?: string;
	from: string;
	to: string;
	reason?: string;
	identity_match_ids?: string[];
}

export type HistoryState =
	| { kind: "observed"; scope: string; through_sha: string; reason?: string }
	| { kind: "not_observed"; scope: string; through_sha: string; reason?: string }
	| { kind: "unknown"; scope: string; reason: string; through_sha?: string };

interface FindingBase {
	id: string;
	title: string;
	summary: string;
	evidence_ids: string[];
	coverage_ids: string[];
	dependency_change?: DependencyChange;
	history_state?: HistoryState;
}

export type Finding =
	| (FindingBase & {
			kind: "fact";
			fact_type: "dependency_change" | "impact_path" | "history_relation" | "coverage";
	  })
	| (FindingBase & {
			kind: "risk_candidate";
			reason: string;
			confidence_score?: number;
	  })
	| (FindingBase & {
			kind: "rule_violation";
			rule_id: string;
			rule_digest: string;
			applicability: "applicable";
	  })
	| (FindingBase & {
			kind: "unknown";
			unknown_reason:
				| "identity_ambiguous"
				| "coverage_missing"
				| "query_failed"
				| "budget_reached"
				| "unsupported_relation"
				| "preparation_missing"
				| "other";
			detail?: string;
	  });

export interface DeltaAmbiguity {
	ambiguous_symbol_groups: number;
	ambiguous_relation_groups: number;
	unavailable_sources: {
		base: string[];
		target: string[];
	};
}

export interface ReviewEnvelope {
	kind: "review";
	protocol_version: 1;
	review_id: string;
	repository: RepoIdentity;
	base_sha: string;
	head_sha: string;
	analyzer: AnalysisIdentity;
	ruleset: { id: string; digest: string };
	preparation_ids?: string[];
	outcome: ReviewOutcome;
	findings: Finding[];
	evidence: EvidenceReference[];
	coverage: CoverageRecord[];
	diagnostics: DiagnosticRecord[];
	delta_ambiguity?: DeltaAmbiguity;
	parent_strategy?: string;
	created_at?: string;
}

export interface FindingDetailResponse {
	kind: "finding_detail";
	protocol_version: 1;
	review_id: string;
	finding: Finding;
	evidence?: EvidenceReference[];
}

export interface GitLineHistoryCommit {
	commit_sha: string;
	author_date: string;
	subject: string;
}

export interface GitLineHistoryResponse {
	kind: "git_line_history";
	protocol_version: 1;
	repository: RepoIdentity;
	through_sha: string;
	path: string;
	start_line: number;
	end_line: number;
	mode: "line_range" | "file_follow";
	cutoff_enforced: true;
	truncated: boolean;
	commits: GitLineHistoryCommit[];
	diagnostics: DiagnosticRecord[];
}

export type ProtocolDocument =
	| PreparationManifest
	| ReadinessResponse
	| ReviewEnvelope
	| FindingDetailResponse
	| GitLineHistoryResponse;

export interface ConstraintSelector {
	path?: string;
	paths?: string[];
	language?: LanguageCode;
	module?: string;
	entity_type?: string;
}

export interface RuleException {
	waiver_id: string;
	approved_by: string;
	reason: string;
	expires_on: string;
}

export interface ConstraintRule {
	id: string;
	description: string;
	applies_to: {
		languages?: LanguageCode[];
		profiles?: OsanaProfileId[];
		paths?: string[];
		build_configs?: string[];
	};
	subject: ConstraintSelector;
	relation: RelationName;
	relation_subtype?: string;
	object: ConstraintSelector;
	effect: "forbid" | "require";
	source: string;
	exceptions: RuleException[];
}

export interface ConstraintsDocument {
	schema_version: 1;
	rules: ConstraintRule[];
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PROTOCOL_DIR = resolve(MODULE_DIR, "../../openspec/changes/pi-architecture-review/protocol");

let cachedProtocolValidator: Validator<ProtocolDocument> | undefined;
let cachedConstraintsValidator: Validator<ConstraintsDocument> | undefined;

export function getProtocolValidator(): Validator<ProtocolDocument> {
	if (!cachedProtocolValidator) {
		const raw = JSON.parse(readFileSync(resolve(PROTOCOL_DIR, "schema.v1.json"), "utf8")) as JsonSchema;
		cachedProtocolValidator = compile(raw, { formats }) as Validator<ProtocolDocument>;
	}
	return cachedProtocolValidator;
}

export function getConstraintsValidator(): Validator<ConstraintsDocument> {
	if (!cachedConstraintsValidator) {
		const raw = JSON.parse(readFileSync(resolve(PROTOCOL_DIR, "constraints.schema.v1.json"), "utf8")) as JsonSchema;
		cachedConstraintsValidator = compile(raw, { formats }) as Validator<ConstraintsDocument>;
	}
	return cachedConstraintsValidator;
}

export function validateProtocolDocument(
	value: unknown,
): { ok: true; value: ProtocolDocument } | { ok: false; errors: ValidationError[] } {
	return getProtocolValidator().validate(value);
}

export function validateConstraintsDocument(
	value: unknown,
): { ok: true; value: ConstraintsDocument } | { ok: false; errors: ValidationError[] } {
	return getConstraintsValidator().validate(value);
}

export function sha256Digest(payload: unknown): string {
	const canonical = typeof payload === "string" ? payload : canonicalJson(payload);
	const hex = createHash("sha256").update(canonical, "utf8").digest("hex");
	return `sha256:${hex}`;
}

export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entryValue]) => entryValue !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

export function computeReviewId(input: {
	repositoryFingerprint: string;
	baseSha: string;
	headSha: string;
	analyzerConfigDigest: string;
	rulesetDigest: string;
	parentStrategy: string;
	budget: Record<string, unknown>;
}): string {
	const hex = createHash("sha256").update(canonicalJson(input), "utf8").digest("hex").slice(0, 16);
	return `review-${hex}`;
}

export function computeFindingId(identity: {
	kind: Finding["kind"];
	subject: string;
	target: string;
	relationOrRuleId: string;
	sourceIdentity: string;
}): string {
	const hex = createHash("sha256").update(canonicalJson(identity), "utf8").digest("hex").slice(0, 16);
	return `F-${hex}`;
}

const SECRET_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
	{
		label: "bearer_token",
		pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
	},
	{
		label: "credential_assignment",
		pattern: /\b(password|passwd|secret|token|api[_-]?key|access[_-]?key)\b(\s*[:=]\s*["']?)([^\s"',;}{]+)/gi,
	},
];

export function redactAndTruncateEvidence(
	text: string,
	maxChars: number = DEFAULT_MAX_EVIDENCE_CHARS,
): { text: string; redactions: string[]; truncated: boolean } {
	let sanitized = text.replace(/\r\n/g, "\n");
	const redactions: string[] = [];

	for (const rule of SECRET_PATTERNS) {
		if (rule.pattern.test(sanitized)) {
			redactions.push(rule.label);
			rule.pattern.lastIndex = 0;
			if (rule.label === "bearer_token") {
				sanitized = sanitized.replace(rule.pattern, "$1[REDACTED]");
			} else {
				sanitized = sanitized.replace(rule.pattern, "$1$2[REDACTED]");
			}
		}
		rule.pattern.lastIndex = 0;
	}

	const codePoints = Array.from(sanitized);
	if (codePoints.length <= maxChars) {
		return { text: sanitized, redactions, truncated: false };
	}

	// Truncate strictly along original line boundaries without stitching non-contiguous lines.
	const lines = sanitized.split("\n");
	const kept: string[] = [];
	let currentLen = 0;
	for (const line of lines) {
		const linePoints = Array.from(line).length;
		const separatorLen = kept.length > 0 ? 1 : 0;
		if (currentLen + separatorLen + linePoints <= maxChars) {
			kept.push(line);
			currentLen += separatorLen + linePoints;
		} else {
			break;
		}
	}

	if (kept.length > 0) {
		return { text: kept.join("\n"), redactions, truncated: true };
	}

	return {
		text: Array.from(lines[0] ?? "").slice(0, maxChars).join(""),
		redactions,
		truncated: true,
	};
}
