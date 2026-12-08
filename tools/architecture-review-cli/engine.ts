import {
	type BackendEndpoints,
	CodeTrackerClient,
	normalizeMaterializationStatus,
	OsanaClient,
	type OsanaDeltaRelation,
	type OsanaDeltaResponse,
	type PropagationBudget,
	type PropagationEdge,
	propagateImpact,
} from "./backends.ts";
import {
	byteRangeToLineRange,
	listRangeCommits,
	queryGitLineHistory,
	resolveCommitTarget,
	resolveSingleCommitSha,
} from "./git.ts";
import {
	type AnalysisIdentity,
	CODETRACKER_SUPPORTED_LANGUAGES,
	computeFindingId,
	computeReviewId,
	type CoverageRecord,
	type DependencyChange,
	type DiagnosticRecord,
	EXIT_BACKEND_FAILURE,
	EXIT_INVALID_INPUT,
	EXIT_NOT_READY,
	EXIT_OK,
	EXIT_PARTIAL,
	type EvidenceReference,
	type Finding,
	type FindingDetailResponse,
	type GitLineHistoryResponse,
	type HistoryFallbackMode,
	type HistoryState,
	type LanguageCode,
	type MaterializationStatus,
	type OsanaProfileId,
	type PreparationManifest,
	type ReadinessResponse,
	redactAndTruncateEvidence,
	type RelationName,
	type ReviewEnvelope,
	sha256Digest,
} from "./protocol.ts";
import { DEFAULT_RULES_PATH, evaluateRule, loadAndValidateRules, normalizeLanguageCode } from "./rules.ts";
import { LocalArchitectureStore, type ReviewCacheKey, type SnapshotCacheKey } from "./storage.ts";

export interface CliActionResult {
	exitCode: number;
	payload: unknown;
}

export interface PrepareRequest {
	cwd: string;
	repo_id?: string;
	base?: string;
	head?: string;
	parent?: number;
	profile: OsanaProfileId;
	configuration_ref?: string;
	analyzer_version?: string;
	history_fallback?: HistoryFallbackMode;
	backends: BackendEndpoints;
	store_dir?: string;
	poll_interval_ms?: number;
	max_poll_attempts?: number;
}

export interface ReadinessRequest {
	cwd: string;
	repo_id?: string;
	base?: string;
	head?: string;
	parent?: number;
	profile: OsanaProfileId;
	configuration_ref?: string;
	analyzer_version?: string;
	backends?: BackendEndpoints;
	store_dir?: string;
}

export interface ReviewRequest {
	cwd: string;
	repo_id?: string;
	base?: string;
	head?: string;
	parent?: number;
	profile: OsanaProfileId;
	configuration_ref?: string;
	analyzer_version?: string;
	ruleset_path?: string;
	history_fallback?: HistoryFallbackMode;
	backends?: BackendEndpoints;
	store_dir?: string;
	budget?: {
		max_depth?: number;
		max_nodes?: number;
		max_edges?: number;
		max_history_entities?: number;
		max_git_log_commits?: number;
	};
}

export interface FindingDetailRequest {
	review_id: string;
	finding_id: string;
	store_dir?: string;
}

export interface GitLineHistoryRequest {
	cwd: string;
	repo_id?: string;
	path: string;
	start_line: number;
	end_line: number;
	through?: string;
	max_commits?: number;
}

const VALID_RELATIONS: ReadonlySet<string> = new Set<RelationName>([
	"CALL",
	"USE",
	"IMPLEMENTS",
	"HAS_MEMBER",
	"IS_TYPE_OF",
	"EXTENDS",
	"CONTAINS",
	"ANNOTATED_BY",
	"SUPER",
	"HAS_PARAMS",
	"RETURNS",
	"DEPENDS_ON",
]);

function profileToLanguage(profile: OsanaProfileId): LanguageCode {
	switch (profile) {
		case "c-build-v1":
			return "C";
		case "cpp-build-v1":
			return "CPP";
		case "java-bytecode-v1":
			return "JAVA";
		case "typescript-node-v1":
			return "TYPESCRIPT";
		case "python-package-v1":
			return "PYTHON";
	}
}

function buildAnalysisIdentity(
	profile: OsanaProfileId,
	configurationRef: string | undefined,
	analyzerVersion: string | undefined,
): AnalysisIdentity {
	const version = analyzerVersion || "1.0.0";
	const configDigest = sha256Digest({
		profile,
		configuration_ref: configurationRef ?? null,
		analyzer_version: version,
	});
	return {
		analyzer_id: "osana-py",
		analyzer_version: version,
		config_digest: configDigest,
		languages: [profileToLanguage(profile)],
	};
}

function emitProgress(onProgress: ((msg: string) => void) | undefined, msg: string): void {
	if (onProgress) onProgress(msg);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function extractRelationName(rel: OsanaDeltaRelation): RelationName | null {
	const raw = (rel.capability?.relation ?? rel.relation ?? "").toUpperCase();
	if (VALID_RELATIONS.has(raw)) {
		return raw as RelationName;
	}
	return null;
}

function normalizeSymbolLabel(rel: OsanaDeltaRelation, side: "source" | "target"): string {
	return side === "source" ? rel.source_symbol || rel.source_id : rel.target_symbol || rel.target_id;
}

function makeErrorPayload(code: string, message: string, stage: DiagnosticRecord["stage"], details?: unknown): unknown {
	return {
		kind: "error",
		protocol_version: 1,
		code,
		stage,
		message,
		...(details !== undefined ? { details } : {}),
	};
}

export async function runPrepare(
	req: PrepareRequest,
	options?: { signal?: AbortSignal; onProgress?: (msg: string) => void },
): Promise<CliActionResult> {
	const target = resolveCommitTarget(req.cwd, { base: req.base, head: req.head, parent: req.parent });
	if (target.kind === "error") {
		return { exitCode: EXIT_INVALID_INPUT, payload: makeErrorPayload(target.code, target.message, "resolve_refs") };
	}
	if (target.kind === "merge_strategy_required") {
		return {
			exitCode: EXIT_INVALID_INPUT,
			payload: makeErrorPayload("MERGE_STRATEGY_REQUIRED", target.message, "resolve_refs", {
				head_sha: target.headSha,
				parents: target.parents,
			}),
		};
	}

	const repoId = req.repo_id || target.repoRoot.split(/[\\/]/).pop() || "repo";
	const analysis = buildAnalysisIdentity(req.profile, req.configuration_ref, req.analyzer_version);
	const requestId = `prep-${sha256Digest({
		fp: target.repoFingerprint,
		base: target.baseSha,
		head: target.headSha,
		cfg: analysis.config_digest,
	})
		.replace(/^sha256:/, "")
		.slice(0, 12)}`;

	const osanaUrl = req.backends.osanaBaseUrl;
	const ctUrl = req.backends.codeTrackerBaseUrl;
	const osanaRepoId = req.backends.osanaRepoId || repoId;
	const ctRepoId = req.backends.codeTrackerRepoId || repoId;
	const pollInterval = req.poll_interval_ms ?? 100;
	const maxPolls = req.max_poll_attempts ?? 20;

	const diagnostics: DiagnosticRecord[] = [];
	const store = new LocalArchitectureStore(req.store_dir);

	async function prepareSpatialSide(
		label: "base" | "head",
		commitSha: string,
	): Promise<PreparationManifest["spatial"]["base"]> {
		if (!osanaUrl) {
			return {
				status: "failed",
				commit_sha: commitSha,
				task_id: null,
				profile: req.profile,
				configuration_ref: req.configuration_ref ?? null,
				analyzer: analysis,
				coverage: [],
				started_at: null,
				finished_at: null,
				diagnostics: [
					{
						stage: "prepare",
						code: "OSANA_URL_MISSING",
						severity: "error",
						message: `Osana Py base URL is not configured for spatial.${label}.`,
						commit_sha: commitSha,
					},
				],
			};
		}

		const client = new OsanaClient(osanaUrl, req.backends.timeoutMs);
		const startedAt = new Date().toISOString();
		emitProgress(options?.onProgress, `[prepare] checking osana_py snapshots for ${label} (${commitSha.slice(0, 12)})`);

		const existing = await client.listSnapshots(
			{ repoId: osanaRepoId, commit: commitSha, profile: req.profile, includePartial: false },
			options?.signal,
		);
		if (existing.ok) {
			const readySnap = existing.data.snapshots.find((snap) => snap.state.toUpperCase() === "READY");
			if (readySnap) {
				return {
					status: "ready",
					commit_sha: commitSha,
					task_id: `reused-${readySnap.snapshot_id}`,
					profile: req.profile,
					analysis_id: readySnap.analysis_id,
					snapshot_id: readySnap.snapshot_id,
					configuration_ref: req.configuration_ref ?? null,
					analyzer: analysis,
					coverage: [
						{
							id: `space-${label}`,
							component: "spatial",
							status: "complete",
							scope: `${profileToLanguage(req.profile)} snapshot via ${req.profile}`,
							included: [profileToLanguage(req.profile)],
							excluded: [],
						},
					],
					started_at: startedAt,
					finished_at: new Date().toISOString(),
					diagnostics: [],
				};
			}
		}

		emitProgress(options?.onProgress, `[prepare] submitting osana_py job for ${label} (${commitSha.slice(0, 12)})`);
		const submitted = await client.submitJob(
			{
				repo_id: osanaRepoId,
				ref: commitSha,
				profile: req.profile,
				...(req.configuration_ref ? { configuration_ref: req.configuration_ref } : {}),
			},
			options?.signal,
		);
		if (!submitted.ok) {
			return {
				status: "failed",
				commit_sha: commitSha,
				task_id: null,
				profile: req.profile,
				configuration_ref: req.configuration_ref ?? null,
				analyzer: analysis,
				coverage: [],
				started_at: startedAt,
				finished_at: new Date().toISOString(),
				diagnostics: [
					{
						stage: "prepare",
						code: submitted.code,
						severity: "error",
						message: `Osana Py submit failed for ${label}: ${submitted.message}`,
						commit_sha: commitSha,
						retryable: submitted.status >= 500 || submitted.status === 0,
					},
				],
			};
		}

		let job = submitted.data;
		for (let attempt = 0; attempt < maxPolls; attempt++) {
			const upper = job.state.toUpperCase();
			if (upper === "READY" || upper === "COMPLETE" || upper === "PARTIAL" || upper === "FAILED") {
				break;
			}
			await sleep(pollInterval);
			const polled = await client.getJob(job.job_id, options?.signal);
			if (!polled.ok) {
				return {
					status: "failed",
					commit_sha: commitSha,
					task_id: job.job_id,
					profile: req.profile,
					analysis_id: job.analysis_id,
					snapshot_id: job.snapshot_id ?? null,
					configuration_ref: req.configuration_ref ?? null,
					provider_states: job.provider_states,
					analyzer: analysis,
					coverage: [],
					started_at: startedAt,
					finished_at: new Date().toISOString(),
					diagnostics: [
						{
							stage: "prepare",
							code: polled.code,
							severity: "error",
							message: `Polling Osana Py job ${job.job_id} failed: ${polled.message}`,
							commit_sha: commitSha,
							retryable: true,
						},
					],
				};
			}
			job = polled.data;
		}

		const finalState = job.state.toUpperCase();
		const status: PreparationManifest["spatial"]["base"]["status"] =
			finalState === "READY" || finalState === "COMPLETE"
				? "ready"
				: finalState === "PARTIAL"
					? "partial"
					: finalState === "FAILED"
						? "failed"
						: "running";

		return {
			status,
			commit_sha: commitSha,
			task_id: job.job_id,
			profile: req.profile,
			analysis_id: job.analysis_id,
			snapshot_id: job.snapshot_id ?? null,
			configuration_ref: req.configuration_ref ?? null,
			provider_states: job.provider_states,
			analyzer: analysis,
			coverage:
				status === "ready"
					? [
							{
								id: `space-${label}`,
								component: "spatial",
								status: "complete",
								scope: `${profileToLanguage(req.profile)} snapshot via ${req.profile}`,
								included: [profileToLanguage(req.profile)],
								excluded: [],
							},
						]
					: [
							{
								id: `space-${label}`,
								component: "spatial",
								status: status === "partial" ? "partial" : "missing",
								scope: `${profileToLanguage(req.profile)} snapshot via ${req.profile}`,
								reason: `Osana Py job ended in state ${job.state}`,
							},
						],
			started_at: startedAt,
			finished_at: new Date().toISOString(),
			diagnostics: (job.diagnostics ?? []).map((diag) => ({
				stage: "spatial",
				code: diag.code,
				severity:
					diag.severity === "error" || diag.severity === "warning" || diag.severity === "info"
						? diag.severity
						: "warning",
				message: diag.message,
				commit_sha: commitSha,
			})),
		};
	}

	async function prepareHistory(): Promise<PreparationManifest["history"]> {
		const language = profileToLanguage(req.profile);
		const fallbackMode: HistoryFallbackMode = req.history_fallback ?? "auto";
		const startedAt = new Date().toISOString();

		const buildGitLogFallbackItem = (
			reasonMessage: string,
			extraDiagnostics: DiagnosticRecord[] = [],
		): PreparationManifest["history"] => ({
			status: "ready",
			through_sha: target.headSha,
			task_id: `git-log-${target.headSha.slice(0, 12)}`,
			cutoff_enforced: true,
			materializations: {
				unified_id: "not_applicable",
				co_change: "not_applicable",
				responsibility: "not_applicable",
				function_split: "not_applicable",
			},
			analyzer: {
				analyzer_id: "git-log-fallback",
				analyzer_version: "git-log-L-v1",
				config_digest: sha256Digest({ mode: "git-log-fallback", language, through_sha: target.headSha }),
				languages: [language],
				relations: ["GIT_LINE_HISTORY"],
			},
			coverage: [
				{
					id: "history-through-head",
					component: "history",
					status: "partial",
					scope: "git log -L line-range history through head SHA (fallback; lacks cross-file unified_id, co-change, and clone semantics)",
					commit_range: { from: target.baseSha, through: target.headSha },
					reason: reasonMessage,
				},
			],
			started_at: startedAt,
			finished_at: new Date().toISOString(),
			diagnostics: [
				...extraDiagnostics,
				{
					stage: "history",
					code: "HISTORY_FALLBACK_GIT_LOG",
					severity: "warning",
					message: reasonMessage,
					commit_sha: target.headSha,
				},
			],
		});

		const historyAnalyzer: AnalysisIdentity = {
			analyzer_id: "code-tracker-v2",
			analyzer_version: req.analyzer_version || "1.0.0",
			config_digest: sha256Digest({ repo: ctRepoId, through_sha: target.headSha }),
			languages: [language],
			relations: ["EVOLUTION"],
		};

		// CodeTracker v2 currently supports C, C++, and Java only.
		if (!CODETRACKER_SUPPORTED_LANGUAGES.has(language)) {
			if (fallbackMode === "none") {
				return {
					status: "failed",
					through_sha: target.headSha,
					task_id: null,
					cutoff_enforced: false,
					analyzer: historyAnalyzer,
					coverage: [],
					started_at: startedAt,
					finished_at: new Date().toISOString(),
					diagnostics: [
						{
							stage: "prepare",
							code: "CODETRACKER_LANGUAGE_UNSUPPORTED",
							severity: "error",
							message: `Language ${language} is not supported by CodeTracker v2 (C/CPP/JAVA only) and history_fallback is disabled.`,
							commit_sha: target.headSha,
						},
					],
				};
			}
			emitProgress(
				options?.onProgress,
				`[prepare] language ${language} unsupported by code-tracker-v2; selecting git log -L fallback`,
			);
			return buildGitLogFallbackItem(
				`Language ${language} is outside CodeTracker v2 support (C/CPP/JAVA only); using git log -L line-range fallback through ${target.headSha.slice(0, 12)}.`,
			);
		}

		if (fallbackMode === "git_log") {
			emitProgress(options?.onProgress, "[prepare] history_fallback=git_log requested; selecting git log -L fallback");
			return buildGitLogFallbackItem(
				`Explicit git_log fallback selected; using git log -L line-range history through ${target.headSha.slice(0, 12)}.`,
			);
		}

		if (!ctUrl) {
			if (fallbackMode === "auto") {
				emitProgress(
					options?.onProgress,
					"[prepare] code-tracker-v2 URL not configured; falling back to git log -L line-range history",
				);
				return buildGitLogFallbackItem(
					"CodeTracker v2 base URL is not configured; falling back to git log -L line-range history.",
				);
			}
			return {
				status: "failed",
				through_sha: target.headSha,
				task_id: null,
				cutoff_enforced: false,
				analyzer: historyAnalyzer,
				coverage: [],
				started_at: null,
				finished_at: null,
				diagnostics: [
					{
						stage: "prepare",
						code: "CODETRACKER_URL_MISSING",
						severity: "error",
						message: "CodeTracker v2 base URL is not configured.",
						commit_sha: target.headSha,
					},
				],
			};
		}

		const client = new CodeTrackerClient(ctUrl, req.backends.timeoutMs);
		const commits = listRangeCommits(target.repoRoot, target.baseSha, target.headSha);
		emitProgress(options?.onProgress, `[prepare] checking code-tracker-v2 commit coverage (${commits.length} commits)`);

		const initialCov = await client.getCommitCoverage(ctRepoId, commits, target.headSha, options?.signal);
		if (!initialCov.ok && (initialCov.status === 404 || initialCov.status === 405)) {
			const overview = await client.getRepoOverview(ctRepoId, options?.signal);
			const diag: DiagnosticRecord = {
				stage: "history",
				code: "COMMIT_COVERAGE_UNAVAILABLE",
				severity: "warning",
				message: `CodeTracker v2 commit-coverage endpoint returned HTTP ${initialCov.status}; repo overview status=${overview.ok ? (overview.data.scanStatus?.status ?? "unknown") : "unavailable"}.`,
				commit_sha: target.headSha,
			};
			if (fallbackMode === "auto") {
				emitProgress(
					options?.onProgress,
					"[prepare] code-tracker-v2 commit-coverage unavailable; falling back to git log -L line-range history",
				);
				return buildGitLogFallbackItem(
					"CodeTracker v2 commit-coverage endpoint is unavailable; falling back to git log -L line-range history.",
					[diag],
				);
			}
			return {
				status: "partial",
				through_sha: target.headSha,
				task_id: null,
				cutoff_enforced: false,
				analyzer: historyAnalyzer,
				coverage: [
					{
						id: "history-through-head",
						component: "history",
						status: "partial",
						scope: "repository overview only (commit-level coverage endpoint unavailable)",
						commit_range: { from: target.baseSha, through: target.headSha },
						reason: "CodeTracker v2 does not expose POST /api/v1/repos/{repoId}/commit-coverage yet.",
					},
				],
				started_at: startedAt,
				finished_at: new Date().toISOString(),
				diagnostics: [diag],
			};
		}

		let taskId: string | null = null;
		let coverage = initialCov;
		if (coverage.ok && !coverage.data.allSuccessful) {
			const missing = [...new Set([...coverage.data.missingCommitIds, ...coverage.data.nonSuccessCommitIds])];
			emitProgress(options?.onProgress, `[prepare] triggering code-tracker-v2 scan for ${missing.length} commit(s)`);
			const triggered = await client.triggerSpecificCommitsScan(ctRepoId, missing, options?.signal);
			if (!triggered.ok) {
				const diag: DiagnosticRecord = {
					stage: "prepare",
					code: triggered.code,
					severity: "warning",
					message: `Failed to trigger CodeTracker v2 specific-commits-scan: ${triggered.message}`,
					commit_sha: target.headSha,
				};
				if (fallbackMode === "auto") {
					return buildGitLogFallbackItem(
						"CodeTracker v2 scan could not be triggered; falling back to git log -L line-range history.",
						[diag],
					);
				}
				return {
					status: "failed",
					through_sha: target.headSha,
					task_id: null,
					cutoff_enforced: false,
					analyzer: historyAnalyzer,
					coverage: [],
					started_at: startedAt,
					finished_at: new Date().toISOString(),
					diagnostics: [{ ...diag, severity: "error" }],
				};
			}
			taskId = triggered.data.repoScanTaskId;
			for (let attempt = 0; attempt < maxPolls; attempt++) {
				await sleep(pollInterval);
				coverage = await client.getCommitCoverage(ctRepoId, commits, target.headSha, options?.signal);
				if (coverage.ok && coverage.data.allSuccessful) break;
			}
		} else if (coverage.ok) {
			taskId = `reused-ct-${target.headSha.slice(0, 12)}`;
		}

		if (!coverage.ok) {
			const diag: DiagnosticRecord = {
				stage: "history",
				code: coverage.code,
				severity: "warning",
				message: `CodeTracker v2 commit coverage check failed: ${coverage.message}`,
				commit_sha: target.headSha,
			};
			if (fallbackMode === "auto") {
				return buildGitLogFallbackItem(
					"CodeTracker v2 service unavailable; falling back to git log -L line-range history.",
					[diag],
				);
			}
			return {
				status: "failed",
				through_sha: target.headSha,
				task_id: taskId,
				cutoff_enforced: false,
				analyzer: historyAnalyzer,
				coverage: [],
				started_at: startedAt,
				finished_at: new Date().toISOString(),
				diagnostics: [{ ...diag, severity: "error" }],
			};
		}

		const mats: Record<string, MaterializationStatus> = {};
		for (const [k, v] of Object.entries(coverage.data.materializations ?? {})) {
			mats[k] = normalizeMaterializationStatus(v);
		}
		const ready = coverage.data.allSuccessful;
		if (!ready && fallbackMode === "auto") {
			return buildGitLogFallbackItem(
				`CodeTracker v2 scan coverage incomplete (missing=${coverage.data.missingCommitIds.length}, failed=${coverage.data.nonSuccessCommitIds.length}); falling back to git log -L line-range history.`,
				[
					{
						stage: "history",
						code: "HISTORY_COMMITS_INCOMPLETE",
						severity: "warning",
						message: `Incomplete CodeTracker v2 coverage: missing=${coverage.data.missingCommitIds.length}, failed=${coverage.data.nonSuccessCommitIds.length}.`,
						commit_sha: target.headSha,
					},
				],
			);
		}
		return {
			status: ready ? "ready" : "partial",
			through_sha: target.headSha,
			task_id: taskId || `ct-${target.headSha.slice(0, 12)}`,
			cutoff_enforced: true,
			materializations: mats,
			analyzer: historyAnalyzer,
			coverage: [
				{
					id: "history-through-head",
					component: "history",
					status: ready ? "complete" : "partial",
					scope: "tracked identifier history through head SHA",
					commit_range: { from: target.baseSha, through: target.headSha },
					...(ready
						? {}
						: {
								reason: `Missing commits: ${coverage.data.missingCommitIds.length}, non-success: ${coverage.data.nonSuccessCommitIds.length}`,
							}),
				},
			],
			started_at: startedAt,
			finished_at: new Date().toISOString(),
			diagnostics: ready
				? []
				: [
						{
							stage: "history",
							code: "HISTORY_COMMITS_INCOMPLETE",
							severity: "warning",
							message: `Incomplete CodeTracker v2 coverage: missing=${coverage.data.missingCommitIds.length}, failed=${coverage.data.nonSuccessCommitIds.length}.`,
							commit_sha: target.headSha,
						},
					],
		};
	}

	const [baseItem, headItem, historyItem] = await Promise.all([
		prepareSpatialSide("base", target.baseSha),
		prepareSpatialSide("head", target.headSha),
		prepareHistory(),
	]);

	const statuses = [baseItem.status, headItem.status, historyItem.status];
	let readiness: PreparationManifest["readiness"] = "ready";
	if (statuses.some((s) => s === "failed")) {
		readiness = "failed";
	} else if (statuses.some((s) => s === "partial")) {
		readiness = "partial";
	} else if (!statuses.every((s) => s === "ready")) {
		readiness = "not_ready";
	}

	const manifest: PreparationManifest = {
		kind: "preparation_manifest",
		manifest_version: 1,
		request_id: requestId,
		repository: { id: repoId, fingerprint: target.repoFingerprint },
		range: { base_sha: target.baseSha, head_sha: target.headSha },
		analysis,
		spatial: { base: baseItem, head: headItem },
		history: historyItem,
		readiness,
		diagnostics,
	};

	store.saveManifest(manifest);
	return {
		exitCode: readiness === "ready" ? EXIT_OK : readiness === "failed" ? EXIT_BACKEND_FAILURE : EXIT_NOT_READY,
		payload: manifest,
	};
}

function verifyManifestFingerprints(
	manifest: PreparationManifest,
	expected: { repoFingerprint: string; baseSha: string; headSha: string; configDigest: string },
): string[] {
	const missing: string[] = [];
	if (manifest.repository.fingerprint !== expected.repoFingerprint) {
		missing.push("repository.fingerprint_mismatch");
	}
	if (manifest.range.base_sha !== expected.baseSha || manifest.spatial.base.commit_sha !== expected.baseSha) {
		missing.push("spatial.base.commit_mismatch");
	}
	if (manifest.range.head_sha !== expected.headSha || manifest.spatial.head.commit_sha !== expected.headSha) {
		missing.push("spatial.head.commit_mismatch");
	}
	if (
		manifest.analysis.config_digest !== expected.configDigest ||
		manifest.spatial.base.analyzer.config_digest !== expected.configDigest ||
		manifest.spatial.head.analyzer.config_digest !== expected.configDigest
	) {
		missing.push("analysis.config_digest_mismatch");
	}
	if (manifest.spatial.base.status !== "ready") {
		missing.push("spatial.base");
	}
	if (manifest.spatial.head.status !== "ready") {
		missing.push("spatial.head");
	}
	if (manifest.history.status !== "ready" || manifest.history.through_sha !== expected.headSha) {
		missing.push("history.through_head");
	}
	return missing;
}

export async function runReadiness(req: ReadinessRequest): Promise<CliActionResult> {
	const target = resolveCommitTarget(req.cwd, { base: req.base, head: req.head, parent: req.parent });
	if (target.kind === "error") {
		return { exitCode: EXIT_INVALID_INPUT, payload: makeErrorPayload(target.code, target.message, "resolve_refs") };
	}
	if (target.kind === "merge_strategy_required") {
		return {
			exitCode: EXIT_INVALID_INPUT,
			payload: makeErrorPayload("MERGE_STRATEGY_REQUIRED", target.message, "resolve_refs", {
				head_sha: target.headSha,
				parents: target.parents,
			}),
		};
	}

	const repoId = req.repo_id || target.repoRoot.split(/[\\/]/).pop() || "repo";
	const analysis = buildAnalysisIdentity(req.profile, req.configuration_ref, req.analyzer_version);
	const requestId = `ready-${sha256Digest({
		fp: target.repoFingerprint,
		base: target.baseSha,
		head: target.headSha,
		cfg: analysis.config_digest,
	})
		.replace(/^sha256:/, "")
		.slice(0, 12)}`;

	const store = new LocalArchitectureStore(req.store_dir);
	const manifest = store.loadManifest({
		repoFingerprint: target.repoFingerprint,
		baseSha: target.baseSha,
		headSha: target.headSha,
		configDigest: analysis.config_digest,
	});

	if (!manifest) {
		const response: ReadinessResponse = {
			kind: "readiness",
			protocol_version: 1,
			request_id: requestId,
			repository: { id: repoId, fingerprint: target.repoFingerprint },
			range: { base_sha: target.baseSha, head_sha: target.headSha },
			analysis,
			readiness: "not_ready",
			missing: ["spatial.base", "spatial.head", "history.through_head"],
			diagnostics: [
				{
					stage: "preflight",
					code: "PREPARATION_MISSING",
					severity: "warning",
					message:
						"No readiness manifest matches this repository, commit range, and analysis configuration. Run the separate prepare workflow first.",
				},
			],
		};
		return { exitCode: EXIT_NOT_READY, payload: response };
	}

	const missing = verifyManifestFingerprints(manifest, {
		repoFingerprint: target.repoFingerprint,
		baseSha: target.baseSha,
		headSha: target.headSha,
		configDigest: analysis.config_digest,
	});

	if (missing.length > 0 || manifest.readiness !== "ready") {
		const diagnostics: DiagnosticRecord[] = [
			...manifest.diagnostics,
			...manifest.spatial.base.diagnostics,
			...manifest.spatial.head.diagnostics,
			...manifest.history.diagnostics,
		];
		if (diagnostics.length === 0) {
			diagnostics.push({
				stage: "preflight",
				code: "PREPARATION_INCOMPLETE",
				severity: "warning",
				message: `Prepared data is not ready: ${missing.join(", ") || manifest.readiness}.`,
			});
		}
		const finalStatus: ReadinessResponse["readiness"] =
			manifest.readiness === "failed"
				? "failed"
				: manifest.readiness === "partial" && missing.every((item) => !item.includes("mismatch"))
					? "partial"
					: "not_ready";
		const response: ReadinessResponse = {
			kind: "readiness",
			protocol_version: 1,
			request_id: requestId,
			repository: { id: repoId, fingerprint: target.repoFingerprint },
			range: { base_sha: target.baseSha, head_sha: target.headSha },
			analysis,
			readiness: finalStatus,
			missing: missing.length > 0 ? missing : ["preparation.incomplete"],
			diagnostics,
		};
		return { exitCode: finalStatus === "failed" ? EXIT_BACKEND_FAILURE : EXIT_NOT_READY, payload: response };
	}

	const response: ReadinessResponse = {
		kind: "readiness",
		protocol_version: 1,
		request_id: requestId,
		repository: { id: repoId, fingerprint: target.repoFingerprint },
		range: { base_sha: target.baseSha, head_sha: target.headSha },
		analysis,
		readiness: "ready",
		manifest_id: manifest.request_id,
		missing: [],
		diagnostics: [],
	};
	return { exitCode: EXIT_OK, payload: response };
}

export async function runReview(
	req: ReviewRequest,
	options?: { signal?: AbortSignal; onProgress?: (msg: string) => void },
): Promise<CliActionResult> {
	const target = resolveCommitTarget(req.cwd, { base: req.base, head: req.head, parent: req.parent });
	if (target.kind === "error") {
		return { exitCode: EXIT_INVALID_INPUT, payload: makeErrorPayload(target.code, target.message, "resolve_refs") };
	}
	if (target.kind === "merge_strategy_required") {
		return {
			exitCode: EXIT_INVALID_INPUT,
			payload: makeErrorPayload("MERGE_STRATEGY_REQUIRED", target.message, "resolve_refs", {
				head_sha: target.headSha,
				parents: target.parents,
			}),
		};
	}

	// Re-verify readiness strictly without triggering ingestion.
	const readinessCheck = await runReadiness({
		cwd: req.cwd,
		repo_id: req.repo_id,
		base: req.base,
		head: req.head,
		parent: req.parent,
		profile: req.profile,
		configuration_ref: req.configuration_ref,
		analyzer_version: req.analyzer_version,
		store_dir: req.store_dir,
	});
	if (readinessCheck.exitCode !== EXIT_OK) {
		return readinessCheck;
	}

	const repoId = req.repo_id || target.repoRoot.split(/[\\/]/).pop() || "repo";
	const analysis = buildAnalysisIdentity(req.profile, req.configuration_ref, req.analyzer_version);
	const store = new LocalArchitectureStore(req.store_dir);
	const manifest = store.loadManifest({
		repoFingerprint: target.repoFingerprint,
		baseSha: target.baseSha,
		headSha: target.headSha,
		configDigest: analysis.config_digest,
	})!;

	// Load and validate repository architecture rules.
	const rulesPath = req.ruleset_path || DEFAULT_RULES_PATH;
	const rulesResult = loadAndValidateRules(target.repoRoot, rulesPath);
	if (rulesResult.kind === "invalid") {
		return {
			exitCode: EXIT_INVALID_INPUT,
			payload: makeErrorPayload("INVALID_RULESET", rulesResult.message, "rules", {
				path: rulesResult.relativePath,
				errors: rulesResult.errors,
			}),
		};
	}

	const rulesetMeta =
		rulesResult.kind === "loaded"
			? { id: rulesResult.rulesetId, digest: rulesResult.rulesetDigest }
			: { id: "none", digest: sha256Digest({ schema_version: 1, rules: [] }) };

	const budget: PropagationBudget = {
		maxDepth: req.budget?.max_depth ?? 3,
		maxNodes: req.budget?.max_nodes ?? 200,
		maxEdges: req.budget?.max_edges ?? 500,
	};
	const maxHistoryEntities = req.budget?.max_history_entities ?? 20;
	const maxGitLogCommits = req.budget?.max_git_log_commits ?? 20;
	const historyFallback: HistoryFallbackMode = req.history_fallback ?? "auto";

	const baseSnapKey: SnapshotCacheKey = {
		repoFingerprint: target.repoFingerprint,
		commitSha: target.baseSha,
		analyzerId: manifest.spatial.base.analyzer.analyzer_id,
		analyzerVersion: manifest.spatial.base.analyzer.analyzer_version,
		configDigest: manifest.spatial.base.analyzer.config_digest,
		inputDigest: manifest.spatial.base.analysis_id ?? manifest.spatial.base.commit_sha,
	};
	const headSnapKey: SnapshotCacheKey = {
		repoFingerprint: target.repoFingerprint,
		commitSha: target.headSha,
		analyzerId: manifest.spatial.head.analyzer.analyzer_id,
		analyzerVersion: manifest.spatial.head.analyzer.analyzer_version,
		configDigest: manifest.spatial.head.analyzer.config_digest,
		inputDigest: manifest.spatial.head.analysis_id ?? manifest.spatial.head.commit_sha,
	};
	const reviewCacheKey: ReviewCacheKey = {
		baseSnapshotKey: store.snapshotKey(baseSnapKey),
		headSnapshotKey: store.snapshotKey(headSnapKey),
		rulesetDigest: rulesetMeta.digest,
		parentStrategy: target.parentStrategy,
		propagationPolicy: "forward_bfs_v1",
		budget: { ...budget, maxHistoryEntities, maxGitLogCommits, historyFallback },
	};

	const cached = store.loadCachedReview(reviewCacheKey);
	if (cached) {
		return {
			exitCode: cached.outcome === "completed" ? EXIT_OK : cached.outcome === "partial" ? EXIT_PARTIAL : EXIT_BACKEND_FAILURE,
			payload: cached,
		};
	}

	const diagnostics: DiagnosticRecord[] = [];
	const coverage: CoverageRecord[] = [
		...manifest.spatial.base.coverage,
		...manifest.spatial.head.coverage,
		...manifest.history.coverage,
	];
	const findings: Finding[] = [];
	const evidence: EvidenceReference[] = [];
	const evidenceById = new Map<string, EvidenceReference>();

	function addEvidence(item: EvidenceReference): string {
		if (!evidenceById.has(item.id)) {
			const sanitized = redactAndTruncateEvidence(item.summary);
			const normalized: EvidenceReference = {
				...item,
				summary: sanitized.text,
				redactions_applied: [...(item.redactions_applied ?? []), ...sanitized.redactions],
			};
			evidenceById.set(item.id, normalized);
			evidence.push(normalized);
		}
		return item.id;
	}

	if (rulesResult.kind === "missing") {
		coverage.push({
			id: "rules-missing",
			component: "rules",
			status: "missing",
			scope: rulesPath,
			reason: rulesResult.message,
		});
		diagnostics.push({
			stage: "rules",
			code: "RULESET_MISSING",
			severity: "warning",
			message: rulesResult.message,
		});
	} else {
		coverage.push({
			id: "rules-loaded",
			component: "rules",
			status: "complete",
			scope: `${rulesResult.relativePath} (${rulesResult.document.rules.length} rules)`,
		});
	}

	let partial = false;
	const osanaUrl = req.backends?.osanaBaseUrl;
	const ctUrl = req.backends?.codeTrackerBaseUrl;
	const osanaRepoId = req.backends?.osanaRepoId || repoId;
	const ctRepoId = req.backends?.codeTrackerRepoId || repoId;

	// Stage 1: Spatial delta from Osana Py (reusing snapshot cache when present)
	let delta: OsanaDeltaResponse | null = store.loadSnapshot<OsanaDeltaResponse>({
		...headSnapKey,
		inputDigest: `delta:${target.baseSha}:${target.headSha}:${manifest.spatial.base.analysis_id ?? ""}:${manifest.spatial.head.analysis_id ?? ""}`,
	});

	if (!delta) {
		if (!osanaUrl) {
			partial = true;
			diagnostics.push({
				stage: "spatial",
				code: "OSANA_URL_MISSING",
				severity: "error",
				message: "Osana Py base URL is not configured; spatial delta cannot be retrieved.",
			});
		} else {
			emitProgress(options?.onProgress, "[review] querying osana_py /analysis/delta");
			const osana = new OsanaClient(osanaUrl, req.backends?.timeoutMs);
			const deltaRes = await osana.getDelta(
				{
					repoId: osanaRepoId,
					target: target.headSha,
					profile: req.profile,
					base: target.baseSha,
					baseAnalysisId: manifest.spatial.base.analysis_id,
					targetAnalysisId: manifest.spatial.head.analysis_id,
				},
				options?.signal,
			);
			if (!deltaRes.ok) {
				partial = true;
				diagnostics.push({
					stage: "spatial",
					code: deltaRes.code,
					severity: "error",
					message: `Osana Py delta query failed: ${deltaRes.message}`,
				});
			} else {
				delta = deltaRes.data;
				store.saveSnapshot(
					{
						...headSnapKey,
						inputDigest: `delta:${target.baseSha}:${target.headSha}:${manifest.spatial.base.analysis_id ?? ""}:${manifest.spatial.head.analysis_id ?? ""}`,
					},
					delta,
				);
			}
		}
	}

	const reviewDateIso = new Date().toISOString();
	const language = profileToLanguage(req.profile);
	const addedEdgeSeeds = new Set<string>();
	const changedSymbolsForHistory: Array<{
		name: string;
		filePath?: string;
		module?: string;
		startLine?: number;
		endLine?: number;
	}> = [];

	if (delta) {
		const hasAmbiguity =
			delta.ambiguous_symbol_groups > 0 ||
			delta.ambiguous_relation_groups > 0 ||
			delta.unavailable_sources.base.length > 0 ||
			delta.unavailable_sources.target.length > 0;

		if (hasAmbiguity) {
			partial = true;
			const ambId = computeFindingId({
				kind: "unknown",
				subject: target.baseSha,
				target: target.headSha,
				relationOrRuleId: "delta_ambiguity",
				sourceIdentity: "osana-py",
			});
			findings.push({
				kind: "unknown",
				id: ambId,
				title: "Unresolved entity or relation alignment in spatial delta",
				summary: `Osana Py delta reported ${delta.ambiguous_symbol_groups} ambiguous symbol group(s), ${delta.ambiguous_relation_groups} ambiguous relation group(s), and ${delta.unavailable_sources.base.length + delta.unavailable_sources.target.length} unavailable source blob(s).`,
				evidence_ids: [],
				coverage_ids: ["space-base", "space-head"],
				unknown_reason: "identity_ambiguous",
				detail: "Ambiguous groups remain unconfirmed and are not promoted to confirmed dependency additions/removals.",
			});
		}

		// Process added relations -> confirmed/candidate dependency changes + rule evaluation
		for (let idx = 0; idx < delta.relations.added.length; idx++) {
			const rel = delta.relations.added[idx];
			const relationName = extractRelationName(rel);
			const from = normalizeSymbolLabel(rel, "source");
			const to = normalizeSymbolLabel(rel, "target");
			const subtype = rel.capability?.subtype ?? rel.relation_subtype;
			const targetSemantics = rel.target_semantics ?? (relationName === "CALL" ? "may" : "exact");
			const sourcePath = rel.source_path ?? rel.evidence?.[0]?.source_range?.path;
			const sourceByteRange = rel.evidence?.[0]?.source_range;
			const mappedRange =
				sourcePath && sourceByteRange
					? byteRangeToLineRange(
							target.repoRoot,
							target.headSha,
							sourcePath,
							sourceByteRange.start_byte,
							sourceByteRange.end_byte,
						)
					: null;
			const line = mappedRange?.startLine ?? rel.source_line ?? rel.evidence?.[0]?.line ?? 1;
			const endLine = mappedRange?.endLine ?? rel.source_end_line ?? line;

			addedEdgeSeeds.add(to);
			changedSymbolsForHistory.push({
				name: from.split(".").pop() || from,
				filePath: sourcePath,
				module: rel.source_module,
				startLine: line,
				endLine,
			});

			if (!relationName) {
				const unknownId = computeFindingId({
					kind: "unknown",
					subject: from,
					target: to,
					relationOrRuleId: rel.capability?.relation ?? rel.relation ?? "unsupported",
					sourceIdentity: sourcePath ?? "osana-py",
				});
				findings.push({
					kind: "unknown",
					id: unknownId,
					title: `Unsupported relation kind between ${from} and ${to}`,
					summary: `Spatial delta contained an undeclared relation type "${rel.capability?.relation ?? rel.relation ?? ""}".`,
					evidence_ids: [],
					coverage_ids: ["space-head"],
					unknown_reason: "unsupported_relation",
				});
				continue;
			}

			const evId = addEvidence({
				id: `ev-dep-add-${idx + 1}`,
				kind: "dependency_edge",
				producer: "osana-py",
				summary: `${from} -[${relationName}${subtype ? `:${subtype}` : ""}]-> ${to} (${targetSemantics})`,
				locations: sourcePath ? [{ path: sourcePath, start_line: line, symbol: from }] : [],
				coverage_ids: ["space-base", "space-head"],
				commit_sha: target.headSha,
			});

			const depChange: DependencyChange = {
				kind: hasAmbiguity ? "candidate_added" : "confirmed_added",
				relation: relationName,
				...(subtype ? { relation_subtype: subtype } : {}),
				target_semantics: targetSemantics,
				...(rel.site_id ? { site_id: rel.site_id } : {}),
				from,
				to,
			};

			let matchedRuleViolation = false;
			if (rulesResult.kind === "loaded" && depChange.kind === "confirmed_added") {
				for (const rule of rulesResult.document.rules) {
					const evalResult = evaluateRule(rule, {
						language: normalizeLanguageCode(rel.capability?.language) ?? language,
						profile: req.profile,
						relation: relationName,
						relationSubtype: subtype,
						subject: {
							symbol: from,
							path: sourcePath,
							language,
							module: rel.source_module,
							entityType: rel.source_kind ?? rel.capability?.source_kind,
						},
						object: {
							symbol: to,
							path: rel.target_path,
							language,
							module: rel.target_module,
							entityType: rel.target_kind ?? rel.capability?.target_kind,
						},
						reviewDateIso,
					});

					if (evalResult.kind === "violated") {
						matchedRuleViolation = true;
						const ruleEvId = addEvidence({
							id: `ev-rule-${rule.id}`,
							kind: "rule",
							producer: "constraints-evaluator",
							summary: `Rule ${rule.id}: ${rule.description} (source: ${rule.source})`,
							locations: [{ path: rulesResult.relativePath, start_line: 1 }],
							coverage_ids: ["rules-loaded"],
						});
						const findingId = computeFindingId({
							kind: "rule_violation",
							subject: from,
							target: to,
							relationOrRuleId: rule.id,
							sourceIdentity: `${sourcePath ?? ""}:${rule.source}`,
						});
						findings.push({
							kind: "rule_violation",
							id: findingId,
							title: `${rule.id}: ${from} -> ${to}`,
							summary: `${rule.description} (${relationName}${subtype ? `:${subtype}` : ""})`,
							evidence_ids: [evId, ruleEvId],
							coverage_ids: ["space-base", "space-head", "rules-loaded"],
							rule_id: rule.id,
							rule_digest: rulesetMeta.digest,
							applicability: "applicable",
							dependency_change: depChange,
						});
					} else if (evalResult.kind === "waived") {
						const waiverEvId = addEvidence({
							id: `ev-waiver-${evalResult.waiver.waiver_id}`,
							kind: "rule",
							producer: "constraints-evaluator",
							summary: `Waiver ${evalResult.waiver.waiver_id} approved by ${evalResult.waiver.approved_by} until ${evalResult.waiver.expires_on}: ${evalResult.waiver.reason}`,
							locations: [{ path: rulesResult.relativePath, start_line: 1 }],
							coverage_ids: ["rules-loaded"],
						});
						const factId = computeFindingId({
							kind: "fact",
							subject: from,
							target: to,
							relationOrRuleId: `waived:${rule.id}`,
							sourceIdentity: evalResult.waiver.waiver_id,
						});
						findings.push({
							kind: "fact",
							id: factId,
							title: `Waived rule ${rule.id}: ${from} -> ${to}`,
							summary: `Dependency matches ${rule.id} but is covered by active waiver ${evalResult.waiver.waiver_id} (expires ${evalResult.waiver.expires_on}).`,
							evidence_ids: [evId, waiverEvId],
							coverage_ids: ["space-base", "space-head", "rules-loaded"],
							fact_type: "dependency_change",
							dependency_change: depChange,
						});
						matchedRuleViolation = true;
					}
				}
			}

			if (!matchedRuleViolation) {
				if (depChange.kind === "candidate_added") {
					const candId = computeFindingId({
						kind: "risk_candidate",
						subject: from,
						target: to,
						relationOrRuleId: relationName,
						sourceIdentity: sourcePath ?? "osana-py",
					});
					findings.push({
						kind: "risk_candidate",
						id: candId,
						title: `Unconfirmed dependency addition ${from} -> ${to}`,
						summary: `Added ${relationName} candidate could not be confirmed due to delta alignment ambiguity.`,
						evidence_ids: [evId],
						coverage_ids: ["space-base", "space-head"],
						reason: "Ambiguous symbol/relation alignment prevented promoting candidate_added to confirmed_added.",
						dependency_change: depChange,
					});
				} else {
					const factId = computeFindingId({
						kind: "fact",
						subject: from,
						target: to,
						relationOrRuleId: relationName,
						sourceIdentity: sourcePath ?? "osana-py",
					});
					findings.push({
						kind: "fact",
						id: factId,
						title: `Added ${relationName}: ${from} -> ${to}`,
						summary: `Confirmed new ${relationName} edge within declared spatial coverage (no applicable rule violated).`,
						evidence_ids: [evId],
						coverage_ids: ["space-base", "space-head"],
						fact_type: "dependency_change",
						dependency_change: depChange,
					});
				}
			}
		}

		// Stage 2: Bounded potential impact propagation on head snapshot relations
		if (osanaUrl && manifest.spatial.head.snapshot_id && addedEdgeSeeds.size > 0) {
			emitProgress(options?.onProgress, "[review] computing bounded potential impact paths");
			const osana = new OsanaClient(osanaUrl, req.backends?.timeoutMs);
			const relRes = await osana.querySnapshotRelations(
				osanaRepoId,
				manifest.spatial.head.snapshot_id,
				budget.maxEdges,
				options?.signal,
			);
			if (relRes.ok) {
				const graphEdges: PropagationEdge[] = [];
				for (const item of relRes.data.results) {
					const relName = extractRelationName(item);
					if (!relName) continue;
					graphEdges.push({
						from: normalizeSymbolLabel(item, "source"),
						to: normalizeSymbolLabel(item, "target"),
						relation: relName,
					});
				}
				const prop = propagateImpact(graphEdges, [...addedEdgeSeeds], budget);
				coverage.push({
					id: "propagation-forward",
					component: "propagation",
					status: prop.budgetReached === "none" ? "complete" : "partial",
					scope: `forward impact propagation (visited ${prop.visitedNodes} nodes, ${prop.visitedEdges} edges)`,
					...(prop.budgetReached !== "none"
						? {
								reason: `Stopped at ${prop.budgetReached}; ${prop.remainingFrontierCount} frontier node(s) unvisited.`,
							}
						: {}),
				});
				if (prop.budgetReached !== "none") {
					partial = true;
					diagnostics.push({
						stage: "propagation",
						code: "PROPAGATION_BUDGET_REACHED",
						severity: "warning",
						message: `Impact propagation stopped at ${prop.budgetReached} (nodes=${prop.visitedNodes}, edges=${prop.visitedEdges}, remaining=${prop.remainingFrontierCount}).`,
					});
					findings.push({
						kind: "unknown",
						id: computeFindingId({
							kind: "unknown",
							subject: target.headSha,
							target: prop.budgetReached,
							relationOrRuleId: "propagation_budget",
							sourceIdentity: "propagation",
						}),
						title: `Impact propagation truncated by ${prop.budgetReached}`,
						summary: `Visited ${prop.visitedNodes} nodes and ${prop.visitedEdges} edges before hitting ${prop.budgetReached}.`,
						evidence_ids: [],
						coverage_ids: ["propagation-forward"],
						unknown_reason: "budget_reached",
						detail: `${prop.remainingFrontierCount} frontier item(s) remained unexpanded.`,
					});
				}
				for (const path of prop.paths.slice(0, 10)) {
					const chainText = [path.seed, ...path.edges.map((e) => `-[${e.relation}]-> ${e.to}`)].join(" ");
					const evId = addEvidence({
						id: `ev-impact-${sha256Digest(chainText).slice(7, 15)}`,
						kind: "dependency_edge",
						producer: "pi-architecture-review:propagation",
						summary: `Potential impact path: ${chainText}`,
						locations: [],
						coverage_ids: ["propagation-forward"],
						commit_sha: target.headSha,
					});
					findings.push({
						kind: "fact",
						id: computeFindingId({
							kind: "fact",
							subject: path.seed,
							target: path.target,
							relationOrRuleId: "impact_path",
							sourceIdentity: chainText,
						}),
						title: `Potential impact: ${path.seed} -> ${path.target}`,
						summary: `Static dependency path (${path.edges.length} hop(s)): ${chainText}. Static reachability does not prove runtime execution.`,
						evidence_ids: [evId],
						coverage_ids: ["propagation-forward"],
						fact_type: "impact_path",
					});
				}
			}
		}
	}

	// Stage 3: Historical evidence strictly through head_sha (CodeTracker v2 primary for C/C++/Java, git log -L fallback)
	if (changedSymbolsForHistory.length > 0) {
		const uniqueTargets = changedSymbolsForHistory.slice(0, maxHistoryEntities);
		if (changedSymbolsForHistory.length > maxHistoryEntities) {
			partial = true;
			diagnostics.push({
				stage: "history",
				code: "HISTORY_BUDGET_REACHED",
				severity: "warning",
				message: `History query truncated to ${maxHistoryEntities} of ${changedSymbolsForHistory.length} changed entities.`,
			});
		}

		let fallbackDiagEmitted = false;
		const emitFallbackDiag = (reason: string) => {
			if (fallbackDiagEmitted) return;
			fallbackDiagEmitted = true;
			diagnostics.push({
				stage: "history",
				code: "HISTORY_FALLBACK_GIT_LOG",
				severity: "warning",
				message: reason,
				commit_sha: target.headSha,
			});
		};

		const runGitLogForItem = (
			item: { name: string; filePath?: string; module?: string; startLine?: number; endLine?: number },
			reasonMessage: string,
		) => {
			emitFallbackDiag(reasonMessage);
			if (!item.filePath || !item.startLine) {
				partial = true;
				findings.push({
					kind: "unknown",
					id: computeFindingId({
						kind: "unknown",
						subject: item.name,
						target: target.headSha,
						relationOrRuleId: "git_log_missing_location",
						sourceIdentity: item.filePath ?? "git-log-fallback",
					}),
					title: `Line range unavailable for git log fallback on ${item.name}`,
					summary: "Cannot run git log -L without repository-relative file path and line range.",
					evidence_ids: [],
					coverage_ids: ["history-through-head"],
					unknown_reason: "coverage_missing",
					history_state: {
						kind: "unknown",
						scope: `git log -L fallback for ${item.name}`,
						reason: "Missing file path or line range for line-level history tracing.",
					},
				});
				return;
			}

			const startLine = item.startLine;
			const endLine = item.endLine && item.endLine >= startLine ? item.endLine : startLine;
			const gitRes = queryGitLineHistory(target.repoRoot, {
				path: item.filePath,
				startLine,
				endLine,
				throughSha: target.headSha,
				maxCommits: maxGitLogCommits,
			});

			if (!gitRes.ok) {
				partial = true;
				findings.push({
					kind: "unknown",
					id: computeFindingId({
						kind: "unknown",
						subject: item.name,
						target: target.headSha,
						relationOrRuleId: "git_log_failed",
						sourceIdentity: item.filePath,
					}),
					title: `git log -L history failed for ${item.name}`,
					summary: gitRes.message,
					evidence_ids: [],
					coverage_ids: ["history-through-head"],
					unknown_reason: "query_failed",
					history_state: {
						kind: "unknown",
						scope: `git log -L ${startLine},${endLine}:${item.filePath}`,
						reason: `${gitRes.code}: ${gitRes.message}`,
					},
				});
				return;
			}

			if (gitRes.truncated) {
				partial = true;
				diagnostics.push({
					stage: "history",
					code: "GIT_LOG_HISTORY_TRUNCATED",
					severity: "warning",
					message: `git log -L ${startLine},${endLine}:${gitRes.path} truncated at max_git_log_commits=${maxGitLogCommits}.`,
					commit_sha: target.headSha,
				});
			}
			if (gitRes.fallbackNote) {
				diagnostics.push({
					stage: "history",
					code: "GIT_LOG_FILE_FOLLOW_FALLBACK",
					severity: "warning",
					message: gitRes.fallbackNote,
					commit_sha: target.headSha,
				});
			}

			const scopeDesc = `git log -L ${startLine},${endLine}:${gitRes.path} (${gitRes.mode}, line-range fallback without cross-file unified_id)`;
			if (gitRes.commits.length === 0) {
				findings.push({
					kind: "fact",
					id: computeFindingId({
						kind: "fact",
						subject: item.name,
						target: target.headSha,
						relationOrRuleId: "git_line_history_not_observed",
						sourceIdentity: `${gitRes.path}:${startLine}-${endLine}`,
					}),
					title: `No git log line history observed for ${item.name}`,
					summary: `git log fallback (${gitRes.mode}) found no commits touching ${gitRes.path}:${startLine}-${endLine} through ${target.headSha.slice(0, 12)}.`,
					evidence_ids: [],
					coverage_ids: ["history-through-head"],
					fact_type: "history_relation",
					history_state: {
						kind: "not_observed",
						scope: scopeDesc,
						through_sha: target.headSha,
					},
				});
				return;
			}

			const topCommits = gitRes.commits
				.slice(0, 3)
				.map((c) => `${c.commit_sha.slice(0, 8)}(${c.author_date.slice(0, 10)})`)
				.join(", ");
			const evId = addEvidence({
				id: `ev-gitlog-${sha256Digest(`${item.name}:${gitRes.path}:${startLine}:${endLine}`).slice(7, 15)}`,
				kind: "git_line_history",
				producer: "git-log-fallback",
				summary: `git log (${gitRes.mode}) ${gitRes.path}:${startLine}-${endLine} found ${gitRes.commits.length}${gitRes.truncated ? "+" : ""} commit(s) through ${target.headSha.slice(0, 12)}: ${topCommits}`,
				locations: [{ path: gitRes.path, start_line: startLine, end_line: endLine, symbol: item.name }],
				coverage_ids: ["history-through-head"],
				commit_sha: target.headSha,
			});

			findings.push({
				kind: "fact",
				id: computeFindingId({
					kind: "fact",
					subject: item.name,
					target: target.headSha,
					relationOrRuleId: "git_line_history_observed",
					sourceIdentity: `${gitRes.path}:${startLine}-${endLine}`,
				}),
				title: `Git line history observed for ${item.name}`,
				summary: `git log -L fallback (${gitRes.mode}) observed ${gitRes.commits.length}${gitRes.truncated ? "+" : ""} commit(s) touching ${gitRes.path}:${startLine}-${endLine} through ${target.headSha.slice(0, 12)}.`,
				evidence_ids: [evId],
				coverage_ids: ["history-through-head"],
				fact_type: "history_relation",
				history_state: {
					kind: "observed",
					scope: scopeDesc,
					through_sha: target.headSha,
				},
			});
		};

		const useGitLogDirectly =
			manifest.history.analyzer.analyzer_id === "git-log-fallback" ||
			!CODETRACKER_SUPPORTED_LANGUAGES.has(language) ||
			historyFallback === "git_log" ||
			(!ctUrl && historyFallback !== "none");

		if (useGitLogDirectly) {
			emitProgress(options?.onProgress, "[review] querying git log -L line-range history through head SHA");
			const fallbackReason = !CODETRACKER_SUPPORTED_LANGUAGES.has(language)
				? `Language ${language} is outside CodeTracker v2 support (C/CPP/JAVA only); using git log -L line-range fallback.`
				: historyFallback === "git_log"
					? "Explicit git_log history fallback selected; using git log -L line-range history."
					: "CodeTracker v2 prepared history unavailable; using git log -L line-range fallback.";
			for (const item of uniqueTargets) {
				runGitLogForItem(item, fallbackReason);
			}
		} else if (ctUrl) {
			emitProgress(options?.onProgress, "[review] querying code-tracker-v2 history through head SHA");
			const ct = new CodeTrackerClient(ctUrl, req.backends?.timeoutMs);

			for (const item of uniqueTargets) {
				const chainRes = await ct.queryTrackChains(
					{
						repoId: ctRepoId,
						name: item.name,
						filePath: item.filePath,
						logicalModule: item.module,
						throughCommit: target.headSha,
					},
					options?.signal,
				);
				if (!chainRes.ok) {
					if (chainRes.status === 404) {
						const notObsState: HistoryState = {
							kind: "not_observed",
							scope: `code-tracker-v2 track-chains for ${item.name}`,
							through_sha: target.headSha,
						};
						findings.push({
							kind: "fact",
							id: computeFindingId({
								kind: "fact",
								subject: item.name,
								target: target.headSha,
								relationOrRuleId: "history_not_observed",
								sourceIdentity: item.filePath ?? "code-tracker-v2",
							}),
							title: `No prior tracked history for ${item.name}`,
							summary: `Declared CodeTracker v2 history through ${target.headSha.slice(0, 12)} contains no matching identifier chain.`,
							evidence_ids: [],
							coverage_ids: ["history-through-head"],
							fact_type: "history_relation",
							history_state: notObsState,
						});
					} else {
						partial = true;
						if (historyFallback === "auto") {
							runGitLogForItem(
								item,
								`CodeTracker v2 query failed (${chainRes.code}); fell back to git log -L line-range history.`,
							);
						} else {
							findings.push({
								kind: "unknown",
								id: computeFindingId({
									kind: "unknown",
									subject: item.name,
									target: target.headSha,
									relationOrRuleId: "history_query_failed",
									sourceIdentity: item.filePath ?? "code-tracker-v2",
								}),
								title: `History query failed for ${item.name}`,
								summary: `CodeTracker v2 returned ${chainRes.code}: ${chainRes.message}`,
								evidence_ids: [],
								coverage_ids: ["history-through-head"],
								unknown_reason: "query_failed",
								history_state: {
									kind: "unknown",
									scope: `code-tracker-v2 track-chains for ${item.name}`,
									reason: `${chainRes.code}: ${chainRes.message}`,
								},
							});
						}
					}
					continue;
				}

				// Guard against lookahead leakage when backend has not enforced throughCommit cutoff.
				if (!chainRes.data.cutoffEnforced) {
					partial = true;
					diagnostics.push({
						stage: "history",
						code: "HISTORY_CUTOFF_UNSUPPORTED",
						severity: "warning",
						message: `CodeTracker v2 did not confirm cutoffEnforced=true for throughCommit=${target.headSha}; refusing unfiltered chain to prevent lookahead leakage.`,
					});
					if (historyFallback === "auto") {
						runGitLogForItem(
							item,
							"CodeTracker v2 did not confirm head cutoff enforcement; fell back to git log -L line-range history strictly through head SHA.",
						);
					} else {
						findings.push({
							kind: "unknown",
							id: computeFindingId({
								kind: "unknown",
								subject: item.name,
								target: target.headSha,
								relationOrRuleId: "history_cutoff_unsupported",
								sourceIdentity: item.filePath ?? "code-tracker-v2",
							}),
							title: `Historical cutoff unverified for ${item.name}`,
							summary: "CodeTracker v2 response did not confirm head SHA cutoff enforcement; excluded to avoid lookahead bias.",
							evidence_ids: [],
							coverage_ids: ["history-through-head"],
							unknown_reason: "coverage_missing",
							history_state: {
								kind: "unknown",
								scope: `code-tracker-v2 track-chains for ${item.name}`,
								reason: "HISTORY_CUTOFF_UNSUPPORTED",
							},
						});
					}
					continue;
				}

				if (chainRes.data.chains.length === 0) {
					findings.push({
						kind: "fact",
						id: computeFindingId({
							kind: "fact",
							subject: item.name,
							target: target.headSha,
							relationOrRuleId: "history_not_observed",
							sourceIdentity: item.filePath ?? "code-tracker-v2",
						}),
						title: `No prior tracked history for ${item.name}`,
						summary: `Complete declared history through ${target.headSha.slice(0, 12)} observed no prior chain for ${item.name}.`,
						evidence_ids: [],
						coverage_ids: ["history-through-head"],
						fact_type: "history_relation",
						history_state: {
							kind: "not_observed",
							scope: `code-tracker-v2 track-chains for ${item.name}`,
							through_sha: target.headSha,
						},
					});
				} else {
					const primary = chainRes.data.chains[0];
					const evId = addEvidence({
						id: `ev-hist-${sha256Digest(`${item.name}:${item.filePath ?? ""}`).slice(7, 15)}`,
						kind: "history_event",
						producer: "code-tracker-v2",
						summary: `Observed ${chainRes.data.chains.length} lineage chain(s) for ${primary.name} (length=${primary.trackChainLength}) through ${target.headSha.slice(0, 12)}`,
						locations: primary.filePath ? [{ path: primary.filePath, start_line: 1, symbol: primary.name }] : [],
						coverage_ids: ["history-through-head"],
						commit_sha: target.headSha,
					});
					findings.push({
						kind: "fact",
						id: computeFindingId({
							kind: "fact",
							subject: primary.name,
							target: target.headSha,
							relationOrRuleId: "history_observed",
							sourceIdentity: primary.filePath ?? "code-tracker-v2",
						}),
						title: `Historical lineage observed for ${primary.name}`,
						summary: `CodeTracker v2 observed ${primary.trackChainLength} historical event(s) through ${target.headSha.slice(0, 12)}.`,
						evidence_ids: [evId],
						coverage_ids: ["history-through-head"],
						fact_type: "history_relation",
						history_state: {
							kind: "observed",
							scope: `code-tracker-v2 track-chains for ${primary.name}`,
							through_sha: target.headSha,
						},
					});
				}
			}

			// Query clone diff as explicit derived/risk evidence (never conflated with identity continuity or rule violation)
			const cloneRes = await ct.queryCloneDiff(target.repoRoot, target.headSha, options?.signal);
			if (cloneRes.ok && (cloneRes.data.addClones?.length ?? 0) > 0) {
				for (const clone of cloneRes.data.addClones!.slice(0, 5)) {
					const src = clone.source || "unknown_source";
					const dst = clone.target || "unknown_target";
					const evId = addEvidence({
						id: `ev-clone-${sha256Digest(`${src}:${dst}`).slice(7, 15)}`,
						kind: "clone_diff",
						producer: "code-tracker-v2",
						summary: `Added clone derivation ${src} -> ${dst} (separate from logical identity continuity)`,
						locations: clone.path ? [{ path: clone.path, start_line: clone.line ?? 1 }] : [],
						coverage_ids: ["history-through-head"],
						commit_sha: target.headSha,
					});
					findings.push({
						kind: "risk_candidate",
						id: computeFindingId({
							kind: "risk_candidate",
							subject: src,
							target: dst,
							relationOrRuleId: "clone_derivation",
							sourceIdentity: clone.path ?? "code-tracker-v2",
						}),
						title: `Derived clone pair added: ${src} -> ${dst}`,
						summary:
							"Clone derivation is tracked separately from logical identity continuity and is not a confirmed rule violation without an explicit rule.",
						evidence_ids: [evId],
						coverage_ids: ["history-through-head"],
						reason: "CodeTracker v2 clone diff reported a newly introduced clone pair in head commit.",
					});
				}
			}
		}
	}

	// Deduplicate findings by stable finding.id while merging supporting evidence_ids & coverage_ids
	const deduped = new Map<string, Finding>();
	for (const finding of findings) {
		const existing = deduped.get(finding.id);
		if (!existing) {
			deduped.set(finding.id, finding);
		} else {
			existing.evidence_ids = [...new Set([...existing.evidence_ids, ...finding.evidence_ids])];
			existing.coverage_ids = [...new Set([...existing.coverage_ids, ...finding.coverage_ids])];
		}
	}
	const uniqueFindings = [...deduped.values()];

	const reviewId = computeReviewId({
		repositoryFingerprint: target.repoFingerprint,
		baseSha: target.baseSha,
		headSha: target.headSha,
		analyzerConfigDigest: analysis.config_digest,
		rulesetDigest: rulesetMeta.digest,
		parentStrategy: target.parentStrategy,
		budget: { ...budget, maxHistoryEntities, maxGitLogCommits, historyFallback },
	});

	const hasErrorDiag = diagnostics.some((d) => d.severity === "error");
	const outcome: ReviewEnvelope["outcome"] =
		!delta && hasErrorDiag ? "failed" : partial || hasErrorDiag ? "partial" : "completed";

	const envelope: ReviewEnvelope = {
		kind: "review",
		protocol_version: 1,
		review_id: reviewId,
		repository: { id: repoId, fingerprint: target.repoFingerprint },
		base_sha: target.baseSha,
		head_sha: target.headSha,
		analyzer: {
			analyzer_id: "pi-architecture-review",
			analyzer_version: req.analyzer_version || "0.1.0",
			config_digest: analysis.config_digest,
			languages: [language],
		},
		ruleset: rulesetMeta,
		preparation_ids: [manifest.request_id],
		outcome,
		findings: uniqueFindings,
		evidence,
		coverage,
		diagnostics,
		...(delta
			? {
					delta_ambiguity: {
						ambiguous_symbol_groups: delta.ambiguous_symbol_groups,
						ambiguous_relation_groups: delta.ambiguous_relation_groups,
						unavailable_sources: delta.unavailable_sources,
					},
				}
			: {}),
		parent_strategy: target.parentStrategy,
		created_at: reviewDateIso,
	};

	const details: FindingDetailResponse[] = uniqueFindings.map((finding) => ({
		kind: "finding_detail",
		protocol_version: 1,
		review_id: reviewId,
		finding,
		evidence: finding.evidence_ids
			.map((id) => evidenceById.get(id))
			.filter((ev): ev is EvidenceReference => ev !== undefined),
	}));

	store.saveReview(reviewCacheKey, envelope, details);

	return {
		exitCode: outcome === "completed" ? EXIT_OK : outcome === "partial" ? EXIT_PARTIAL : EXIT_BACKEND_FAILURE,
		payload: envelope,
	};
}

export function runFindingDetail(req: FindingDetailRequest): CliActionResult {
	if (!req.review_id || !req.finding_id) {
		return {
			exitCode: EXIT_INVALID_INPUT,
			payload: makeErrorPayload("MISSING_IDENTIFIER", "Both review_id and finding_id are required.", "preflight"),
		};
	}
	const store = new LocalArchitectureStore(req.store_dir);
	const detail = store.loadFindingDetail(req.review_id, req.finding_id);
	if (!detail) {
		return {
			exitCode: EXIT_INVALID_INPUT,
			payload: makeErrorPayload(
				"FINDING_NOT_FOUND",
				`Finding ${req.finding_id} was not found under review ${req.review_id}.`,
				"storage",
			),
		};
	}
	return { exitCode: EXIT_OK, payload: detail };
}

export function runGitLineHistory(req: GitLineHistoryRequest): CliActionResult {
	const resolved = resolveSingleCommitSha(req.cwd, req.through);
	if (!resolved.ok) {
		return {
			exitCode: EXIT_INVALID_INPUT,
			payload: makeErrorPayload(resolved.code, resolved.message, "resolve_refs"),
		};
	}

	const result = queryGitLineHistory(resolved.repoRoot, {
		path: req.path,
		startLine: req.start_line,
		endLine: req.end_line,
		throughSha: resolved.sha,
		maxCommits: req.max_commits,
	});
	if (!result.ok) {
		return {
			exitCode: EXIT_INVALID_INPUT,
			payload: makeErrorPayload(result.code, result.message, "history"),
		};
	}

	const repoId = req.repo_id || resolved.repoRoot.split(/[\\/]/).pop() || "repo";
	const diagnostics: DiagnosticRecord[] = [];
	if (result.fallbackNote) {
		diagnostics.push({
			stage: "history",
			code: "GIT_LOG_FILE_FOLLOW_FALLBACK",
			severity: "warning",
			message: result.fallbackNote,
			commit_sha: resolved.sha,
		});
	}
	if (result.truncated) {
		diagnostics.push({
			stage: "history",
			code: "GIT_LOG_HISTORY_TRUNCATED",
			severity: "warning",
			message: `Line history truncated at max_commits=${req.max_commits ?? 20}.`,
			commit_sha: resolved.sha,
		});
	}

	const response: GitLineHistoryResponse = {
		kind: "git_line_history",
		protocol_version: 1,
		repository: { id: repoId, fingerprint: resolved.repoFingerprint },
		through_sha: resolved.sha,
		path: result.path,
		start_line: result.startLine,
		end_line: result.endLine,
		mode: result.mode,
		cutoff_enforced: true,
		truncated: result.truncated,
		commits: result.commits,
		diagnostics,
	};
	return { exitCode: EXIT_OK, payload: response };
}
