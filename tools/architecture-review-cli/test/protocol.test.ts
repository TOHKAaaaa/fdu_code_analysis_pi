import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	computeFindingId,
	redactAndTruncateEvidence,
	validateConstraintsDocument,
	validateProtocolDocument,
} from "../protocol.ts";
import { parseRestrictedYaml } from "../yaml-subset.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(TEST_DIR, "../../../openspec/changes/pi-architecture-review/protocol/fixtures");

function readJsonFixture(name: string): unknown {
	return JSON.parse(readFileSync(resolve(FIXTURES_DIR, name), "utf8"));
}

test("valid protocol v1 JSON fixtures pass schema validation", () => {
	const validFixtures = [
		"preparation-ready.json",
		"readiness-not-ready.json",
		"review-completed.json",
		"review-partial.json",
		"review-empty.json",
	];
	for (const file of validFixtures) {
		const res = validateProtocolDocument(readJsonFixture(file));
		assert.equal(res.ok, true, `${file} should be valid: ${res.ok ? "" : JSON.stringify(res.errors)}`);
	}
});

test("invalid protocol v1 JSON fixtures are rejected", () => {
	for (const file of ["review-malformed.json", "review-unsupported-version.json"]) {
		const res = validateProtocolDocument(readJsonFixture(file));
		assert.equal(res.ok, false, `${file} must be rejected`);
	}
});

test("constraints YAML fixtures match expected schema acceptance/rejection", () => {
	const validYaml = parseRestrictedYaml(readFileSync(resolve(FIXTURES_DIR, "constraints-valid.yaml"), "utf8"));
	const validRes = validateConstraintsDocument(validYaml);
	assert.equal(validRes.ok, true, validRes.ok ? "" : JSON.stringify(validRes.errors));

	const invalidYaml = parseRestrictedYaml(readFileSync(resolve(FIXTURES_DIR, "constraints-invalid.yaml"), "utf8"));
	const invalidRes = validateConstraintsDocument(invalidYaml);
	assert.equal(invalidRes.ok, false, "constraints-invalid.yaml must be rejected");
});

test("computeFindingId produces stable F-<16 hex> IDs", () => {
	const a = computeFindingId({
		kind: "rule_violation",
		subject: "ui.View",
		target: "persistence.Dao",
		relationOrRuleId: "ARCH-001",
		sourceIdentity: "src/ui/View.java",
	});
	const b = computeFindingId({
		kind: "rule_violation",
		subject: "ui.View",
		target: "persistence.Dao",
		relationOrRuleId: "ARCH-001",
		sourceIdentity: "src/ui/View.java",
	});
	assert.match(a, /^F-[0-9a-f]{16}$/);
	assert.equal(a, b);
});

test("redactAndTruncateEvidence redacts secrets and truncates on line boundaries within 240 chars", () => {
	const input = [
		'const api_key = "super-secret-value-12345";',
		"const auth = 'Bearer abcdefghijklmnop123456';",
		"line3 ".repeat(30),
		"line4 ".repeat(30),
	].join("\n");
	const result = redactAndTruncateEvidence(input, 240);
	assert.equal(result.truncated, true);
	assert.equal(Array.from(result.text).length <= 240, true);
	assert.equal(result.text.includes("super-secret-value-12345"), false);
	assert.equal(result.text.includes("abcdefghijklmnop123456"), false);
	assert.ok(result.redactions.includes("credential_assignment"));
	assert.ok(result.redactions.includes("bearer_token"));
});
