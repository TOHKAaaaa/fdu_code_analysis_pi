import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	type FindingDetailResponse,
	type PreparationManifest,
	type ReviewEnvelope,
	sha256Digest,
} from "./protocol.ts";

export function resolveStoreDir(overrideDir?: string): string {
	const raw = overrideDir || process.env.PI_ARCH_REVIEW_STORE_DIR || join(homedir(), ".pi", "agent", "architecture-review-store");
	return resolve(raw);
}

function ensureDir(dirPath: string): void {
	mkdirSync(dirPath, { recursive: true });
}

function keyHash(payload: unknown): string {
	return sha256Digest(payload).replace(/^sha256:/, "").slice(0, 32);
}

export interface SnapshotCacheKey {
	repoFingerprint: string;
	commitSha: string;
	analyzerId: string;
	analyzerVersion: string;
	configDigest: string;
	inputDigest: string;
}

export interface ReviewCacheKey {
	baseSnapshotKey: string;
	headSnapshotKey: string;
	rulesetDigest: string;
	parentStrategy: string;
	propagationPolicy: string;
	budget: Record<string, unknown>;
}

export class LocalArchitectureStore {
	readonly rootDir: string;

	constructor(storeDir?: string) {
		this.rootDir = resolveStoreDir(storeDir);
		ensureDir(this.rootDir);
	}

	manifestKey(input: { repoFingerprint: string; baseSha: string; headSha: string; configDigest: string }): string {
		return keyHash(input);
	}

	saveManifest(manifest: PreparationManifest): string {
		const dir = join(this.rootDir, "manifests");
		ensureDir(dir);
		const key = this.manifestKey({
			repoFingerprint: manifest.repository.fingerprint,
			baseSha: manifest.range.base_sha,
			headSha: manifest.range.head_sha,
			configDigest: manifest.analysis.config_digest,
		});
		const filePath = join(dir, `${key}.json`);
		writeFileSync(filePath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		return key;
	}

	loadManifest(input: {
		repoFingerprint: string;
		baseSha: string;
		headSha: string;
		configDigest: string;
	}): PreparationManifest | null {
		const key = this.manifestKey(input);
		const filePath = join(this.rootDir, "manifests", `${key}.json`);
		if (!existsSync(filePath)) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as PreparationManifest;
	}

	snapshotKey(input: SnapshotCacheKey): string {
		return keyHash(input);
	}

	saveSnapshot<T>(key: SnapshotCacheKey, data: T): string {
		const dir = join(this.rootDir, "snapshots");
		ensureDir(dir);
		const id = this.snapshotKey(key);
		writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(data)}\n`, "utf8");
		return id;
	}

	loadSnapshot<T>(key: SnapshotCacheKey): T | null {
		const id = this.snapshotKey(key);
		const filePath = join(this.rootDir, "snapshots", `${id}.json`);
		if (!existsSync(filePath)) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	}

	reviewCacheKey(input: ReviewCacheKey): string {
		return keyHash(input);
	}

	saveReview(cacheKey: ReviewCacheKey, review: ReviewEnvelope, details: FindingDetailResponse[]): void {
		const reviewsDir = join(this.rootDir, "reviews");
		const cacheDir = join(this.rootDir, "review-cache");
		const detailsDir = join(this.rootDir, "details", review.review_id);
		ensureDir(reviewsDir);
		ensureDir(cacheDir);
		ensureDir(detailsDir);

		writeFileSync(join(reviewsDir, `${review.review_id}.json`), `${JSON.stringify(review, null, 2)}\n`, "utf8");
		writeFileSync(
			join(cacheDir, `${this.reviewCacheKey(cacheKey)}.json`),
			`${JSON.stringify({ review_id: review.review_id })}\n`,
			"utf8",
		);
		for (const detail of details) {
			writeFileSync(join(detailsDir, `${detail.finding.id}.json`), `${JSON.stringify(detail, null, 2)}\n`, "utf8");
		}
	}

	loadCachedReview(cacheKey: ReviewCacheKey): ReviewEnvelope | null {
		const pointerPath = join(this.rootDir, "review-cache", `${this.reviewCacheKey(cacheKey)}.json`);
		if (!existsSync(pointerPath)) return null;
		const pointer = JSON.parse(readFileSync(pointerPath, "utf8")) as { review_id: string };
		const reviewPath = join(this.rootDir, "reviews", `${pointer.review_id}.json`);
		if (!existsSync(reviewPath)) return null;
		return JSON.parse(readFileSync(reviewPath, "utf8")) as ReviewEnvelope;
	}

	loadFindingDetail(reviewId: string, findingId: string): FindingDetailResponse | null {
		if (!/^review-[0-9a-f]{16}$/.test(reviewId) && !/^[A-Za-z0-9_-]{3,64}$/.test(reviewId)) {
			return null;
		}
		if (!/^F-[0-9a-f]{16}$/.test(findingId)) {
			return null;
		}
		const detailPath = join(this.rootDir, "details", reviewId, `${findingId}.json`);
		if (!existsSync(detailPath)) return null;
		return JSON.parse(readFileSync(detailPath, "utf8")) as FindingDetailResponse;
	}

	deleteReview(reviewId: string): boolean {
		const reviewPath = join(this.rootDir, "reviews", `${reviewId}.json`);
		const detailsDir = join(this.rootDir, "details", reviewId);
		let deleted = false;
		if (existsSync(reviewPath)) {
			rmSync(reviewPath, { force: true });
			deleted = true;
		}
		if (existsSync(detailsDir)) {
			rmSync(detailsDir, { recursive: true, force: true });
			deleted = true;
		}
		return deleted;
	}
}
