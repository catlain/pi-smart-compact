/**
 * readFiles / modifiedFiles 双字段继承接管单测（design D5 / spec R5）。
 */
import { describe, expect, it } from "vitest";
import {
	computeInheritedFileLists,
	readInheritedFileLists,
} from "../file-inheritance.js";
import { mkCompaction } from "./test-utils.js";

describe("readInheritedFileLists", () => {
	it("fromHook=true 的 entry 照常继承（不看 fromHook——smart-compact 自己写的也要认）", () => {
		const entry = {
			...mkCompaction("c1", "prev summary"),
			fromHook: true,
			details: { readFiles: ["a.ts", "b.ts"], modifiedFiles: ["c.ts"] },
		};
		expect(readInheritedFileLists(entry)).toEqual({
			readFiles: ["a.ts", "b.ts"],
			modifiedFiles: ["c.ts"],
		});
	});

	it("pi 内置 entry（无 fromHook 标记/内置形态 details）照常继承", () => {
		// pi 内置写入形态（compaction.js:723 details: { readFiles, modifiedFiles }）
		const entry = {
			...mkCompaction("c2", "builtin summary"),
			details: { readFiles: ["x.ts"], modifiedFiles: ["y.ts"] },
		};
		expect(readInheritedFileLists(entry)).toEqual({
			readFiles: ["x.ts"],
			modifiedFiles: ["y.ts"],
		});
	});

	it("无 details / 缺字段 / 字段非数组 / 脏元素 → 视为空数组", () => {
		expect(readInheritedFileLists(mkCompaction("c3", "s"))).toEqual({
			readFiles: [],
			modifiedFiles: [],
		});
		expect(readInheritedFileLists(undefined)).toEqual({
			readFiles: [],
			modifiedFiles: [],
		});
		const halfEntry = {
			...mkCompaction("c4", "s"),
			details: { readFiles: ["a.ts"] },
		};
		expect(readInheritedFileLists(halfEntry).modifiedFiles).toEqual([]);
		const dirtyEntry = {
			...mkCompaction("c5", "s"),
			details: { readFiles: ["a.ts", 42, null], modifiedFiles: "not-array" },
		};
		expect(readInheritedFileLists(dirtyEntry)).toEqual({
			readFiles: ["a.ts"],
			modifiedFiles: [],
		});
	});
});

describe("computeInheritedFileLists", () => {
	it("无继承段时仅含本次 fileOps（首次压缩）", () => {
		const merged = computeInheritedFileLists(
			{ readFiles: [], modifiedFiles: [] },
			{ read: new Set(["r1.ts"]), edited: new Set(["e1.ts"]) },
		);
		expect(merged).toEqual({
			readFiles: ["r1.ts"],
			modifiedFiles: ["e1.ts"],
		});
	});

	it("合并去重与序语义：继承段在前、本次段在后、不排序", () => {
		const merged = computeInheritedFileLists(
			{ readFiles: ["old1.ts", "old2.ts"], modifiedFiles: ["old3.ts"] },
			{ read: new Set(["old1.ts", "new1.ts", "new2.ts"]), edited: new Set(["old3.ts"]) },
		);
		expect(merged.readFiles).toEqual(["old1.ts", "old2.ts", "new1.ts", "new2.ts"]);
		expect(merged.modifiedFiles).toEqual(["old3.ts"]);
	});

	it("被编辑的文件不进 readFiles（分区对齐 computeFileLists）", () => {
		const merged = computeInheritedFileLists(
			{ readFiles: [], modifiedFiles: [] },
			{ read: new Set(["dup.ts", "pure-read.ts"]), edited: new Set(["dup.ts"]) },
		);
		expect(merged.readFiles).toEqual(["pure-read.ts"]);
		expect(merged.modifiedFiles).toEqual(["dup.ts"]);
	});

	it("written 进 modifiedFiles", () => {
		const merged = computeInheritedFileLists(
			{ readFiles: [], modifiedFiles: [] },
			{ written: new Set(["w1.ts", "w2.ts"]) },
		);
		expect(merged.modifiedFiles).toEqual(["w1.ts", "w2.ts"]);
	});

	it("继承段 modifiedFiles 与本次 written 重复时去重、继承序在前", () => {
		const merged = computeInheritedFileLists(
			{ readFiles: [], modifiedFiles: ["carry.ts"] },
			{ written: new Set(["carry.ts", "fresh.ts"]) },
		);
		expect(merged.modifiedFiles).toEqual(["carry.ts", "fresh.ts"]);
	});

	it("继承段的 readFiles 若在本次被编辑，剔除出 readFiles 并入 modifiedFiles", () => {
		const merged = computeInheritedFileLists(
			{ readFiles: ["carry-read.ts"], modifiedFiles: [] },
			{ read: new Set(["carry-read.ts"]), edited: new Set(["carry-read.ts"]) },
		);
		expect(merged.readFiles).toEqual([]);
		expect(merged.modifiedFiles).toEqual(["carry-read.ts"]);
	});

	it("fileOps 缺省时仅继承段", () => {
		const merged = computeInheritedFileLists({
			readFiles: ["r.ts"],
			modifiedFiles: ["m.ts"],
		});
		expect(merged).toEqual({ readFiles: ["r.ts"], modifiedFiles: ["m.ts"] });
	});
});
