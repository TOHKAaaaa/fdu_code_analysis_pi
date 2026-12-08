import { type ChildProcess, spawn } from "node:child_process";
import {
	EXIT_CANCELLED,
	type ProtocolDocument,
	PROTOCOL_MAJOR_VERSION,
	validateProtocolDocument,
} from "../../../tools/architecture-review-cli/protocol.ts";
import type { TrustedCliConfig } from "./config.ts";

export type AdapterSubcommand = "readiness" | "review" | "finding" | "git-history";

export type AdapterRunResult =
	| {
			kind: "protocol_ok";
			exitCode: number;
			document: ProtocolDocument;
			stderrLines: string[];
	  }
	| {
			kind: "structured_error";
			exitCode: number;
			code: string;
			message: string;
			details?: unknown;
			stderrLines: string[];
	  }
	| {
			kind: "protocol_error";
			exitCode: number;
			message: string;
			stderrLines: string[];
	  }
	| {
			kind: "cancelled";
			exitCode: number;
			message: string;
			stderrLines: string[];
	  };

export class AdapterProcessTracker {
	private readonly active = new Set<ChildProcess>();

	register(child: ChildProcess): void {
		this.active.add(child);
		child.once("exit", () => this.active.delete(child));
		child.once("error", () => this.active.delete(child));
	}

	killAll(): void {
		for (const child of this.active) {
			try {
				child.kill("SIGTERM");
			} catch {
				// Ignore already-exited processes.
			}
		}
		this.active.clear();
	}

	get activeCount(): number {
		return this.active.size;
	}
}

export async function runTrustedAdapter(
	config: TrustedCliConfig,
	subcommand: AdapterSubcommand,
	stdinPayload: Record<string, unknown>,
	options?: {
		signal?: AbortSignal;
		onProgress?: (line: string) => void;
		tracker?: AdapterProcessTracker;
	},
): Promise<AdapterRunResult> {
	if (options?.signal?.aborted) {
		return {
			kind: "cancelled",
			exitCode: EXIT_CANCELLED,
			message: "Architecture review request was cancelled before launch.",
			stderrLines: [],
		};
	}

	const argv = [...config.args, subcommand];

	return new Promise<AdapterRunResult>((resolvePromise) => {
		const child = spawn(config.executable, argv, {
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		options?.tracker?.register(child);

		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let outputExceeded = false;
		let timedOut = false;
		let aborted = false;
		let stderrBuffer = "";
		const stderrLines: string[] = [];

		const terminateChild = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// Ignore already-exited processes.
			}
		};

		const timer = setTimeout(() => {
			timedOut = true;
			terminateChild();
		}, config.timeout_ms);

		const onAbort = () => {
			aborted = true;
			terminateChild();
		};
		options?.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.length;
			if (stdoutBytes > config.max_output_bytes) {
				outputExceeded = true;
				terminateChild();
				return;
			}
			stdoutChunks.push(chunk);
		});

		child.stderr.on("data", (chunk: Buffer) => {
			stderrBuffer += chunk.toString("utf8");
			const parts = stderrBuffer.split(/\r?\n/);
			stderrBuffer = parts.pop() ?? "";
			for (const line of parts) {
				const trimmed = line.trim();
				if (trimmed) {
					stderrLines.push(trimmed);
					options?.onProgress?.(trimmed);
				}
			}
		});

		child.once("error", (error) => {
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
			resolvePromise({
				kind: "protocol_error",
				exitCode: 5,
				message: `Failed to spawn configured adapter executable: ${error.message}`,
				stderrLines,
			});
		});

		child.once("close", (code) => {
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
			if (stderrBuffer.trim()) {
				stderrLines.push(stderrBuffer.trim());
			}
			const exitCode = code ?? 5;

			if (aborted || exitCode === EXIT_CANCELLED) {
				resolvePromise({
					kind: "cancelled",
					exitCode: EXIT_CANCELLED,
					message: "Architecture review cancelled by user.",
					stderrLines,
				});
				return;
			}

			if (timedOut) {
				resolvePromise({
					kind: "cancelled",
					exitCode: EXIT_CANCELLED,
					message: `Architecture review adapter timed out after ${config.timeout_ms}ms.`,
					stderrLines,
				});
				return;
			}

			if (outputExceeded) {
				resolvePromise({
					kind: "protocol_error",
					exitCode: 5,
					message: `Adapter stdout exceeded configured limit (${config.max_output_bytes} bytes).`,
					stderrLines,
				});
				return;
			}

			const rawStdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
			if (!rawStdout) {
				resolvePromise({
					kind: "protocol_error",
					exitCode,
					message: `Adapter exited with code ${exitCode} and emitted empty stdout.`,
					stderrLines,
				});
				return;
			}

			let parsed: unknown;
			try {
				parsed = JSON.parse(rawStdout);
			} catch (error) {
				resolvePromise({
					kind: "protocol_error",
					exitCode,
					message: `Adapter emitted malformed JSON on stdout: ${error instanceof Error ? error.message : String(error)}`,
					stderrLines,
				});
				return;
			}

			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				resolvePromise({
					kind: "protocol_error",
					exitCode,
					message: "Adapter stdout JSON must be an object.",
					stderrLines,
				});
				return;
			}

			const record = parsed as Record<string, unknown>;
			if ("protocol_version" in record && record.protocol_version !== PROTOCOL_MAJOR_VERSION) {
				resolvePromise({
					kind: "protocol_error",
					exitCode,
					message: `Unsupported protocol_version=${String(record.protocol_version)} from adapter; expected ${PROTOCOL_MAJOR_VERSION}.`,
					stderrLines,
				});
				return;
			}

			if (record.kind === "error") {
				resolvePromise({
					kind: "structured_error",
					exitCode,
					code: typeof record.code === "string" ? record.code : "ADAPTER_ERROR",
					message: typeof record.message === "string" ? record.message : "Adapter returned an error.",
					details: record.details,
					stderrLines,
				});
				return;
			}

			const validation = validateProtocolDocument(parsed);
			if (!validation.ok) {
				const summary = validation.errors
					.slice(0, 5)
					.map((err) => `${err.path || "/"}: ${err.message}`)
					.join("; ");
				resolvePromise({
					kind: "protocol_error",
					exitCode,
					message: `Adapter response failed protocol schema v1 validation: ${summary}`,
					stderrLines,
				});
				return;
			}

			resolvePromise({
				kind: "protocol_ok",
				exitCode,
				document: validation.value,
				stderrLines,
			});
		});

		child.stdin.write(`${JSON.stringify(stdinPayload)}\n`, "utf8");
		child.stdin.end();
	});
}
