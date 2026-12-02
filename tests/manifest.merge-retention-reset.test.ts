/**
 * 1.7 单元测试：mergeRetentionReset 读改写通道（D4/D7）
 *
 * 路径工厂 vi.hoisted 指向临时目录——绝不读/写真实 ~/.pi/agent（memory 判例）。
 * 口径：retentionReset ∪= 传参（去重）；既有四字段（manuallyDeleted/agingDeleted/
 * agingCounts/distilled）原样保留（agingCounts 内部形态不假设）；缺文件 / 坏 JSON /
 * 顶层非对象 / 写失败 → console.warn 跳过不 throw；空传参早退零副作用。
 */
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ dir: "" }));

vi.mock("@pi-atelier/shared-utils/context-manifest", () => ({
	getContextManifestPath: (sid: string) => join(mocks.dir, sid, "manifest.json"),
}));

import { mergeRetentionReset } from "../manifest.js";

/** 五字段基座 fixture（agingCounts 用嵌套对象验证内部形态不被假设） */
function baseFixture() {
	return {
		manuallyDeleted: ["m1"],
		agingDeleted: ["a1", "a2"],
		agingCounts: { a1: { count: 2, lastRound: 3 }, a2: 1 },
		distilled: ["d1"],
	};
}

function manifestPath(sid: string): string {
	return join(mocks.dir, sid, "manifest.json");
}

/** 写 fixture 前先建 sid 子目录（manifest.json 位于 <dir>/<sid>/ 下） */
function writeFixture(sid: string, content: string): void {
	mkdirSync(join(mocks.dir, sid), { recursive: true });
	writeFileSync(manifestPath(sid), content);
}

describe("mergeRetentionReset — 读改写通道", () => {
	let warnSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		mocks.dir = mkdtempSync(join(tmpdir(), "smc-manifest-"));
		warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		rmSync(mocks.dir, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	it("∪= 合并去重；既有四字段（含 agingCounts 嵌套形态）原样保留", () => {
		const fixture = baseFixture();
		writeFixture("s1", JSON.stringify({ ...fixture, retentionReset: ["r1"] }));
		mergeRetentionReset("s1", ["r1", "r2", "r3"]);
		const written = JSON.parse(readFileSync(manifestPath("s1"), "utf-8"));
		expect(written.retentionReset).toEqual(["r1", "r2", "r3"]);
		expect(written.manuallyDeleted).toEqual(fixture.manuallyDeleted);
		expect(written.agingDeleted).toEqual(fixture.agingDeleted);
		expect(written.agingCounts).toEqual(fixture.agingCounts);
		expect(written.distilled).toEqual(fixture.distilled);
		expect(warnSpy).not.toHaveBeenCalled();
	});

	it("retentionReset 字段缺失时从空合并", () => {
		writeFixture("s2", JSON.stringify(baseFixture()));
		mergeRetentionReset("s2", ["r9"]);
		const written = JSON.parse(readFileSync(manifestPath("s2"), "utf-8"));
		expect(written.retentionReset).toEqual(["r9"]);
	});

	it("retentionReset 非数组时从空合并，其余字段保留", () => {
		const fixture = baseFixture();
		writeFixture("s3", JSON.stringify({ ...fixture, retentionReset: "junk" }));
		mergeRetentionReset("s3", ["rx"]);
		const written = JSON.parse(readFileSync(manifestPath("s3"), "utf-8"));
		expect(written.retentionReset).toEqual(["rx"]);
		expect(written.manuallyDeleted).toEqual(fixture.manuallyDeleted);
	});

	it("重复 id 去重", () => {
		writeFixture("s4", JSON.stringify({ retentionReset: ["dup"] }));
		mergeRetentionReset("s4", ["dup", "dup", "new"]);
		const written = JSON.parse(readFileSync(manifestPath("s4"), "utf-8"));
		expect(written.retentionReset).toEqual(["dup", "new"]);
	});

	it("缺文件：不 throw、不创建文件、warn 一次", () => {
		expect(() => mergeRetentionReset("s5", ["r1"])).not.toThrow();
		expect(existsSync(manifestPath("s5"))).toBe(false);
		expect(warnSpy).toHaveBeenCalledTimes(1);
	});

	it("坏 JSON：warn 后跳过，文件内容不被改写", () => {
		const bad = '{"oops": ';
		writeFixture("s6", bad);
		expect(() => mergeRetentionReset("s6", ["r1"])).not.toThrow();
		expect(readFileSync(manifestPath("s6"), "utf-8")).toBe(bad);
		expect(warnSpy).toHaveBeenCalledTimes(1);
	});

	it("顶层非对象（如数组）：warn 后跳过", () => {
		writeFixture("s7", JSON.stringify(["not", "an", "object"]));
		expect(() => mergeRetentionReset("s7", ["r1"])).not.toThrow();
		expect(readFileSync(manifestPath("s7"), "utf-8")).toBe(JSON.stringify(["not", "an", "object"]));
		expect(warnSpy).toHaveBeenCalledTimes(1);
	});

	it("空传参早退：零副作用（不读不写不 warn）", () => {
		expect(() => mergeRetentionReset("s8", [])).not.toThrow();
		expect(existsSync(manifestPath("s8"))).toBe(false);
		expect(warnSpy).not.toHaveBeenCalled();
	});
});
