import { readFileSync } from "node:fs";
import {
	type FindingDetailRequest,
	type GitLineHistoryRequest,
	type PrepareRequest,
	type ReadinessRequest,
	type ReviewRequest,
	runFindingDetail,
	runGitLineHistory,
	runPrepare,
	runReadiness,
	runReview,
} from "./engine.ts";
import {
	EXIT_BACKEND_FAILURE,
	EXIT_CANCELLED,
	EXIT_INVALID_INPUT,
	EXIT_OK,
	type ReviewEnvelope,
	validateProtocolDocument,
} from "./protocol.ts";
import { lintArchitectureReport } from "./report-lint.ts";

function writeStderr(message: string): void {
	process.stderr.write(`${message}\n`);
}

function writeJsonStdout(payload: unknown): void {
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function readStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
	const subcommand = process.argv[2];
	if (!subcommand || !["prepare", "readiness", "review", "finding", "git-history", "lint-report"].includes(subcommand)) {
		writeJsonStdout({
			kind: "error",
			protocol_version: 1,
			code: "INVALID_SUBCOMMAND",
			message: "Usage: cli.ts <prepare|readiness|review|finding|git-history|lint-report>",
		});
		process.exit(EXIT_INVALID_INPUT);
	}

	const controller = new AbortController();
	const onSignal = (sig: NodeJS.Signals) => {
		controller.abort();
		writeStderr(`[signal] received ${sig}, cancelling`);
		writeJsonStdout({
			kind: "error",
			protocol_version: 1,
			code: "CANCELLED",
			message: `Interrupted by ${sig}`,
		});
		process.exit(EXIT_CANCELLED);
	};
	process.on("SIGINT", () => onSignal("SIGINT"));
	process.on("SIGTERM", () => onSignal("SIGTERM"));

	if (subcommand === "lint-report") {
		const reportPath = process.argv[3];
		const reviewPath = process.argv[4];
		if (!reportPath || !reviewPath) {
			writeJsonStdout({
				kind: "error",
				protocol_version: 1,
				code: "INVALID_ARGS",
				message: "Usage: cli.ts lint-report <report.md> <review.json>",
			});
			process.exit(EXIT_INVALID_INPUT);
		}
		const reportText = readFileSync(reportPath, "utf8");
		const reviewJson = JSON.parse(readFileSync(reviewPath, "utf8")) as ReviewEnvelope;
		const validation = validateProtocolDocument(reviewJson);
		if (!validation.ok || validation.value.kind !== "review") {
			writeJsonStdout({
				kind: "error",
				protocol_version: 1,
				code: "INVALID_REVIEW_ENVELOPE",
				message: "Provided review JSON is not a valid v1 review envelope.",
			});
			process.exit(EXIT_INVALID_INPUT);
		}
		const result = lintArchitectureReport(reportText, validation.value);
		writeJsonStdout(result);
		process.exit(result.passed ? EXIT_OK : EXIT_INVALID_INPUT);
	}

	const rawInput = await readStdinText();
	let parsedInput: unknown;
	try {
		parsedInput = rawInput.trim() ? JSON.parse(rawInput) : {};
	} catch (error) {
		writeJsonStdout({
			kind: "error",
			protocol_version: 1,
			code: "MALFORMED_INPUT_JSON",
			message: error instanceof Error ? error.message : String(error),
		});
		process.exit(EXIT_INVALID_INPUT);
	}

	if (!parsedInput || typeof parsedInput !== "object" || Array.isArray(parsedInput)) {
		writeJsonStdout({
			kind: "error",
			protocol_version: 1,
			code: "INVALID_INPUT_TYPE",
			message: "Stdin payload must be a JSON object.",
		});
		process.exit(EXIT_INVALID_INPUT);
	}

	let actionResult: { exitCode: number; payload: unknown };
	try {
		switch (subcommand) {
			case "prepare":
				actionResult = await runPrepare(parsedInput as PrepareRequest, {
					signal: controller.signal,
					onProgress: writeStderr,
				});
				break;
			case "readiness":
				actionResult = await runReadiness(parsedInput as ReadinessRequest);
				break;
			case "review":
				actionResult = await runReview(parsedInput as ReviewRequest, {
					signal: controller.signal,
					onProgress: writeStderr,
				});
				break;
			case "finding":
				actionResult = runFindingDetail(parsedInput as FindingDetailRequest);
				break;
			case "git-history":
				actionResult = runGitLineHistory(parsedInput as GitLineHistoryRequest);
				break;
			default:
				actionResult = {
					exitCode: EXIT_INVALID_INPUT,
					payload: { kind: "error", protocol_version: 1, code: "INVALID_SUBCOMMAND", message: subcommand },
				};
		}
	} catch (error) {
		writeStderr(`[error] ${error instanceof Error ? error.stack || error.message : String(error)}`);
		writeJsonStdout({
			kind: "error",
			protocol_version: 1,
			code: "UNHANDLED_EXCEPTION",
			message: error instanceof Error ? error.message : String(error),
		});
		process.exit(EXIT_BACKEND_FAILURE);
	}

	// Self-validate protocol documents before emitting to stdout.
	const payload = actionResult.payload;
	if (payload && typeof payload === "object" && "kind" in payload && payload.kind !== "error") {
		const check = validateProtocolDocument(payload);
		if (!check.ok) {
			writeStderr(`[protocol] self-validation failed: ${JSON.stringify(check.errors)}`);
			writeJsonStdout({
				kind: "error",
				protocol_version: 1,
				code: "PROTOCOL_SELF_VALIDATION_FAILED",
				message: "Adapter produced an invalid protocol document.",
				errors: check.errors,
			});
			process.exit(EXIT_BACKEND_FAILURE);
		}
	}

	writeJsonStdout(payload);
	process.exit(actionResult.exitCode);
}

main();
