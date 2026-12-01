import { describe, it, expect, vi, beforeEach } from "vitest";

// session_before_compact 事件 Phase 1 测试（切片 / 凝结输入 / 过渡语）。
// manifest 必 mock——避免单测读真实 ~/.pi/agent 文件系统。
// 工厂引用 import 常量需 async 工厂（vi.mock hoisting 陷阱）
vi.mock("../intent-extractor.js", () => ({
	extractNonToolText: vi.fn(() => "user asked about foo"),
	summarizeIntent: vi.fn(async () => "user wants to understand foo"),
}));
vi.mock("../tool-filter.js", () => ({
	collectToolPairs: vi.fn(() => [
		{ toolCallId: "tc1", toolName: "read", argsSummary: "file.ts", resultText: "content" },
		{ toolCallId: "tc2", toolName: "bash", argsSummary: "ls", resultText: "output" },
	]),
	filterTools: vi.fn(async () => [
		{ toolCallId: "tc1", keep: true },
		{ toolCallId: "tc2", keep: false },
	]),
}));
vi.mock("../config.js", () => ({
	getSmartCompactConfig: vi.fn(() => ({ enabled: true, intentModel: "gpt-4", filterModel: undefined, thinkingTruncateChars: 500, toolCallTruncateChars: 1000, toolResultTruncateChars: 2000, filterBatchSize: 20 })),
	setSmartCompactConfig: vi.fn(() => ({ enabled: true })),
	migrateLegacyConfig: vi.fn(),
}));
vi.mock("@pi-atelier/shared-utils/llm", () => ({
	createLLMCaller: vi.fn(() => vi.fn(async () => "llm response")),
}));
vi.mock("../manifest.js", () => ({
	resolveManifestSessionId: vi.fn(() => ""),
	loadEvictedToolCallIds: vi.fn(() => new Set<string>()),
}));

import { getSmartCompactConfig } from "../config.js";
import { extractNonToolText, summarizeIntent } from "../intent-extractor.js";
import { TAIL_TRANSITION_TEXT } from "../prompts.js";
import { mkCtx, mkPi, loadExtension, mkEntry, mkCompaction, ENABLED_CONFIG, MOCK_INTENT_EXTRACTOR, MOCK_TOOL_FILTER, MOCK_CONFIG, MOCK_LLM, MOCK_MANIFEST } from "./test-utils.js";

describe("session_before_compact 事件 — Phase 1", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("禁用时返回空对象", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue({ enabled: false, intentModel: "", filterModel: "", filterBatchSize: 20, thinkingTruncateChars: 500, toolCallTruncateChars: 1000, toolResultTruncateChars: 2000 } as any);
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		expect(await handler({ preparation: { messagesToSummarize: [] } }, mkCtx())).toEqual({});
	});

	it("无消息时返回空对象", async () => {
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const result = await handler({
			preparation: { messagesToSummarize: [], tokensBefore: 100, firstKeptEntryId: "id1" },
			branchEntries: [],
		}, mkCtx());
		expect(result).toEqual({});
	});

	it("正常流程 — Phase 1+2 生成 summary", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const result = await handler({
			preparation: {
				messagesToSummarize: [{ role: "user", content: "hello" }],
				tokensBefore: 5000,
				firstKeptEntryId: "entry1",
				fileOps: { read: new Set(["a.ts"]), edited: new Set(["b.ts"]) },
			},
			branchEntries: [mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		// 3.3：Phase 1 输入 = 切片 entries（非 AgentMessage 视图）
		expect(extractNonToolText).toHaveBeenCalledWith(
			expect.arrayContaining([expect.objectContaining({ type: "message" })]),
			expect.anything(),
		);
		// 3.3：无旧 summary 时凝结输入为 undefined
		expect(summarizeIntent).toHaveBeenCalledWith(expect.anything(), undefined, expect.anything(), undefined);
		expect(result.compaction).toBeDefined();
		// 3.8 回归：firstKeptEntryId 透传 prep.firstKeptEntryId（D7）
		expect(result.compaction.firstKeptEntryId).toBe("entry1");
		expect(result.compaction.summary).toContain("user wants to understand foo");
		expect(result.compaction.summary).toContain("Retained Tool Results");
		expect(result.compaction.summary).toContain("Files Tracked");
		// 3.3：过渡语拼在 summary 末尾
		expect(result.compaction.summary.endsWith(TAIL_TRANSITION_TEXT)).toBe(true);
		expect(result.compaction.details.readFiles).toEqual(["a.ts"]);
		expect(result.compaction.details.modifiedFiles).toEqual(["b.ts"]);
		expect(result.compaction.details.keptTools).toBe(1);
		expect(result.compaction.details.totalTools).toBe(2);
	});

	it("非工具文本为空时使用上次 compaction entry 的 summary", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		vi.mocked(extractNonToolText).mockReturnValue("   ");
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const result = await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkCompaction("c0", "之前的总结"), mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		expect(summarizeIntent).not.toHaveBeenCalled();
		expect(result.compaction.summary).toContain("之前的总结");
	});

	it("有上次 compaction entry 时凝结输入 = 其 summary 顶层字段", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		// 前序用例 mockReturnValue 泄漏（clearAllMocks 不清 implementation），显式重设非空文本确保走 summarizeIntent 分支
		vi.mocked(extractNonToolText).mockReturnValue("user asked about foo");
		vi.mocked(summarizeIntent).mockResolvedValue("凝结后的新总结");
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkCompaction("c0", "旧总结内容"), mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		expect(summarizeIntent).toHaveBeenCalledWith(expect.anything(), "旧总结内容", expect.anything(), undefined);
	});

	it("compaction entry 不混入 Phase 1 输入（切片生效）", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkCompaction("c0", "旧总结内容"), mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		const arg = vi.mocked(extractNonToolText).mock.calls[0][0] as any[];
		expect(arg).toHaveLength(1);
		expect(arg[0].type).toBe("message");
		expect(arg[0].type).not.toBe("compaction");
	});
});
