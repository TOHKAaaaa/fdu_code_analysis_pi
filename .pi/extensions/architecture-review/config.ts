import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type OsanaProfileId, PROTOCOL_MAJOR_VERSION } from "../../../tools/architecture-review-cli/protocol.ts";

export interface TrustedCliConfig {
	protocol_version: 1;
	executable: string;
	args: string[];
	timeout_ms: number;
	max_output_bytes: number;
	max_summary_findings: number;
	store_dir?: string;
	default_profile?: OsanaProfileId;
	backends?: {
		osanaBaseUrl?: string;
		codeTrackerBaseUrl?: string;
		osanaRepoId?: string;
		codeTrackerRepoId?: string;
	};
}

export interface ProjectRecommendation {
	profile?: OsanaProfileId;
	ruleset_path?: string;
	osana_repo_id?: string;
	code_tracker_repo_id?: string;
	configuration_ref?: string;
}

export type ConfigLoadResult =
	| { kind: "ok"; config: TrustedCliConfig; configPath: string }
	| { kind: "error"; code: string; message: string; configPath: string };

const ALLOWED_PROFILES: ReadonlySet<string> = new Set<OsanaProfileId>([
	"c-build-v1",
	"cpp-build-v1",
	"java-bytecode-v1",
	"typescript-node-v1",
	"python-package-v1",
]);

export function defaultUserConfigPath(): string {
	return process.env.PI_ARCH_REVIEW_CONFIG || join(homedir(), ".pi", "agent", "architecture-review.json");
}

export function loadTrustedUserConfig(explicitConfigPath?: string): ConfigLoadResult {
	const configPath = resolve(explicitConfigPath || defaultUserConfigPath());
	if (!existsSync(configPath)) {
		return {
			kind: "error",
			code: "CONFIG_MISSING",
			configPath,
			message: `Architecture review user config not found at ${configPath}. Create a user-level config with an absolute trusted CLI executable path.`,
		};
	}

	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(configPath, "utf8"));
	} catch (error) {
		return {
			kind: "error",
			code: "CONFIG_MALFORMED",
			configPath,
			message: `Invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			kind: "error",
			code: "CONFIG_INVALID",
			configPath,
			message: `Config at ${configPath} must be a JSON object.`,
		};
	}

	const obj = raw as Record<string, unknown>;
	if (obj.protocol_version !== PROTOCOL_MAJOR_VERSION) {
		return {
			kind: "error",
			code: "UNSUPPORTED_PROTOCOL_VERSION",
			configPath,
			message: `Unsupported protocol_version=${String(obj.protocol_version)} in ${configPath}; expected ${PROTOCOL_MAJOR_VERSION}.`,
		};
	}

	if (typeof obj.executable !== "string" || !obj.executable.trim()) {
		return {
			kind: "error",
			code: "CONFIG_INVALID_EXECUTABLE",
			configPath,
			message: "Config must declare a non-empty absolute executable path.",
		};
	}

	const executable = obj.executable.trim();
	if (!isAbsolute(executable)) {
		return {
			kind: "error",
			code: "EXECUTABLE_NOT_ABSOLUTE",
			configPath,
			message: `Configured executable must be an absolute path (PATH search is disabled): ${executable}`,
		};
	}

	if (!existsSync(executable)) {
		return {
			kind: "error",
			code: "EXECUTABLE_NOT_FOUND",
			configPath,
			message: `Configured CLI executable does not exist: ${executable}`,
		};
	}

	try {
		accessSync(executable, constants.F_OK);
	} catch {
		return {
			kind: "error",
			code: "EXECUTABLE_NOT_ACCESSIBLE",
			configPath,
			message: `Configured CLI executable is not accessible: ${executable}`,
		};
	}

	const args = Array.isArray(obj.args) ? obj.args : [];
	if (!args.every((item): item is string => typeof item === "string")) {
		return {
			kind: "error",
			code: "CONFIG_INVALID_ARGS",
			configPath,
			message: "Config args must be an array of strings.",
		};
	}

	const timeoutMs =
		typeof obj.timeout_ms === "number" && Number.isFinite(obj.timeout_ms) && obj.timeout_ms > 0
			? Math.min(obj.timeout_ms, 600_000)
			: 60_000;
	const maxOutputBytes =
		typeof obj.max_output_bytes === "number" && Number.isFinite(obj.max_output_bytes) && obj.max_output_bytes >= 1024
			? Math.min(obj.max_output_bytes, 16 * 1024 * 1024)
			: 2 * 1024 * 1024;
	const maxSummaryFindings =
		typeof obj.max_summary_findings === "number" &&
		Number.isInteger(obj.max_summary_findings) &&
		obj.max_summary_findings >= 1
			? Math.min(obj.max_summary_findings, 100)
			: 15;

	const defaultProfile =
		typeof obj.default_profile === "string" && ALLOWED_PROFILES.has(obj.default_profile)
			? (obj.default_profile as OsanaProfileId)
			: undefined;

	const backendsObj =
		obj.backends && typeof obj.backends === "object" && !Array.isArray(obj.backends)
			? (obj.backends as Record<string, unknown>)
			: undefined;

	return {
		kind: "ok",
		configPath,
		config: {
			protocol_version: 1,
			executable,
			args,
			timeout_ms: timeoutMs,
			max_output_bytes: maxOutputBytes,
			max_summary_findings: maxSummaryFindings,
			...(typeof obj.store_dir === "string" && obj.store_dir.trim() ? { store_dir: obj.store_dir.trim() } : {}),
			...(defaultProfile ? { default_profile: defaultProfile } : {}),
			...(backendsObj
				? {
						backends: {
							...(typeof backendsObj.osanaBaseUrl === "string" ? { osanaBaseUrl: backendsObj.osanaBaseUrl } : {}),
							...(typeof backendsObj.codeTrackerBaseUrl === "string"
								? { codeTrackerBaseUrl: backendsObj.codeTrackerBaseUrl }
								: {}),
							...(typeof backendsObj.osanaRepoId === "string" ? { osanaRepoId: backendsObj.osanaRepoId } : {}),
							...(typeof backendsObj.codeTrackerRepoId === "string"
								? { codeTrackerRepoId: backendsObj.codeTrackerRepoId }
								: {}),
						},
					}
				: {}),
		},
	};
}

/**
 * Project-level settings may provide advisory profile/ruleset defaults only;
 * executable paths, args, and store directories are strictly ignored.
 */
export function loadProjectRecommendation(repoRoot: string): ProjectRecommendation {
	const filePath = join(repoRoot, ".pi", "architecture-review.project.json");
	if (!existsSync(filePath)) return {};
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const rec: ProjectRecommendation = {};
		if (typeof raw.profile === "string" && ALLOWED_PROFILES.has(raw.profile)) {
			rec.profile = raw.profile as OsanaProfileId;
		}
		if (typeof raw.ruleset_path === "string" && raw.ruleset_path.trim()) {
			rec.ruleset_path = raw.ruleset_path.trim();
		}
		if (typeof raw.osana_repo_id === "string" && raw.osana_repo_id.trim()) {
			rec.osana_repo_id = raw.osana_repo_id.trim();
		}
		if (typeof raw.code_tracker_repo_id === "string" && raw.code_tracker_repo_id.trim()) {
			rec.code_tracker_repo_id = raw.code_tracker_repo_id.trim();
		}
		if (typeof raw.configuration_ref === "string" && raw.configuration_ref.trim()) {
			rec.configuration_ref = raw.configuration_ref.trim();
		}
		return rec;
	} catch {
		return {};
	}
}
