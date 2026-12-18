/**
 * 单元测试：deriveCutPoint 三分支（纯函数无模块 mock）
 *
 * 分支口径（file-ops.ts 真实实现）：
 * ① 保留窗口内有保留工具 → cutIndex = 窗口内 min(messageIndex ≥ w)，source = "retention-window"（8.2）
 * ② 保留集为空   → 切片最后一条 user 消息，source = "last-user"
 * ③ 无 user 消息 → 切片首条 entry 兜底 + console.warn，source = "slice-head"
 *
 * D4 补充（任务 5.4）：保护文档 read 对已在 collectToolPairs 批次入口被整体排除
 * （不产生 verdict、不进保留集），deriveCutPoint 收到的 keptPairs 即「排除后形态」——
 * 本文件模拟该形态，断言切点不再被切片头部的保护文档读取钉住。
 */
import { describe, expect, it, vi } from "vitest";
import { deriveCutPoint } from "../file-ops.js";
import type { SessionEntry, ToolPair } from "../types.js";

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
	it("① 保留窗口内有保留工具：切点 = 窗口内最早保留 messageIndex 所在 entry", () => {
		const entries = [
			userEntry("e0"),
			assistantToolCallEntry("e1", "tc1", "read", { path: "a.ts" }),
			toolResultEntry("e2", "tc1"),
		];
		const cp = deriveCutPoint(entries as SessionEntry[], [pair("tc1", 1)]);
		expect(cp.cutIndex).toBe(1);
		expect(cp.firstKeptEntryId).toBe("e1");
		expect(cp.cutPointSource).toBe("retention-window");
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
		expect(cp.cutPointSource).toBe("retention-window");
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

describe("deriveCutPoint — 保护文档排除后的保留集形态（D4）", () => {
	const PROTECTED_SKILL = "C:/Users/Administrator/.pi/agent/skills/code-graph/SKILL.md";

	it("保护文档读取在切片头部、普通工具在后：切点钉到保留的普通工具 entry，不再钉保护文档读取", () => {
		// collectToolPairs 已把保护文档对整体排除（无 verdict、不进保留集），
		// keptPairs 只含普通工具对——deriveCutPoint 收到的即「排除后形态」
		const entries = [
			assistantToolCallEntry("e1", "tc-skill", "read", { path: PROTECTED_SKILL }),
			toolResultEntry("e2", "tc-skill"),
			userEntry("e3"),
			assistantToolCallEntry("e4", "tc-src", "read", { path: "src/a.ts" }),
			toolResultEntry("e5", "tc-src"),
		];
		const cp = deriveCutPoint(entries as SessionEntry[], [pair("tc-src", 3)]);
		expect(cp.cutIndex).toBe(3);
		expect(cp.firstKeptEntryId).toBe("e4");
		expect(cp.cutPointSource).toBe("retention-window");
	});

	it("全部工具均为保护文档读取（排除后保留集为空）：回落 last-user 分支，头部保护文档读取不钉切点", () => {
		const entries = [
			assistantToolCallEntry("e1", "tc-skill", "read", { path: PROTECTED_SKILL }),
			toolResultEntry("e2", "tc-skill"),
			userEntry("e3"),
			assistantToolCallEntry("e4", "tc-design", "read", { path: "openspec/changes/foo/design.md" }),
			toolResultEntry("e5", "tc-design"),
		];
		const cp = deriveCutPoint(entries as SessionEntry[], []);
		expect(cp.cutIndex).toBe(2);
		expect(cp.firstKeptEntryId).toBe("e3");
		expect(cp.cutPointSource).toBe("last-user");
	});
});
