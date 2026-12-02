/**
 * 1.7 单元测试：deriveCutPoint 三分支 + extractFileOps（D1/D2/D5，纯函数无模块 mock）
 *
 * 分支口径（file-ops.ts 真实实现）：
 * ① 保留集非空 → cutIndex = min(keptPairs.messageIndex)，source = "retention"
 * ② 保留集为空   → 切片最后一条 user 消息，source = "last-user"
 * ③ 无 user 消息 → 切片首条 entry 兜底 + console.warn，source = "slice-head"
 *
 * extractFileOps 口径：全切片遍历（不依赖位置，切点之后的 edit 仍被提取）；
 * isError 工具结果按 toolCallId 关联排除；arguments 兼容对象与 JSON 字符串。
 */
import { describe, expect, it, vi } from "vitest";
import { deriveCutPoint, extractFileOps } from "../file-ops.js";
import type { SessionEntry, ToolPair } from "../types.js";

/** fileOps 两层可选（PreparationData.fileOps? 内属性亦可选）——测试统一收窄为必选形态 */
type FileOps = { read: Set<string>; edited: Set<string>; written: Set<string> };
function extract(entries: unknown[]): FileOps {
	return extractFileOps(entries as SessionEntry[]) as FileOps;
}

/** 构造最小 message entry fixture（SDK SessionEntry 宽松形态） */
function mkEntry(id: string, message: Record<string, unknown>): any {
	return { type: "message", id, parentId: null, timestamp: "t", message };
}

function userEntry(id: string): any {
	return mkEntry(id, { role: "user", content: `hello from ${id}` });
}

function assistantToolCallEntry(id: string, tcId: string, name: string, args: unknown): any {
	return mkEntry(id, {
		role: "assistant",
		content: [{ type: "toolCall", id: tcId, name, arguments: args }],
	});
}

function toolResultEntry(id: string, tcId: string, isError = false): any {
	return mkEntry(id, { role: "toolResult", toolCallId: tcId, isError, content: "ok" });
}

function pair(tcId: string, messageIndex: number): ToolPair {
	return { toolCallId: tcId, toolName: "read", argsSummary: "", resultText: "", messageIndex };
}

describe("deriveCutPoint — 三分支（D1，不读 prep.firstKeptEntryId）", () => {
	it("① 保留集非空：切点 = 最早保留 messageIndex 所在 entry", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tc1", "read", { path: "a.ts" }),
			toolResultEntry("e2", "tc1"),
		];
		const cp = deriveCutPoint(entries as SessionEntry[], [pair("tc1", 1)]);
		expect(cp.cutIndex).toBe(1);
		expect(cp.firstKeptEntryId).toBe("e1");
		expect(cp.cutPointSource).toBe("retention");
	});

	it("① 多个保留 pair 乱序：取 min(messageIndex)", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tc1", "read", { path: "a.ts" }),
			toolResultEntry("e2", "tc1"),
			assistantToolCallEntry("e3", "tc2", "bash", { command: "ls" }),
			toolResultEntry("e4", "tc2"),
		];
		const cp = deriveCutPoint(entries as SessionEntry[], [pair("tc2", 3), pair("tc1", 1)]);
		expect(cp.cutIndex).toBe(1);
		expect(cp.firstKeptEntryId).toBe("e1");
		expect(cp.cutPointSource).toBe("retention");
	});

	it("② 保留集为空：切点 = 切片最后一条 user 消息", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tc1", "read", { path: "a.ts" }),
			userEntry("e2"),
			assistantToolCallEntry("e3", "tc2", "bash", { command: "ls" }),
		];
		const cp = deriveCutPoint(entries as SessionEntry[], []);
		expect(cp.cutIndex).toBe(2);
		expect(cp.firstKeptEntryId).toBe("e2");
		expect(cp.cutPointSource).toBe("last-user");
	});

	it("③ 无 user 消息：兜底切片首条 entry + console.warn", () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const entries = [
			assistantToolCallEntry("e1", "tc1", "read", { path: "a.ts" }),
			toolResultEntry("e2", "tc1"),
		];
		const cp = deriveCutPoint(entries as SessionEntry[], []);
		expect(cp.cutIndex).toBe(0);
		expect(cp.firstKeptEntryId).toBe("e1");
		expect(cp.cutPointSource).toBe("slice-head");
		expect(warnSpy).toHaveBeenCalledTimes(1);
		vi.restoreAllMocks();
	});
});

describe("extractFileOps — D2/D5 文件追踪", () => {
	it("read/edit/write 各入对应集合；非目标工具不收集", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tc1", "read", { path: "a.ts" }),
			assistantToolCallEntry("e2", "tc2", "edit", { path: "b.ts" }),
			assistantToolCallEntry("e3", "tc3", "write", { path: "c.ts" }),
			assistantToolCallEntry("e4", "tc4", "bash", { path: "d.sh" }),
		];
		const ops = extract(entries);
		expect([...ops.read]).toEqual(["a.ts"]);
		expect([...ops.edited]).toEqual(["b.ts"]);
		expect([...ops.written]).toEqual(["c.ts"]);
	});

	it("isError 工具结果按 toolCallId 关联排除；正常结果计入", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tcErr", "read", { path: "err.ts" }),
			toolResultEntry("e2", "tcErr", true),
			assistantToolCallEntry("e3", "tcOk", "read", { path: "ok.ts" }),
			toolResultEntry("e4", "tcOk", false),
		];
		const ops = extract(entries);
		expect([...ops.read]).toEqual(["ok.ts"]);
		expect(ops.read.has("err.ts")).toBe(false);
	});

	it("arguments 为 JSON 字符串时解析提取 path", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tc1", "read", JSON.stringify({ path: "s.ts" })),
		];
		const ops = extract(entries);
		expect([...ops.read]).toEqual(["s.ts"]);
	});

	it("无 path / 空 path 参数跳过", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tc1", "read", {}),
			assistantToolCallEntry("e2", "tc2", "read", { path: "" }),
			assistantToolCallEntry("e3", "tc3", "read", "not-json{{{"),
		];
		const ops = extract(entries);
		expect(ops.read.size).toBe(0);
	});

	it("edit 落在假设切点之后仍被提取（全切片遍历，不依赖位置）", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tc1", "read", { path: "a.ts" }),
			toolResultEntry("e2", "tc1"),
			userEntry("e3"),
			assistantToolCallEntry("e4", "tc2", "edit", { path: "late.ts" }),
			toolResultEntry("e5", "tc2"),
		];
		// 任何假设切点（最后 user=e3 / 保留集最早=e1）之后都有 e4 的 edit
		const ops = extract(entries);
		expect([...ops.edited]).toEqual(["late.ts"]);
	});
});
