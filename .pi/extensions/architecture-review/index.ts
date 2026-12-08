import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { int, lit, obj, opt, str, union } from "../../../packages/schema/src/index.ts";
import { assertPathWithinRepo, resolveCommitTarget } from "../../../tools/architecture-review-cli/git.ts";
import type {
	FindingDetailResponse,
	GitLineHistoryResponse,
	HistoryFallbackMode,
	OsanaProfileId,
	ReadinessResponse,
	ReviewEnvelope,
} from "../../../tools/architecture-review-cli/protocol.ts";
import { loadProjectRecommendation, loadTrustedUserConfig, type TrustedCliConfig } from "./config.ts";
import { AdapterProcessTracker, type AdapterRunResult, runTrustedAdapter } from "./runner.ts";

const SESSION_ENTRY_TYPE = "architecture-review-summary";

const ProfileSchema = union([
	lit("c-build-v1"),
	lit("cpp-build-v1"),
	lit("java-bytecode-v1"),
	lit("typescript-node-v1"),
	lit("python-package-v1"),
]);

const HistoryFallbackSchema = union([lit("auto"), lit("git_log"), lit("none")]);

const ReadinessParamsSchema = obj({
	base: opt(str({ description: "Optional explicit base Git ref or full SHA." })),
	head: opt(str({ description: "Target head Git ref or full SHA (defaults to HEAD)." })),
	parent: opt(int({ minimum: 1, description: "Explicit 1-based parent index for merge commits." })),
	profile: opt(ProfileSchema),
});

const ReviewParamsSchema = obj({
	base: opt(str({ description: "Optional explicit base Git ref or full SHA." })),
	head: opt(str({ description: "Target head Git ref or full SHA (defaults to HEAD)." })),
	parent: opt(int({ minimum: 1, description: "Explicit 1-based parent index for merge commits." })),
	profile: opt(ProfileSchema),
	ruleset_path: opt(
		str({ description: "Repository-relative path to constraints YAML (default architecture/constraints.yaml)." }),
	),
	history_fallback: opt(HistoryFallbackSchema),
	budget: opt(
		obj({
			max_depth: opt(int({ minimum: 1, maximum: 10 })),
			max_nodes: opt(int({ minimum: 1, maximum: 2000 })),
			max_edges: opt(int({ minimum: 1, maximum: 5000 })),
			max_history_entities: opt(int({ minimum: 1, maximum: 200 })),
			max_git_log_commits: opt(int({ minimum: 1, maximum: 100 })),
		}),
	),
});

const FindingParamsSchema = obj({
	review_id: str({ minLength: 1, description: "Review ID returned by review_architecture_change." }),
	finding_id: str({
		pattern: "^F-[0-9a-f]{16}$",
		description: "Stable finding ID (F-<16 lowercase hex chars>) within that review.",
	}),
});

const GitLineHistoryParamsSchema = obj({
	path: str({ minLength: 1, description: "Repository-relative POSIX path to the source file." }),
	start_line: int({ minimum: 1, description: "1-based inclusive start line number." }),
	end_line: int({ minimum: 1, description: "1-based inclusive end line number (>= start_line)." }),
	through: opt(str({ description: "Optional Git ref or full SHA cutoff (defaults to HEAD; prevents lookahead)." })),
	max_commits: opt(int({ minimum: 1, maximum: 100, description: "Maximum number of commits to return (default 20)." })),
});

export interface ParsedCommandArgs {
	base?: string;
	head?: string;
	parent?: number;
	profile?: OsanaProfileId;
	rulesetPath?: string;
	historyFallback?: HistoryFallbackMode;
}

export function parseArchReviewCommandArgs(rawArgs: string): { ok: true; value: ParsedCommandArgs } | { ok: false; message: string } {
	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
	const parsed: ParsedCommandArgs = {};
	const positionals: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--parent") {
			const next = tokens[++i];
			const num = Number(next);
			if (!next || !Number.isInteger(num) || num < 1) {
				return { ok: false, message: "Invalid --parent value; expected a positive integer (e.g. --parent 1)." };
			}
			parsed.parent = num;
		} else if (token === "--profile") {
			const next = tokens[++i];
			if (!next) return { ok: false, message: "Missing value after --profile." };
			parsed.profile = next as OsanaProfileId;
		} else if (token === "--ruleset") {
			const next = tokens[++i];
			if (!next) return { ok: false, message: "Missing value after --ruleset." };
			parsed.rulesetPath = next;
		} else if (token === "--history-fallback") {
			const next = tokens[++i];
			if (next !== "auto" && next !== "git_log" && next !== "none") {
				return { ok: false, message: "Invalid --history-fallback value; expected auto, git_log, or none." };
			}
			parsed.historyFallback = next;
		} else if (token.startsWith("--")) {
			return { ok: false, message: `Unknown option: ${token}` };
		} else {
			positionals.push(token);
		}
	}

	if (positionals.length === 1) {
		const spec = positionals[0];
		if (spec.includes("..")) {
			const [base, head] = spec.split("..", 2);
			if (base) parsed.base = base;
			if (head) parsed.head = head;
		} else {
			parsed.head = spec;
		}
	} else if (positionals.length === 2) {
		parsed.base = positionals[0];
		parsed.head = positionals[1];
	} else if (positionals.length > 2) {
		return { ok: false, message: "Too many positional arguments. Usage: /arch-review [base..head | head] [--parent N] [--profile P] [--ruleset path]" };
	}

	return { ok: true, value: parsed };
}

export function formatReadinessSummary(doc: ReadinessResponse): string {
	const lines = [
		`Architecture readiness: ${doc.readiness}`,
		`Repository: ${doc.repository.id} (${doc.repository.fingerprint.slice(0, 19)}...)`,
		`Base SHA: ${doc.range.base_sha}`,
		`Head SHA: ${doc.range.head_sha}`,
	];
	if (doc.manifest_id) {
		lines.push(`Manifest ID: ${doc.manifest_id}`);
	}
	if (doc.missing.length > 0) {
		lines.push(`Missing: ${doc.missing.join(", ")}`);
		lines.push("Action required: run the separate operator preparation workflow before invoking architecture review.");
	}
	for (const diag of doc.diagnostics) {
		lines.push(`[${diag.severity}] ${diag.stage}/${diag.code}: ${diag.message}`);
	}
	return lines.join("\n");
}

export function formatBoundedReviewSummary(review: ReviewEnvelope, maxFindings: number): string {
	const counts = {
		rule_violation: 0,
		risk_candidate: 0,
		fact: 0,
		unknown: 0,
	};
	for (const finding of review.findings) {
		counts[finding.kind] += 1;
	}

	const lines = [
		`Architecture review ${review.review_id} (${review.outcome})`,
		`Repository: ${review.repository.id}`,
		`Base SHA: ${review.base_sha}`,
		`Head SHA: ${review.head_sha}`,
		`Parent strategy: ${review.parent_strategy ?? "unspecified"}`,
		`Ruleset: ${review.ruleset.id} (${review.ruleset.digest.slice(0, 19)}...)`,
		`Preparation IDs: ${(review.preparation_ids ?? []).join(", ") || "none"}`,
		`Counts: rule_violation=${counts.rule_violation}, risk_candidate=${counts.risk_candidate}, fact=${counts.fact}, unknown=${counts.unknown}`,
	];

	if (review.findings.length === 0) {
		if (review.outcome === "completed") {
			lines.push("Result: no findings in the reported scope.");
		} else {
			lines.push("Result: no findings returned, but review did not complete cleanly; inspect diagnostics and coverage.");
		}
	} else {
		const shown = review.findings.slice(0, maxFindings);
		lines.push(`Findings (${shown.length}/${review.findings.length} shown; use get_architecture_finding for full evidence):`);
		for (const finding of shown) {
			const extra =
				finding.kind === "rule_violation"
					? ` [rule=${finding.rule_id}]`
					: finding.kind === "unknown"
						? ` [reason=${finding.unknown_reason}]`
						: finding.kind === "risk_candidate" && finding.confidence_score !== undefined
							? ` [ranking_score=${finding.confidence_score} (uncalibrated)]`
							: "";
			lines.push(`- ${finding.id} (${finding.kind})${extra}: ${finding.title}`);
		}
		if (review.findings.length > shown.length) {
			const remainingIds = review.findings.slice(shown.length).map((f) => f.id);
			lines.push(`Truncated finding IDs (${remainingIds.length}): ${remainingIds.join(", ")}`);
		}
	}

	const incompleteCoverage = review.coverage.filter((c) => c.status !== "complete");
	if (incompleteCoverage.length > 0) {
		lines.push("Coverage limits:");
		for (const cov of incompleteCoverage) {
			lines.push(`- [${cov.component}:${cov.status}] ${cov.scope}${cov.reason ? ` (${cov.reason})` : ""}`);
		}
	}

	if (review.diagnostics.length > 0) {
		lines.push("Diagnostics:");
		for (const diag of review.diagnostics) {
			lines.push(`- [${diag.severity}] ${diag.stage}/${diag.code}: ${diag.message}`);
		}
	}

	return lines.join("\n");
}

export function formatFindingDetail(detail: FindingDetailResponse): string {
	const finding = detail.finding;
	const lines = [
		`Finding ${finding.id} in review ${detail.review_id}`,
		`Classification: ${finding.kind}`,
		`Title: ${finding.title}`,
		`Summary: ${finding.summary}`,
		`Coverage IDs: ${finding.coverage_ids.join(", ") || "none"}`,
	];
	if (finding.kind === "rule_violation") {
		lines.push(`Rule: ${finding.rule_id} (${finding.rule_digest})`);
	} else if (finding.kind === "unknown") {
		lines.push(`Unknown reason: ${finding.unknown_reason}${finding.detail ? ` — ${finding.detail}` : ""}`);
	} else if (finding.kind === "risk_candidate") {
		lines.push(`Risk reason: ${finding.reason}`);
		if (finding.confidence_score !== undefined) {
			lines.push(`Ranking score (uncalibrated, not a probability): ${finding.confidence_score}`);
		}
	}
	if (finding.dependency_change) {
		const dc = finding.dependency_change;
		lines.push(
			`Dependency change: ${dc.kind} ${dc.from} -[${dc.relation}${dc.relation_subtype ? `:${dc.relation_subtype}` : ""}]-> ${dc.to}${dc.target_semantics ? ` (${dc.target_semantics})` : ""}`,
		);
	}
	if (finding.history_state) {
		const hs = finding.history_state;
		lines.push(
			`History state: ${hs.kind} (scope=${hs.scope}${hs.through_sha ? `, through=${hs.through_sha}` : ""}${hs.reason ? `, reason=${hs.reason}` : ""})`,
		);
	}
	if (detail.evidence && detail.evidence.length > 0) {
		lines.push("Evidence:");
		for (const ev of detail.evidence) {
			const locs = ev.locations.map((l) => `${l.path}:${l.start_line}${l.symbol ? ` (${l.symbol})` : ""}`).join(", ");
			lines.push(`- [${ev.id}/${ev.kind}/${ev.producer}] ${ev.summary}${locs ? ` @ ${locs}` : ""}`);
		}
	}
	return lines.join("\n");
}

export function formatGitLineHistory(doc: GitLineHistoryResponse): string {
	const lines = [
		`Git line history (${doc.mode}, fallback without cross-file unified_id)`,
		`Repository: ${doc.repository.id}`,
		`Target: ${doc.path}:${doc.start_line}-${doc.end_line}`,
		`Through SHA: ${doc.through_sha} (cutoff_enforced=true)`,
		`Commits: ${doc.commits.length}${doc.truncated ? " (truncated)" : ""}`,
	];
	for (const commit of doc.commits) {
		lines.push(`- ${commit.commit_sha.slice(0, 12)} | ${commit.author_date.slice(0, 10)} | ${commit.subject}`);
	}
	if (doc.diagnostics.length > 0) {
		lines.push("Diagnostics:");
		for (const diag of doc.diagnostics) {
			lines.push(`- [${diag.severity}] ${diag.stage}/${diag.code}: ${diag.message}`);
		}
	}
	return lines.join("\n");
}

function buildAdapterErrorText(result: Exclude<AdapterRunResult, { kind: "protocol_ok" }>): string {
	switch (result.kind) {
		case "cancelled":
			return `Architecture review cancelled: ${result.message}`;
		case "protocol_error":
			return `Protocol validation failed (exit ${result.exitCode}): ${result.message}`;
		case "structured_error":
			return `Adapter error [${result.code}] (exit ${result.exitCode}): ${result.message}`;
	}
}

export function buildSessionMetadataEntry(review: ReviewEnvelope): Record<string, unknown> {
	// Persist locating metadata and counts only — never full graphs, indices, or long source snippets.
	return {
		review_id: review.review_id,
		outcome: review.outcome,
		repository_id: review.repository.id,
		base_sha: review.base_sha,
		head_sha: review.head_sha,
		ruleset_id: review.ruleset.id,
		ruleset_digest: review.ruleset.digest,
		finding_ids: review.findings.map((f) => f.id),
		created_at: review.created_at ?? new Date().toISOString(),
	};
}

function resolveProfileAndBackends(
	cwd: string,
	config: TrustedCliConfig,
	input: { profile?: OsanaProfileId; rulesetPath?: string },
): {
	ok: true;
	profile: OsanaProfileId;
	rulesetPath?: string;
	configurationRef?: string;
	backends: TrustedCliConfig["backends"];
} | { ok: false; message: string } {
	const rec = loadProjectRecommendation(cwd);
	const profile = input.profile ?? rec.profile ?? config.default_profile;
	if (!profile) {
		return {
			ok: false,
			message:
				"Analysis profile is required (one of c-build-v1, cpp-build-v1, java-bytecode-v1, typescript-node-v1, python-package-v1). Provide profile explicitly or configure default_profile.",
		};
	}

	const rulesetPath = input.rulesetPath ?? rec.ruleset_path;
	if (rulesetPath) {
		const check = assertPathWithinRepo(cwd, rulesetPath);
		if (!check.ok) {
			return { ok: false, message: check.message };
		}
	}

	return {
		ok: true,
		profile,
		rulesetPath,
		configurationRef: rec.configuration_ref,
		backends: {
			...config.backends,
			...(rec.osana_repo_id && !config.backends?.osanaRepoId ? { osanaRepoId: rec.osana_repo_id } : {}),
			...(rec.code_tracker_repo_id && !config.backends?.codeTrackerRepoId
				? { codeTrackerRepoId: rec.code_tracker_repo_id }
				: {}),
		},
	};
}

export default function architectureReviewExtension(pi: ExtensionAPI): void {
	const tracker = new AdapterProcessTracker();

	pi.on("session_shutdown", () => {
		tracker.killAll();
	});

	pi.registerTool({
		name: "check_architecture_readiness",
		label: "Check Architecture Readiness",
		description:
			"Read-only check verifying whether Osana Py spatial snapshots and CodeTracker v2 history coverage are prepared for the exact base/head commits and profile. Never triggers ingestion.",
		promptSnippet: "Verify prepared Osana Py and CodeTracker v2 data readiness before an architecture review (read-only)",
		promptGuidelines: [
			"Always run check_architecture_readiness before review_architecture_change.",
			"If readiness is not_ready/partial/failed, instruct the operator to run /skill:architecture-prepare; never start ingestion from review.",
		],
		parameters: ReadinessParamsSchema as never,
		async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
			const params = rawParams as { base?: string; head?: string; parent?: number; profile?: OsanaProfileId };
			const cfgResult = loadTrustedUserConfig();
			if (cfgResult.kind === "error") {
				return {
					content: [{ type: "text", text: `Configuration error [${cfgResult.code}]: ${cfgResult.message}` }],
					details: { ok: false, code: cfgResult.code },
				};
			}

			const target = resolveCommitTarget(ctx.cwd, {
				base: params.base,
				head: params.head,
				parent: params.parent,
			});
			if (target.kind === "error") {
				return {
					content: [{ type: "text", text: `Reference error [${target.code}]: ${target.message}` }],
					details: { ok: false, code: target.code },
				};
			}
			if (target.kind === "merge_strategy_required") {
				return {
					content: [{ type: "text", text: target.message }],
					details: { ok: false, code: "MERGE_STRATEGY_REQUIRED", parents: target.parents },
				};
			}

			const resolved = resolveProfileAndBackends(target.repoRoot, cfgResult.config, {
				profile: params.profile,
			});
			if (!resolved.ok) {
				return {
					content: [{ type: "text", text: resolved.message }],
					details: { ok: false, code: "PROFILE_REQUIRED" },
				};
			}

			const runResult = await runTrustedAdapter(
				cfgResult.config,
				"readiness",
				{
					cwd: target.repoRoot,
					base: target.baseSha,
					head: target.headSha,
					profile: resolved.profile,
					configuration_ref: resolved.configurationRef,
					store_dir: cfgResult.config.store_dir,
				},
				{ signal, tracker },
			);

			if (runResult.kind !== "protocol_ok") {
				return {
					content: [{ type: "text", text: buildAdapterErrorText(runResult) }],
					details: { ok: false, kind: runResult.kind, exitCode: runResult.exitCode },
				};
			}

			if (runResult.document.kind !== "readiness") {
				return {
					content: [{ type: "text", text: `Protocol error: expected readiness document, got ${runResult.document.kind}.` }],
					details: { ok: false, kind: "protocol_error" },
				};
			}

			return {
				content: [{ type: "text", text: formatReadinessSummary(runResult.document) }],
				details: {
					ok: runResult.document.readiness === "ready",
					readiness: runResult.document.readiness,
					manifest_id: runResult.document.manifest_id,
					base_sha: runResult.document.range.base_sha,
					head_sha: runResult.document.range.head_sha,
				},
			};
		},
	});

	pi.registerTool({
		name: "review_architecture_change",
		label: "Review Architecture Change",
		description:
			"Run a bounded architecture review against prepared Osana Py snapshots, CodeTracker v2 history (through head SHA), and repository constraints.yaml. Fails with not_ready if data is unprepared.",
		promptSnippet: "Run a prepared commit-level architecture constraint review and return bounded finding IDs",
		promptGuidelines: [
			"Distinguish rule_violation, risk_candidate, fact, and unknown; cite finding IDs and coverage limits.",
			"Never convert a partial/failed/cancelled empty run into a clean pass.",
		],
		parameters: ReviewParamsSchema as never,
		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = rawParams as {
				base?: string;
				head?: string;
				parent?: number;
				profile?: OsanaProfileId;
				ruleset_path?: string;
				history_fallback?: HistoryFallbackMode;
				budget?: {
					max_depth?: number;
					max_nodes?: number;
					max_edges?: number;
					max_history_entities?: number;
					max_git_log_commits?: number;
				};
			};
			const cfgResult = loadTrustedUserConfig();
			if (cfgResult.kind === "error") {
				return {
					content: [{ type: "text", text: `Configuration error [${cfgResult.code}]: ${cfgResult.message}` }],
					details: { ok: false, code: cfgResult.code },
				};
			}

			const target = resolveCommitTarget(ctx.cwd, {
				base: params.base,
				head: params.head,
				parent: params.parent,
			});
			if (target.kind === "error") {
				return {
					content: [{ type: "text", text: `Reference error [${target.code}]: ${target.message}` }],
					details: { ok: false, code: target.code },
				};
			}
			if (target.kind === "merge_strategy_required") {
				return {
					content: [{ type: "text", text: target.message }],
					details: { ok: false, code: "MERGE_STRATEGY_REQUIRED", parents: target.parents },
				};
			}

			const resolved = resolveProfileAndBackends(target.repoRoot, cfgResult.config, {
				profile: params.profile,
				rulesetPath: params.ruleset_path,
			});
			if (!resolved.ok) {
				return {
					content: [{ type: "text", text: resolved.message }],
					details: { ok: false, code: "INVALID_REVIEW_CONFIG" },
				};
			}

			const runResult = await runTrustedAdapter(
				cfgResult.config,
				"review",
				{
					cwd: target.repoRoot,
					base: target.baseSha,
					head: target.headSha,
					profile: resolved.profile,
					configuration_ref: resolved.configurationRef,
					ruleset_path: resolved.rulesetPath,
					...(params.history_fallback ? { history_fallback: params.history_fallback } : {}),
					backends: resolved.backends,
					store_dir: cfgResult.config.store_dir,
					...(params.budget ? { budget: params.budget } : {}),
				},
				{
					signal,
					tracker,
					onProgress: (line) => {
						onUpdate?.({ content: [{ type: "text", text: line }], details: { stage: "progress" } });
						if (ctx.hasUI) ctx.ui.setStatus("arch-review", line);
					},
				},
			);

			if (ctx.hasUI) ctx.ui.setStatus("arch-review", undefined);

			if (runResult.kind !== "protocol_ok") {
				return {
					content: [{ type: "text", text: buildAdapterErrorText(runResult) }],
					details: { ok: false, kind: runResult.kind, exitCode: runResult.exitCode },
				};
			}

			if (runResult.document.kind === "readiness") {
				return {
					content: [{ type: "text", text: formatReadinessSummary(runResult.document) }],
					details: { ok: false, readiness: runResult.document.readiness, missing: runResult.document.missing },
				};
			}

			if (runResult.document.kind !== "review") {
				return {
					content: [{ type: "text", text: `Protocol error: expected review document, got ${runResult.document.kind}.` }],
					details: { ok: false, kind: "protocol_error" },
				};
			}

			const review = runResult.document;
			pi.appendEntry(SESSION_ENTRY_TYPE, buildSessionMetadataEntry(review));

			return {
				content: [{ type: "text", text: formatBoundedReviewSummary(review, cfgResult.config.max_summary_findings) }],
				details: buildSessionMetadataEntry(review),
			};
		},
	});

	pi.registerTool({
		name: "get_architecture_finding",
		label: "Get Architecture Finding",
		description:
			"Retrieve detailed supporting evidence, rule source, dependency change, and history state for a single finding ID from an existing architecture review.",
		promptSnippet: "Fetch full evidence and rule/source provenance for one architecture review finding ID",
		promptGuidelines: ["Use only for findings needing deeper inspection; pass both review_id and finding_id."],
		parameters: FindingParamsSchema as never,
		async execute(_toolCallId, rawParams, signal) {
			const params = rawParams as { review_id: string; finding_id: string };
			const cfgResult = loadTrustedUserConfig();
			if (cfgResult.kind === "error") {
				return {
					content: [{ type: "text", text: `Configuration error [${cfgResult.code}]: ${cfgResult.message}` }],
					details: { ok: false, code: cfgResult.code },
				};
			}

			const runResult = await runTrustedAdapter(
				cfgResult.config,
				"finding",
				{
					review_id: params.review_id,
					finding_id: params.finding_id,
					store_dir: cfgResult.config.store_dir,
				},
				{ signal, tracker },
			);

			if (runResult.kind !== "protocol_ok") {
				return {
					content: [{ type: "text", text: buildAdapterErrorText(runResult) }],
					details: { ok: false, kind: runResult.kind, exitCode: runResult.exitCode },
				};
			}

			if (runResult.document.kind !== "finding_detail") {
				return {
					content: [
						{ type: "text", text: `Protocol error: expected finding_detail document, got ${runResult.document.kind}.` },
					],
					details: { ok: false, kind: "protocol_error" },
				};
			}

			return {
				content: [{ type: "text", text: formatFindingDetail(runResult.document) }],
				details: {
					ok: true,
					review_id: runResult.document.review_id,
					finding_id: runResult.document.finding.id,
					finding_kind: runResult.document.finding.kind,
				},
			};
		},
	});

	pi.registerTool({
		name: "get_git_line_history",
		label: "Get Git Line History",
		description:
			"Read-only fallback history lookup using `git log -L <start>,<end>:<path> <through>` for languages outside CodeTracker v2 (e.g. TypeScript/Python) or repositories without scanned CodeTracker v2 history. Enforces repo path containment and head SHA cutoff.",
		promptSnippet:
			"Query line-range Git history (`git log -L`) through a fixed SHA as a fallback when CodeTracker v2 is unavailable or language is unsupported",
		promptGuidelines: [
			"Use when CodeTracker v2 does not support the language (non-C/C++/Java) or has not scanned the repository.",
			"Disclose that git log -L is a line-range fallback and does not provide cross-file unified_id, co-change, or clone tracking.",
		],
		parameters: GitLineHistoryParamsSchema as never,
		async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
			const params = rawParams as {
				path: string;
				start_line: number;
				end_line: number;
				through?: string;
				max_commits?: number;
			};

			const cfgResult = loadTrustedUserConfig();
			if (cfgResult.kind === "error") {
				return {
					content: [{ type: "text", text: `Configuration error [${cfgResult.code}]: ${cfgResult.message}` }],
					details: { ok: false, code: cfgResult.code },
				};
			}

			const pathCheck = assertPathWithinRepo(ctx.cwd, params.path);
			if (!pathCheck.ok) {
				return {
					content: [{ type: "text", text: `Path error: ${pathCheck.message}` }],
					details: { ok: false, code: "PATH_OUT_OF_REPO" },
				};
			}

			const runResult = await runTrustedAdapter(
				cfgResult.config,
				"git-history",
				{
					cwd: ctx.cwd,
					path: pathCheck.relativePosixPath,
					start_line: params.start_line,
					end_line: params.end_line,
					...(params.through ? { through: params.through } : {}),
					...(params.max_commits ? { max_commits: params.max_commits } : {}),
				},
				{ signal, tracker },
			);

			if (runResult.kind !== "protocol_ok") {
				return {
					content: [{ type: "text", text: buildAdapterErrorText(runResult) }],
					details: { ok: false, kind: runResult.kind, exitCode: runResult.exitCode },
				};
			}

			if (runResult.document.kind !== "git_line_history") {
				return {
					content: [
						{ type: "text", text: `Protocol error: expected git_line_history document, got ${runResult.document.kind}.` },
					],
					details: { ok: false, kind: "protocol_error" },
				};
			}

			return {
				content: [{ type: "text", text: formatGitLineHistory(runResult.document) }],
				details: {
					ok: true,
					mode: runResult.document.mode,
					through_sha: runResult.document.through_sha,
					commit_count: runResult.document.commits.length,
					truncated: runResult.document.truncated,
				},
			};
		},
	});

	pi.registerCommand("arch-review", {
		description: "Run an architecture constraint review on prepared spatial and history evidence",
		handler: async (args, ctx) => {
			const parsedArgs = parseArchReviewCommandArgs(args || "");
			if (!parsedArgs.ok) {
				ctx.ui.notify(parsedArgs.message, "error");
				return;
			}

			const cfgResult = loadTrustedUserConfig();
			if (cfgResult.kind === "error") {
				ctx.ui.notify(`[${cfgResult.code}] ${cfgResult.message}`, "error");
				return;
			}

			const target = resolveCommitTarget(ctx.cwd, {
				base: parsedArgs.value.base,
				head: parsedArgs.value.head,
				parent: parsedArgs.value.parent,
			});
			if (target.kind === "error") {
				ctx.ui.notify(`[${target.code}] ${target.message}`, "error");
				return;
			}
			if (target.kind === "merge_strategy_required") {
				ctx.ui.notify(target.message, "warning");
				return;
			}

			const resolved = resolveProfileAndBackends(target.repoRoot, cfgResult.config, {
				profile: parsedArgs.value.profile,
				rulesetPath: parsedArgs.value.rulesetPath,
			});
			if (!resolved.ok) {
				ctx.ui.notify(resolved.message, "error");
				return;
			}

			ctx.ui.notify(
				`Checking architecture readiness for ${target.baseSha.slice(0, 12)}..${target.headSha.slice(0, 12)} (${target.parentStrategy})`,
				"info",
			);

			const readinessResult = await runTrustedAdapter(
				cfgResult.config,
				"readiness",
				{
					cwd: target.repoRoot,
					base: target.baseSha,
					head: target.headSha,
					profile: resolved.profile,
					configuration_ref: resolved.configurationRef,
					store_dir: cfgResult.config.store_dir,
				},
				{ tracker },
			);
			if (readinessResult.kind !== "protocol_ok") {
				ctx.ui.notify(buildAdapterErrorText(readinessResult), "error");
				return;
			}
			if (readinessResult.document.kind !== "readiness" || readinessResult.document.readiness !== "ready") {
				const summary =
					readinessResult.document.kind === "readiness"
						? formatReadinessSummary(readinessResult.document)
						: `Unexpected document kind: ${readinessResult.document.kind}`;
				ctx.ui.notify(summary, "warning");
				return;
			}

			ctx.ui.setStatus("arch-review", "Running architecture review...");
			const reviewResult = await runTrustedAdapter(
				cfgResult.config,
				"review",
				{
					cwd: target.repoRoot,
					base: target.baseSha,
					head: target.headSha,
					profile: resolved.profile,
					configuration_ref: resolved.configurationRef,
					ruleset_path: resolved.rulesetPath,
					...(parsedArgs.value.historyFallback ? { history_fallback: parsedArgs.value.historyFallback } : {}),
					backends: resolved.backends,
					store_dir: cfgResult.config.store_dir,
				},
				{
					tracker,
					onProgress: (line) => ctx.ui.setStatus("arch-review", line),
				},
			);
			ctx.ui.setStatus("arch-review", undefined);

			if (reviewResult.kind !== "protocol_ok") {
				ctx.ui.notify(buildAdapterErrorText(reviewResult), "error");
				return;
			}
			if (reviewResult.document.kind !== "review") {
				ctx.ui.notify(`Unexpected document kind: ${reviewResult.document.kind}`, "error");
				return;
			}

			const review = reviewResult.document;
			pi.appendEntry(SESSION_ENTRY_TYPE, buildSessionMetadataEntry(review));
			ctx.ui.notify(
				formatBoundedReviewSummary(review, cfgResult.config.max_summary_findings),
				review.outcome === "completed" ? "info" : "warning",
			);
		},
	});
}
