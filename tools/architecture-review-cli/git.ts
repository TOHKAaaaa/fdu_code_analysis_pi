import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { sha256Digest } from "./protocol.ts";

export type GitTargetResult =
	| {
			kind: "resolved";
			repoRoot: string;
			repoFingerprint: string;
			baseSha: string;
			headSha: string;
			parentStrategy: string;
			parents: string[];
	  }
	| {
			kind: "merge_strategy_required";
			repoRoot: string;
			headSha: string;
			parents: string[];
			message: string;
	  }
	| {
			kind: "error";
			code: string;
			message: string;
	  };

function runGit(cwd: string, args: string[]): { ok: true; stdout: string } | { ok: false; stderr: string } {
	try {
		const stdout = execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, stdout: stdout.trim() };
	} catch (error) {
		const stderr =
			error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
				? error.stderr.trim()
				: error instanceof Error
					? error.message
					: String(error);
		return { ok: false, stderr };
	}
}

export function resolveRepoRoot(cwd: string): { ok: true; repoRoot: string } | { ok: false; message: string } {
	if (!cwd || !existsSync(cwd)) {
		return { ok: false, message: `Repository directory does not exist: ${cwd}` };
	}
	const result = runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!result.ok || !result.stdout) {
		return { ok: false, message: `Directory is not inside a Git repository: ${result.stderr || cwd}` };
	}
	return { ok: true, repoRoot: realpathSync(result.stdout) };
}

export function computeRepoFingerprint(repoRoot: string): string {
	const origin = runGit(repoRoot, ["config", "--get", "remote.origin.url"]);
	const rootCommit = runGit(repoRoot, ["rev-list", "--max-parents=0", "HEAD"]);
	const normalizedRoot = realpathSync(repoRoot).replace(/\\/g, "/");
	return sha256Digest({
		origin: origin.ok && origin.stdout ? origin.stdout : null,
		root_commits: rootCommit.ok && rootCommit.stdout ? rootCommit.stdout.split(/\r?\n/).sort() : [],
		repo_root: normalizedRoot,
	});
}

function resolveFullSha(repoRoot: string, ref: string): { ok: true; sha: string } | { ok: false; message: string } {
	if (!ref || /[\0\r\n]/.test(ref) || ref.startsWith("-")) {
		return { ok: false, message: `Invalid Git ref: ${ref}` };
	}
	const res = runGit(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
	if (!res.ok || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(res.stdout.toLowerCase())) {
		return { ok: false, message: `Unable to resolve commit ref "${ref}": ${res.stderr || "not a commit"}` };
	}
	return { ok: true, sha: res.stdout.toLowerCase() };
}

export function resolveCommitTarget(
	cwd: string,
	options: { base?: string; head?: string; parent?: number },
): GitTargetResult {
	const rootResult = resolveRepoRoot(cwd);
	if (!rootResult.ok) {
		return { kind: "error", code: "NOT_A_GIT_REPO", message: rootResult.message };
	}
	const { repoRoot } = rootResult;

	if (options.base !== undefined && options.parent !== undefined) {
		return {
			kind: "error",
			code: "CONFLICTING_BASE_AND_PARENT",
			message: "Specify either explicit base ref or merge parent index, not both.",
		};
	}

	const headRef = options.head?.trim() || "HEAD";
	const headRes = resolveFullSha(repoRoot, headRef);
	if (!headRes.ok) {
		return { kind: "error", code: "INVALID_HEAD_REF", message: headRes.message };
	}
	const headSha = headRes.sha;

	const parentLine = runGit(repoRoot, ["rev-list", "--parents", "-n", "1", headSha]);
	if (!parentLine.ok || !parentLine.stdout) {
		return { kind: "error", code: "GIT_PARENT_LOOKUP_FAILED", message: parentLine.stderr || "Failed to read parents" };
	}
	const tokens = parentLine.stdout.split(/\s+/);
	const parents = tokens.slice(1).map((sha) => sha.toLowerCase());
	const repoFingerprint = computeRepoFingerprint(repoRoot);

	if (options.base !== undefined && options.base.trim() !== "") {
		const baseRes = resolveFullSha(repoRoot, options.base.trim());
		if (!baseRes.ok) {
			return { kind: "error", code: "INVALID_BASE_REF", message: baseRes.message };
		}
		return {
			kind: "resolved",
			repoRoot,
			repoFingerprint,
			baseSha: baseRes.sha,
			headSha,
			parentStrategy: "explicit_base",
			parents,
		};
	}

	if (parents.length === 0) {
		return {
			kind: "error",
			code: "ROOT_COMMIT_WITHOUT_BASE",
			message: `Commit ${headSha} has no parent commit. Provide an explicit base strategy to compare.`,
		};
	}

	if (parents.length === 1) {
		if (options.parent !== undefined && options.parent !== 1) {
			return {
				kind: "error",
				code: "INVALID_PARENT_INDEX",
				message: `Commit ${headSha} has only 1 parent (${parents[0]}), cannot select parent ${options.parent}.`,
			};
		}
		return {
			kind: "resolved",
			repoRoot,
			repoFingerprint,
			baseSha: parents[0],
			headSha,
			parentStrategy: "single_parent",
			parents,
		};
	}

	// Merge commit: never silently pick parent 1.
	if (options.parent === undefined) {
		const parentSummary = parents.map((sha, index) => `parent ${index + 1}: ${sha}`).join(", ");
		return {
			kind: "merge_strategy_required",
			repoRoot,
			headSha,
			parents,
			message: `Commit ${headSha} is a merge commit with ${parents.length} parents (${parentSummary}). Specify an explicit base SHA or --parent <1..${parents.length}>.`,
		};
	}

	if (!Number.isInteger(options.parent) || options.parent < 1 || options.parent > parents.length) {
		return {
			kind: "error",
			code: "INVALID_PARENT_INDEX",
			message: `Parent index ${options.parent} is out of range 1..${parents.length} for merge commit ${headSha}.`,
		};
	}

	return {
		kind: "resolved",
		repoRoot,
		repoFingerprint,
		baseSha: parents[options.parent - 1],
		headSha,
		parentStrategy: `merge_parent_${options.parent}`,
		parents,
	};
}

export function assertPathWithinRepo(
	repoRoot: string,
	candidatePath: string,
): { ok: true; absolutePath: string; relativePosixPath: string } | { ok: false; message: string } {
	if (!candidatePath || candidatePath.includes("\0")) {
		return { ok: false, message: "Path must be a non-empty string without null bytes." };
	}
	const realRoot = realpathSync(repoRoot);
	const resolvedTarget = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(realRoot, candidatePath);

	const relInitial = relative(realRoot, resolvedTarget);
	if (relInitial.startsWith("..") || isAbsolute(relInitial)) {
		return { ok: false, message: `Path escapes repository root: ${candidatePath}` };
	}

	if (existsSync(resolvedTarget)) {
		const realTarget = realpathSync(resolvedTarget);
		const relReal = relative(realRoot, realTarget);
		if (relReal.startsWith("..") || isAbsolute(relReal)) {
			return { ok: false, message: `Symlink path escapes repository root: ${candidatePath}` };
		}
		return {
			ok: true,
			absolutePath: realTarget,
			relativePosixPath: relReal.replace(/\\/g, "/"),
		};
	}

	return {
		ok: true,
		absolutePath: resolvedTarget,
		relativePosixPath: relInitial.replace(/\\/g, "/"),
	};
}

export function listRangeCommits(repoRoot: string, baseSha: string, headSha: string): string[] {
	const res = runGit(repoRoot, ["rev-list", "--reverse", `${baseSha}..${headSha}`]);
	const commits = new Set<string>([baseSha, headSha]);
	if (res.ok && res.stdout) {
		for (const line of res.stdout.split(/\r?\n/)) {
			const sha = line.trim().toLowerCase();
			if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) {
				commits.add(sha);
			}
		}
	}
	return [...commits];
}

export function readGitBlobLines(
	repoRoot: string,
	commitSha: string,
	relativePosixPath: string,
	startLine: number,
	endLine: number,
): string | null {
	const res = runGit(repoRoot, ["show", `${commitSha}:${relativePosixPath}`]);
	if (!res.ok) return null;
	const lines = res.stdout.split(/\r?\n/);
	const from = Math.max(0, startLine - 1);
	const to = Math.min(lines.length, Math.max(startLine, endLine));
	return lines.slice(from, to).join("\n");
}

export function resolveSingleCommitSha(
	cwd: string,
	ref?: string,
): { ok: true; repoRoot: string; repoFingerprint: string; sha: string } | { ok: false; code: string; message: string } {
	const rootResult = resolveRepoRoot(cwd);
	if (!rootResult.ok) {
		return { ok: false, code: "NOT_A_GIT_REPO", message: rootResult.message };
	}
	const targetRef = ref?.trim() || "HEAD";
	const shaRes = resolveFullSha(rootResult.repoRoot, targetRef);
	if (!shaRes.ok) {
		return { ok: false, code: "INVALID_REF", message: shaRes.message };
	}
	return {
		ok: true,
		repoRoot: rootResult.repoRoot,
		repoFingerprint: computeRepoFingerprint(rootResult.repoRoot),
		sha: shaRes.sha,
	};
}

export function byteRangeToLineRange(
	repoRoot: string,
	commitSha: string,
	relativePosixPath: string,
	startByte: number,
	endByte: number,
): { startLine: number; endLine: number } | null {
	try {
		const buf = execFileSync("git", ["show", `${commitSha}:${relativePosixPath}`], {
			cwd: repoRoot,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (startByte < 0 || startByte > buf.length) return null;
		const clampedEnd = Math.min(buf.length, Math.max(startByte, endByte));
		let startLine = 1;
		for (let i = 0; i < startByte; i++) {
			if (buf[i] === 0x0a) startLine += 1;
		}
		let endLine = startLine;
		const lastIdx = clampedEnd > startByte ? clampedEnd - 1 : startByte;
		for (let i = startByte; i < lastIdx && i < buf.length; i++) {
			if (buf[i] === 0x0a) endLine += 1;
		}
		return { startLine, endLine };
	} catch {
		return null;
	}
}

export interface GitLineHistoryQueryResult {
	ok: true;
	mode: "line_range" | "file_follow";
	path: string;
	startLine: number;
	endLine: number;
	throughSha: string;
	truncated: boolean;
	commits: Array<{ commit_sha: string; author_date: string; subject: string }>;
	fallbackNote?: string;
}

function parseDelimitedGitLog(stdout: string): Array<{ commit_sha: string; author_date: string; subject: string }> {
	const commits: Array<{ commit_sha: string; author_date: string; subject: string }> = [];
	const records = stdout.split("\x1e");
	for (const rec of records) {
		const trimmed = rec.trim();
		if (!trimmed) continue;
		const [sha, date, ...subjectParts] = trimmed.split("\x1f");
		if (!sha || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha.trim().toLowerCase())) continue;
		commits.push({
			commit_sha: sha.trim().toLowerCase(),
			author_date: (date ?? "").trim() || "unknown",
			subject: subjectParts.join("\x1f").trim(),
		});
	}
	return commits;
}

export function queryGitLineHistory(
	repoRoot: string,
	options: {
		path: string;
		startLine: number;
		endLine: number;
		throughSha: string;
		maxCommits?: number;
	},
): GitLineHistoryQueryResult | { ok: false; code: string; message: string } {
	const pathCheck = assertPathWithinRepo(repoRoot, options.path);
	if (!pathCheck.ok) {
		return { ok: false, code: "PATH_OUT_OF_REPO", message: pathCheck.message };
	}
	if (!Number.isInteger(options.startLine) || options.startLine < 1) {
		return { ok: false, code: "INVALID_LINE_RANGE", message: `Invalid start_line: ${options.startLine}` };
	}
	if (!Number.isInteger(options.endLine) || options.endLine < options.startLine) {
		return {
			ok: false,
			code: "INVALID_LINE_RANGE",
			message: `Invalid end_line (${options.endLine}) for start_line (${options.startLine}).`,
		};
	}

	const maxCommits = Math.max(1, Math.min(100, options.maxCommits ?? 20));
	const relPath = pathCheck.relativePosixPath;
	const formatArg = "--format=%x1e%H%x1f%aI%x1f%s";

	// Primary path: git log -L <start>,<end>:<path> <throughSha> (strictly bounded at throughSha).
	const lineRes = runGit(repoRoot, [
		"log",
		"--no-patch",
		`-n`,
		String(maxCommits + 1),
		formatArg,
		`-L`,
		`${options.startLine},${options.endLine}:${relPath}`,
		options.throughSha,
	]);

	if (lineRes.ok) {
		const parsed = parseDelimitedGitLog(lineRes.stdout);
		const truncated = parsed.length > maxCommits;
		return {
			ok: true,
			mode: "line_range",
			path: relPath,
			startLine: options.startLine,
			endLine: options.endLine,
			throughSha: options.throughSha,
			truncated,
			commits: truncated ? parsed.slice(0, maxCommits) : parsed,
		};
	}

	// Secondary path: file-level --follow history through throughSha when -L cannot map the line range.
	const fileRes = runGit(repoRoot, [
		"log",
		"--follow",
		`-n`,
		String(maxCommits + 1),
		formatArg,
		options.throughSha,
		"--",
		relPath,
	]);
	if (fileRes.ok) {
		const parsed = parseDelimitedGitLog(fileRes.stdout);
		const truncated = parsed.length > maxCommits;
		return {
			ok: true,
			mode: "file_follow",
			path: relPath,
			startLine: options.startLine,
			endLine: options.endLine,
			throughSha: options.throughSha,
			truncated,
			commits: truncated ? parsed.slice(0, maxCommits) : parsed,
			fallbackNote: `git log -L failed (${lineRes.stderr || "line range unavailable"}); fell back to file-level --follow history.`,
		};
	}

	return {
		ok: false,
		code: "GIT_LOG_FAILED",
		message: `git log -L failed (${lineRes.stderr}) and file-level fallback failed (${fileRes.stderr}).`,
	};
}
