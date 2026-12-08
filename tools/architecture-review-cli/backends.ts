import type { MaterializationStatus, OsanaProfileId, RelationName } from "./protocol.ts";

export interface BackendEndpoints {
	osanaBaseUrl?: string;
	codeTrackerBaseUrl?: string;
	osanaRepoId?: string;
	codeTrackerRepoId?: string;
	timeoutMs?: number;
}

export interface OsanaJobResponse {
	job_id: string;
	repo_id: string;
	resolved_sha: string;
	profile: string;
	analysis_id: string;
	state: string;
	phase: string;
	attempt: number;
	snapshot_id?: string | null;
	provider_states?: Record<string, string>;
	diagnostics?: Array<{ code: string; severity: string; message: string }>;
}

export interface OsanaSnapshotEntry {
	snapshot_id: string;
	analysis_id: string;
	state: string;
	active: boolean;
	symbols: number;
	relations: number;
}

export interface OsanaSnapshotList {
	repo_id: string;
	resolved_sha: string;
	profile: string;
	snapshots: OsanaSnapshotEntry[];
}

export interface OsanaDeltaSymbol {
	symbol_id: string;
	qualified_name?: string;
	name?: string;
	signature?: string;
	kind?: string;
	language?: string;
	origin?: string;
	comparison_key?: string;
	compatibility_ids?: { hashuid?: string };
	source_unit?: { path?: string; declaration_key?: string };
	source_range?: { path: string; start_byte: number; end_byte: number } | null;
	properties?: Record<string, unknown>;
}

export interface OsanaDeltaRelation {
	relation_id?: string;
	source_id: string;
	target_id: string;
	source_symbol?: string;
	target_symbol?: string;
	source_path?: string;
	target_path?: string;
	source_module?: string;
	target_module?: string;
	source_kind?: string;
	target_kind?: string;
	source_line?: number;
	source_end_line?: number;
	capability?: {
		language?: string;
		relation: string;
		subtype?: string;
		source_kind?: string;
		target_kind?: string;
	};
	relation?: string;
	relation_subtype?: string;
	target_semantics?: "exact" | "may";
	site_id?: string;
	evidence?: Array<{
		provider_id?: string;
		role?: string;
		source_range?: { path: string; start_byte: number; end_byte: number } | null;
		line?: number;
	}>;
}

export interface OsanaDeltaResponse {
	repo_id: string;
	profile: string;
	base_sha: string | null;
	target_sha: string;
	basis: { kind: string; parent: number | null };
	base_snapshot_id: string | null;
	target_snapshot_id: string;
	symbols: {
		added: OsanaDeltaSymbol[];
		removed: OsanaDeltaSymbol[];
		updated: Array<{ before: OsanaDeltaSymbol; after: OsanaDeltaSymbol; changes: string[] }>;
	};
	relations: {
		added: OsanaDeltaRelation[];
		removed: OsanaDeltaRelation[];
		updated: Array<{ before: OsanaDeltaRelation; after: OsanaDeltaRelation; changes: string[] }>;
	};
	ambiguous_symbol_groups: number;
	ambiguous_relation_groups: number;
	unavailable_sources: {
		base: string[];
		target: string[];
	};
}

export interface CodeTrackerCommitCoverage {
	repoId: string;
	throughCommit: string;
	throughCommitOrder?: number;
	allSuccessful: boolean;
	successfulCommitIds: string[];
	missingCommitIds: string[];
	nonSuccessCommitIds: string[];
	materializations?: Record<string, string>;
}

export interface CodeTrackerTrackChainItem {
	commitId?: string;
	commitOrder?: number;
	changeTypes?: string[];
	filePath?: string;
	name?: string;
	signature?: string;
	logicalModule?: string;
}

export interface CodeTrackerTrackChain {
	name: string;
	signature?: string;
	filePath?: string;
	logicalModule?: string;
	identifierType?: string;
	language?: string;
	trackChainLength: number;
	trackChain: CodeTrackerTrackChainItem[];
}

export interface CodeTrackerTrackChainResult {
	cutoffEnforced: boolean;
	throughCommit?: string;
	chains: CodeTrackerTrackChain[];
}

export interface CodeTrackerCloneDiff {
	addClones?: Array<{ source?: string; target?: string; path?: string; line?: number }>;
	deleteClones?: Array<{ source?: string; target?: string; path?: string; line?: number }>;
	addCloneGroups?: unknown[];
	deleteCloneGroups?: unknown[];
}

export interface CodeTrackerFunctionSplits {
	completeness?: "COMPLETED" | "INCOMPLETE" | string;
	pairs?: Array<{
		sourceName?: string;
		sourcePath?: string;
		extractedName?: string;
		extractedPath?: string;
	}>;
}

export interface CodeTrackerCoChangePair {
	identifierA?: string;
	identifierB?: string;
	coChangeCount?: number;
	filePathA?: string;
	filePathB?: string;
}

export type HttpResult<T> =
	| { ok: true; status: number; data: T }
	| { ok: false; status: number; code: string; message: string; body?: unknown };

async function fetchJson<T>(
	url: string,
	init: RequestInit,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<HttpResult<T>> {
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (signal) {
		if (signal.aborted) {
			return { ok: false, status: 0, code: "ABORTED", message: "Request aborted" };
		}
		signal.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, { ...init, signal: controller.signal });
		const text = await response.text();
		let parsed: unknown = undefined;
		if (text.trim().length > 0) {
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = text;
			}
		}
		if (!response.ok) {
			return {
				ok: false,
				status: response.status,
				code: `HTTP_${response.status}`,
				message: typeof parsed === "string" ? parsed : JSON.stringify(parsed ?? response.statusText),
				body: parsed,
			};
		}
		return { ok: true, status: response.status, data: parsed as T };
	} catch (error) {
		const isAbort = error instanceof Error && error.name === "AbortError";
		return {
			ok: false,
			status: 0,
			code: isAbort ? (signal?.aborted ? "ABORTED" : "TIMEOUT") : "NETWORK_ERROR",
			message: error instanceof Error ? error.message : String(error),
		};
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

function joinUrl(baseUrl: string, path: string): string {
	return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

export class OsanaClient {
	private readonly baseUrl: string;
	private readonly timeoutMs: number;

	constructor(baseUrl: string, timeoutMs: number = 15000) {
		this.baseUrl = baseUrl;
		this.timeoutMs = timeoutMs;
	}

	async submitJob(
		body: { repo_id: string; ref: string; profile: OsanaProfileId; configuration_ref?: string },
		signal?: AbortSignal,
	): Promise<HttpResult<OsanaJobResponse>> {
		return fetchJson<OsanaJobResponse>(
			joinUrl(this.baseUrl, "/analysis/jobs"),
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			},
			this.timeoutMs,
			signal,
		);
	}

	async getJob(jobId: string, signal?: AbortSignal): Promise<HttpResult<OsanaJobResponse>> {
		return fetchJson<OsanaJobResponse>(
			joinUrl(this.baseUrl, `/analysis/jobs/${encodeURIComponent(jobId)}`),
			{ method: "GET" },
			this.timeoutMs,
			signal,
		);
	}

	async listSnapshots(
		params: { repoId: string; commit: string; profile: OsanaProfileId; includePartial?: boolean },
		signal?: AbortSignal,
	): Promise<HttpResult<OsanaSnapshotList>> {
		const query = new URLSearchParams({
			repo_id: params.repoId,
			commit: params.commit,
			profile: params.profile,
			include_partial: String(Boolean(params.includePartial)),
		});
		return fetchJson<OsanaSnapshotList>(
			joinUrl(this.baseUrl, `/analysis/snapshots?${query.toString()}`),
			{ method: "GET" },
			this.timeoutMs,
			signal,
		);
	}

	async getDelta(
		params: {
			repoId: string;
			target: string;
			profile: OsanaProfileId;
			base?: string;
			parent?: number;
			baseAnalysisId?: string;
			targetAnalysisId?: string;
		},
		signal?: AbortSignal,
	): Promise<HttpResult<OsanaDeltaResponse>> {
		const query = new URLSearchParams({
			repo_id: params.repoId,
			target: params.target,
			profile: params.profile,
		});
		if (params.base) query.set("base", params.base);
		if (params.parent !== undefined) query.set("parent", String(params.parent));
		if (params.baseAnalysisId) query.set("base_analysis_id", params.baseAnalysisId);
		if (params.targetAnalysisId) query.set("target_analysis_id", params.targetAnalysisId);
		return fetchJson<OsanaDeltaResponse>(
			joinUrl(this.baseUrl, `/analysis/delta?${query.toString()}`),
			{ method: "GET" },
			this.timeoutMs,
			signal,
		);
	}

	async querySnapshotRelations(
		repoId: string,
		snapshotId: string,
		limit: number = 1000,
		signal?: AbortSignal,
	): Promise<HttpResult<{ snapshot_id: string; result_count: number; results: OsanaDeltaRelation[] }>> {
		const query = new URLSearchParams({ repo_id: repoId });
		return fetchJson(
			joinUrl(this.baseUrl, `/analysis/snapshots/${encodeURIComponent(snapshotId)}/query-v2?${query.toString()}`),
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ operation: "relations", limit }),
			},
			this.timeoutMs,
			signal,
		);
	}
}

interface CodeTrackerEnvelope<T> {
	code?: number;
	message?: string;
	data?: T;
}

function unwrapCodeTracker<T>(raw: CodeTrackerEnvelope<T> | T): T {
	if (raw && typeof raw === "object" && "data" in raw && raw.data !== undefined) {
		return raw.data;
	}
	return raw as T;
}

export function normalizeMaterializationStatus(raw: string | undefined): MaterializationStatus {
	switch ((raw ?? "").toUpperCase()) {
		case "READY":
		case "SUCCESS":
			return "ready";
		case "PARTIAL":
			return "partial";
		case "FAILED":
			return "failed";
		case "NOT_APPLICABLE":
			return "not_applicable";
		default:
			return "not_ready";
	}
}

export class CodeTrackerClient {
	private readonly baseUrl: string;
	private readonly timeoutMs: number;

	constructor(baseUrl: string, timeoutMs: number = 15000) {
		this.baseUrl = baseUrl;
		this.timeoutMs = timeoutMs;
	}

	async triggerSpecificCommitsScan(
		repoId: string,
		commitIds: string[],
		signal?: AbortSignal,
	): Promise<HttpResult<{ repoId: string; repoScanTaskId: string; status: string }>> {
		const res = await fetchJson<CodeTrackerEnvelope<{ repoId: string; repoScanTaskId: string; status: string }>>(
			joinUrl(this.baseUrl, "/api/v1/evolution-history/jobs/specific-commits-scan"),
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ repoId, commitIds }),
			},
			this.timeoutMs,
			signal,
		);
		if (!res.ok) return res;
		return { ok: true, status: res.status, data: unwrapCodeTracker(res.data) };
	}

	async getRepoOverview(
		repoId: string,
		signal?: AbortSignal,
	): Promise<HttpResult<{ scanStatus?: { status?: string }; languages?: string[] }>> {
		const res = await fetchJson<CodeTrackerEnvelope<{ scanStatus?: { status?: string }; languages?: string[] }>>(
			joinUrl(this.baseUrl, `/api/v1/repos/${encodeURIComponent(repoId)}/overview`),
			{ method: "GET" },
			this.timeoutMs,
			signal,
		);
		if (!res.ok) return res;
		return { ok: true, status: res.status, data: unwrapCodeTracker(res.data) };
	}

	async getCommitCoverage(
		repoId: string,
		commitIds: string[],
		throughCommit: string,
		signal?: AbortSignal,
	): Promise<HttpResult<CodeTrackerCommitCoverage>> {
		const res = await fetchJson<CodeTrackerEnvelope<CodeTrackerCommitCoverage>>(
			joinUrl(this.baseUrl, `/api/v1/repos/${encodeURIComponent(repoId)}/commit-coverage`),
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ commitIds, throughCommit }),
			},
			this.timeoutMs,
			signal,
		);
		if (!res.ok) return res;
		return { ok: true, status: res.status, data: unwrapCodeTracker(res.data) };
	}

	async queryTrackChains(
		params: {
			repoId: string;
			name: string;
			filePath?: string;
			signature?: string;
			logicalModule?: string;
			throughCommit: string;
		},
		signal?: AbortSignal,
	): Promise<HttpResult<CodeTrackerTrackChainResult>> {
		const query = new URLSearchParams({
			repoId: params.repoId,
			name: params.name,
			throughCommit: params.throughCommit,
		});
		if (params.filePath) query.set("filePath", params.filePath);
		if (params.signature) query.set("signature", params.signature);
		if (params.logicalModule) query.set("logicalModule", params.logicalModule);

		const res = await fetchJson<
			CodeTrackerEnvelope<{
				cutoffEnforced?: boolean;
				throughCommit?: string;
				trackChains?: CodeTrackerTrackChain[];
				chains?: CodeTrackerTrackChain[];
			}>
		>(
			joinUrl(this.baseUrl, `/api/v1/evolution-history/track-chains?${query.toString()}`),
			{ method: "GET" },
			this.timeoutMs,
			signal,
		);
		if (!res.ok) return res;
		const payload = unwrapCodeTracker(res.data);
		return {
			ok: true,
			status: res.status,
			data: {
				cutoffEnforced: payload.cutoffEnforced === true,
				throughCommit: payload.throughCommit,
				chains: payload.trackChains ?? payload.chains ?? [],
			},
		};
	}

	async queryCloneDiff(
		repoPath: string,
		curCommit: string,
		signal?: AbortSignal,
	): Promise<HttpResult<CodeTrackerCloneDiff>> {
		const query = new URLSearchParams({ repoPath, curCommit });
		const res = await fetchJson<CodeTrackerEnvelope<CodeTrackerCloneDiff>>(
			joinUrl(this.baseUrl, `/api/v1/clones/diff?${query.toString()}`),
			{ method: "GET" },
			this.timeoutMs,
			signal,
		);
		if (!res.ok) return res;
		return { ok: true, status: res.status, data: unwrapCodeTracker(res.data) };
	}

	async queryFunctionSplits(
		repoId: string,
		commitId: string,
		signal?: AbortSignal,
	): Promise<HttpResult<CodeTrackerFunctionSplits>> {
		const query = new URLSearchParams({ repoId, commitId });
		const res = await fetchJson<CodeTrackerEnvelope<CodeTrackerFunctionSplits>>(
			joinUrl(this.baseUrl, `/api/v1/function-splits?${query.toString()}`),
			{ method: "GET" },
			this.timeoutMs,
			signal,
		);
		if (!res.ok) return res;
		return { ok: true, status: res.status, data: unwrapCodeTracker(res.data) };
	}

	async queryCoChangesByFile(
		repoId: string,
		filePath: string,
		limit: number = 20,
		signal?: AbortSignal,
	): Promise<HttpResult<{ cutoffEnforced?: boolean; pairs?: CodeTrackerCoChangePair[] }>> {
		const query = new URLSearchParams({ repoId, filePath, limit: String(limit) });
		const res = await fetchJson<
			CodeTrackerEnvelope<{ cutoffEnforced?: boolean; pairs?: CodeTrackerCoChangePair[] }>
		>(
			joinUrl(this.baseUrl, `/api/v1/physical-co-changes/pairs/by-file?${query.toString()}`),
			{ method: "GET" },
			this.timeoutMs,
			signal,
		);
		if (!res.ok) return res;
		return { ok: true, status: res.status, data: unwrapCodeTracker(res.data) };
	}
}

export interface PropagationEdge {
	from: string;
	to: string;
	relation: RelationName;
}

export interface PropagationBudget {
	maxDepth: number;
	maxNodes: number;
	maxEdges: number;
}

export interface ImpactPath {
	seed: string;
	target: string;
	edges: PropagationEdge[];
}

export interface PropagationResult {
	paths: ImpactPath[];
	visitedNodes: number;
	visitedEdges: number;
	budgetReached: "none" | "max_depth" | "max_nodes" | "max_edges";
	remainingFrontierCount: number;
}

export function propagateImpact(
	edges: PropagationEdge[],
	seeds: string[],
	budget: PropagationBudget,
): PropagationResult {
	const adjacency = new Map<string, PropagationEdge[]>();
	for (const edge of edges) {
		const list = adjacency.get(edge.from) ?? [];
		list.push(edge);
		adjacency.set(edge.from, list);
	}

	const visited = new Set<string>(seeds);
	const queue: Array<{ node: string; seed: string; path: PropagationEdge[] }> = seeds.map((seed) => ({
		node: seed,
		seed,
		path: [],
	}));
	const paths: ImpactPath[] = [];
	let visitedEdges = 0;
	let budgetReached: PropagationResult["budgetReached"] = "none";

	while (queue.length > 0) {
		const current = queue.shift()!;
		if (current.path.length >= budget.maxDepth) {
			const outgoing = adjacency.get(current.node) ?? [];
			if (outgoing.length > 0 && budgetReached === "none") {
				budgetReached = "max_depth";
			}
			continue;
		}
		const outgoing = adjacency.get(current.node) ?? [];
		for (const edge of outgoing) {
			if (visitedEdges >= budget.maxEdges) {
				budgetReached = "max_edges";
				return {
					paths,
					visitedNodes: visited.size,
					visitedEdges,
					budgetReached,
					remainingFrontierCount: queue.length + 1,
				};
			}
			visitedEdges += 1;
			const nextPath = [...current.path, edge];
			paths.push({ seed: current.seed, target: edge.to, edges: nextPath });
			if (!visited.has(edge.to)) {
				if (visited.size >= budget.maxNodes) {
					budgetReached = "max_nodes";
					return {
						paths,
						visitedNodes: visited.size,
						visitedEdges,
						budgetReached,
						remainingFrontierCount: queue.length + 1,
					};
				}
				visited.add(edge.to);
				queue.push({ node: edge.to, seed: current.seed, path: nextPath });
			}
		}
	}

	return {
		paths,
		visitedNodes: visited.size,
		visitedEdges,
		budgetReached,
		remainingFrontierCount: 0,
	};
}
