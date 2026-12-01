/**
 * manifest 淘汰集合读取测试（3.5 / D4）
 *
 * 覆盖：agingDeleted 过滤 / manuallyDeleted 过滤 / distilled 不纳入 /
 * manifest 缺失 fail-open / 坏 JSON fail-open / 字段类型不符 fail-open / sid 解析。
 *
 * 路径经 vi.mock 指向临时目录，不触碰真实 ~/.pi/agent（沙箱纪律）。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEvictedToolCallIds, resolveManifestSessionId } from "../manifest.js";

const pathRef = vi.hoisted(() => ({ current: "" }));

vi.mock("@pi-atelier/shared-utils/context-manifest", () => ({
	getContextManifestPath: vi.fn((sid: string) => join(pathRef.current, sid || "anon", "manifest.json")),
}));

function writeManifest(data: unknown): void {
	mkdirSync(pathRef.current, { recursive: true });
	writeFileSync(join(pathRef.current, "anon", "manifest.json"), JSON.stringify(data));
}

describe("loadEvictedToolCallIds", () => {
	beforeEach(() => {
		pathRef.current = mkdtempSync(join(tmpdir(), "sc-manifest-test-"));
		mkdirSync(join(pathRef.current, "anon"), { recursive: true });
	});

	afterEach(() => {
		rmSync(pathRef.current, { recursive: true, force: true });
	});

	it("agingDeleted 进入淘汰集合", () => {
		writeManifest({ distilled: [], manuallyDeleted: [], agingDeleted: ["tc-a1"], agingCounts: {} });
		const set = loadEvictedToolCallIds("");
		expect(set.has("tc-a1")).toBe(true);
	});

	it("manuallyDeleted 进入淘汰集合", () => {
		writeManifest({ distilled: [], manuallyDeleted: ["tc-m1"], agingDeleted: [], agingCounts: {} });
		const set = loadEvictedToolCallIds("");
		expect(set.has("tc-m1")).toBe(true);
	});

	it("两字段并集合并", () => {
		writeManifest({ distilled: [], manuallyDeleted: ["tc-m1"], agingDeleted: ["tc-a1"], agingCounts: {} });
		const set = loadEvictedToolCallIds("");
		expect(set.has("tc-m1")).toBe(true);
		expect(set.has("tc-a1")).toBe(true);
		expect(set.size).toBe(2);
	});

	it("distilled 不纳入过滤集合", () => {
		writeManifest({ distilled: ["tc-d1"], manuallyDeleted: [], agingDeleted: [], agingCounts: {} });
		const set = loadEvictedToolCallIds("");
		expect(set.has("tc-d1")).toBe(false);
		expect(set.size).toBe(0);
	});

	it("manifest 缺失时 fail-open（空集合）", () => {
		pathRef.current = join(tmpdir(), "sc-manifest-nonexistent");
		expect(loadEvictedToolCallIds("")).toEqual(new Set());
	});

	it("坏 JSON 时 fail-open（空集合）", () => {
		writeFileSync(join(pathRef.current, "anon", "manifest.json"), "not-json{{{");
		expect(loadEvictedToolCallIds("")).toEqual(new Set());
	});

	it("字段类型不符时 fail-open（空集合）", () => {
		writeManifest({ distilled: [], manuallyDeleted: "not-array", agingDeleted: [], agingCounts: {} });
		expect(loadEvictedToolCallIds("")).toEqual(new Set());
	});

	it("空 sid 走 anon 路径读取", () => {
		writeManifest({ distilled: [], manuallyDeleted: ["tc-x"], agingDeleted: [], agingCounts: {} });
		const set = loadEvictedToolCallIds("");
		expect(set.has("tc-x")).toBe(true);
	});
});

describe("resolveManifestSessionId", () => {
	const ENV_KEY = "PI_SESSION_ID";
	let savedEnv: string | undefined;

	beforeEach(() => {
		savedEnv = process.env[ENV_KEY];
		delete process.env[ENV_KEY];
	});

	afterEach(() => {
		if (savedEnv === undefined) delete process.env[ENV_KEY];
		else process.env[ENV_KEY] = savedEnv;
	});

	it("sessionManager.getSessionId() 优先", () => {
		const ctx = { sessionManager: { getSessionId: () => "sid-1" } };
		expect(resolveManifestSessionId(ctx)).toBe("sid-1");
	});

	it("getSessionId 抛异常时回落 PI_SESSION_ID", () => {
		process.env[ENV_KEY] = "sid-env";
		const ctx = {
			sessionManager: {
				getSessionId: () => {
					throw new Error("boom");
				},
			},
		};
		expect(resolveManifestSessionId(ctx)).toBe("sid-env");
	});

	it("getSessionId 返回空时回落 PI_SESSION_ID", () => {
		process.env[ENV_KEY] = "sid-env";
		const ctx = { sessionManager: { getSessionId: () => undefined } };
		expect(resolveManifestSessionId(ctx)).toBe("sid-env");
	});

	it("两步都不可用时返回空串", () => {
		expect(resolveManifestSessionId({})).toBe("");
		expect(resolveManifestSessionId(undefined)).toBe("");
	});
});
