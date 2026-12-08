import { existsSync, readFileSync } from "node:fs";
import { assertPathWithinRepo } from "./git.ts";
import { parseRestrictedYaml } from "./yaml-subset.ts";
import {
	type ConstraintRule,
	type ConstraintSelector,
	type ConstraintsDocument,
	type LanguageCode,
	type OsanaProfileId,
	type RelationName,
	type RuleException,
	sha256Digest,
	validateConstraintsDocument,
} from "./protocol.ts";

export const DEFAULT_RULES_PATH = "architecture/constraints.yaml";

export const DEPENDS_ON_EXPANSION: ReadonlySet<RelationName> = new Set<RelationName>([
	"CALL",
	"USE",
	"IMPLEMENTS",
	"IS_TYPE_OF",
	"EXTENDS",
	"ANNOTATED_BY",
	"SUPER",
	"HAS_PARAMS",
	"RETURNS",
]);

export type RulesLoadResult =
	| {
			kind: "loaded";
			rulesetId: string;
			rulesetDigest: string;
			relativePath: string;
			document: ConstraintsDocument;
	  }
	| {
			kind: "missing";
			relativePath: string;
			message: string;
	  }
	| {
			kind: "invalid";
			relativePath: string;
			message: string;
			errors: string[];
	  };

export function loadAndValidateRules(repoRoot: string, rulesPath: string = DEFAULT_RULES_PATH): RulesLoadResult {
	const pathCheck = assertPathWithinRepo(repoRoot, rulesPath);
	if (!pathCheck.ok) {
		return {
			kind: "invalid",
			relativePath: rulesPath,
			message: pathCheck.message,
			errors: [pathCheck.message],
		};
	}

	if (!existsSync(pathCheck.absolutePath)) {
		return {
			kind: "missing",
			relativePath: pathCheck.relativePosixPath,
			message: `Rules file not found: ${pathCheck.relativePosixPath}`,
		};
	}

	const rawText = readFileSync(pathCheck.absolutePath, "utf8");
	let parsed: unknown;
	try {
		parsed = parseRestrictedYaml(rawText);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			kind: "invalid",
			relativePath: pathCheck.relativePosixPath,
			message: `Failed to parse YAML rules file: ${message}`,
			errors: [message],
		};
	}

	const validation = validateConstraintsDocument(parsed);
	if (!validation.ok) {
		const errors = validation.errors.map((err) => `${err.path || "/"}: ${err.message}`);
		return {
			kind: "invalid",
			relativePath: pathCheck.relativePosixPath,
			message: `Constraints file failed schema validation (${errors.length} error(s)).`,
			errors,
		};
	}

	const seenIds = new Set<string>();
	const duplicateIds: string[] = [];
	for (const rule of validation.value.rules) {
		if (seenIds.has(rule.id)) {
			duplicateIds.push(rule.id);
		}
		seenIds.add(rule.id);
	}
	if (duplicateIds.length > 0) {
		return {
			kind: "invalid",
			relativePath: pathCheck.relativePosixPath,
			message: `Duplicate rule IDs found: ${duplicateIds.join(", ")}`,
			errors: duplicateIds.map((id) => `Duplicate rule id: ${id}`),
		};
	}

	return {
		kind: "loaded",
		rulesetId: pathCheck.relativePosixPath,
		rulesetDigest: sha256Digest(validation.value),
		relativePath: pathCheck.relativePosixPath,
		document: validation.value,
	};
}

export function normalizeLanguageCode(language: string | undefined): LanguageCode | undefined {
	if (!language) return undefined;
	const upper = language.trim().toUpperCase();
	switch (upper) {
		case "C":
		case "CPP":
		case "JAVA":
		case "TYPESCRIPT":
		case "PYTHON":
			return upper;
		default:
			return undefined;
	}
}

export function globMatches(pattern: string, targetPath: string): boolean {
	const normalizedPath = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
	const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\/+/, "");
	let regexStr = "^";
	for (let i = 0; i < normalizedPattern.length; i++) {
		const ch = normalizedPattern[i];
		if (ch === "*") {
			if (normalizedPattern[i + 1] === "*") {
				if (normalizedPattern[i + 2] === "/") {
					regexStr += "(?:.*/)?";
					i += 2;
				} else {
					regexStr += ".*";
					i += 1;
				}
			} else {
				regexStr += "[^/]*";
			}
		} else if (ch === "?") {
			regexStr += "[^/]";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regexStr += `\\${ch}`;
		} else {
			regexStr += ch;
		}
	}
	regexStr += "$";
	return new RegExp(regexStr).test(normalizedPath);
}

export interface EndpointContext {
	symbol: string;
	path?: string;
	language?: LanguageCode;
	module?: string;
	entityType?: string;
}

export interface RuleEvaluationContext {
	language?: LanguageCode;
	profile?: OsanaProfileId;
	buildConfig?: string;
	relation: RelationName;
	relationSubtype?: string;
	subject: EndpointContext;
	object: EndpointContext;
	reviewDateIso: string;
}

export type RuleEvaluationResult =
	| { kind: "not_applicable" }
	| { kind: "no_match" }
	| { kind: "waived"; rule: ConstraintRule; waiver: RuleException }
	| { kind: "violated"; rule: ConstraintRule };

function matchesSelector(selector: ConstraintSelector, endpoint: EndpointContext): boolean {
	if (selector.language && endpoint.language !== selector.language) {
		return false;
	}
	if (selector.entity_type && endpoint.entityType?.toLowerCase() !== selector.entity_type.toLowerCase()) {
		return false;
	}
	if (selector.module) {
		const normalizedMod = selector.module.toLowerCase();
		const actualMod = endpoint.module?.toLowerCase() ?? "";
		const actualPath = endpoint.path?.toLowerCase() ?? "";
		const actualSymbol = endpoint.symbol.toLowerCase();
		const modMatch =
			actualMod === normalizedMod ||
			actualMod.startsWith(`${normalizedMod}.`) ||
			actualMod.startsWith(`${normalizedMod}/`) ||
			actualPath.includes(`/${normalizedMod}/`) ||
			actualPath.startsWith(`${normalizedMod}/`) ||
			actualSymbol.startsWith(`${normalizedMod}.`);
		if (!modMatch) return false;
	}
	if (selector.path) {
		if (!endpoint.path || !globMatches(selector.path, endpoint.path)) return false;
	}
	if (selector.paths && selector.paths.length > 0) {
		if (!endpoint.path || !selector.paths.some((pattern) => globMatches(pattern, endpoint.path!))) {
			return false;
		}
	}
	return true;
}

function relationMatchesRule(rule: ConstraintRule, relation: RelationName, subtype?: string): boolean {
	const baseMatch =
		rule.relation === "DEPENDS_ON" ? DEPENDS_ON_EXPANSION.has(relation) : rule.relation === relation;
	if (!baseMatch) return false;
	if (rule.relation_subtype && rule.relation_subtype !== subtype) {
		return false;
	}
	return true;
}

export function evaluateRule(rule: ConstraintRule, ctx: RuleEvaluationContext): RuleEvaluationResult {
	const { applies_to: scope } = rule;
	if (scope.languages && scope.languages.length > 0) {
		if (!ctx.language || !scope.languages.includes(ctx.language)) {
			return { kind: "not_applicable" };
		}
	}
	if (scope.profiles && scope.profiles.length > 0) {
		if (!ctx.profile || !scope.profiles.includes(ctx.profile)) {
			return { kind: "not_applicable" };
		}
	}
	if (scope.build_configs && scope.build_configs.length > 0) {
		if (!ctx.buildConfig || !scope.build_configs.includes(ctx.buildConfig)) {
			return { kind: "not_applicable" };
		}
	}
	if (scope.paths && scope.paths.length > 0) {
		const subjectPath = ctx.subject.path;
		if (!subjectPath || !scope.paths.some((pattern) => globMatches(pattern, subjectPath))) {
			return { kind: "not_applicable" };
		}
	}

	if (!relationMatchesRule(rule, ctx.relation, ctx.relationSubtype)) {
		return { kind: "no_match" };
	}
	if (!matchesSelector(rule.subject, ctx.subject) || !matchesSelector(rule.object, ctx.object)) {
		return { kind: "no_match" };
	}

	const reviewDateOnly = ctx.reviewDateIso.slice(0, 10);
	for (const waiver of rule.exceptions) {
		if (waiver.expires_on >= reviewDateOnly) {
			return { kind: "waived", rule, waiver };
		}
	}

	if (rule.effect === "forbid") {
		return { kind: "violated", rule };
	}
	return { kind: "no_match" };
}
