import { describe, it, expect, vi, beforeEach } from "vitest";

// session_before_compact 事件 Phase 2/3 测试（工具过滤 / 淘汰集合 / 失败回退）。
// manifest 必 mock——避免单测读真实 ~/.pi/agent 文件系统。
// 注意：mock 工厂必须同步内联（vi.fn 直接定义在工厂内）——async 工厂经
// 动态 import 的 index.js 侧不命中 mock（vitest mock registry 只对同步工厂生效）。
vi.mock("../intent-extractor.js", () => ({
	extractNonToolText: vi.fn(() => "user asked about foo"),
	summarizeIntent: vi.fn(async () => "user wants to understand foo"),
}));
vi.mock("../tool-filter.js", () => ({
	collectToolPairs: vi.fn(() => [
		// 兜底形态补 messageIndex（新切点推导依赖产物字段；各用例实际显式重设覆盖它）
		{ toolCallId: "tc1", toolName: "read", args: "{}", result: "r1", messageIndex: 0 },
		{ toolCallId: "tc2", toolName: "bash", args: "{}", result: "r2", messageIndex: 0 },
	]),
	filterTools: vi.fn((pairs: any[]) => pairs.map((p) => ({ ...p, keep: true }))),
}));
vi.mock("../config.js", () => ({
	getSmartCompactConfig: vi.fn(() => ({ enabled: true, thinkingTruncateChars: 500, toolCallTruncateChars: 1000, toolResultTruncateChars: 2000, filterBatchSize: 20 })),
	setSmartCompactConfig: vi.fn(() => ({ enabled: true })),
	migrateLegacyConfig: vi.fn(),
}));
vi.mock("@pi-atelier/shared-utils/llm", () => ({
	createLLMCaller: vi.fn(() => vi.fn(async () => "llm response")),
}));
vi.mock("../manifest.js", () => ({
	resolveManifestSessionId: vi.fn(() => ""),
	loadEvictedToolCallIds: vi.fn(() => new Set<string>()),
	mergeRetentionReset: vi.fn(),
}));

import { getSmartCompactConfig } from "../config.js";
import { summarizeIntent } from "../intent-extractor.js";
import { collectToolPairs, filterTools } from "../tool-filter.js";
import { loadEvictedToolCallIds } from "../manifest.js";
import { mkCtx, mkPi, loadExtension, mkEntry, ENABLED_CONFIG } from "./test-utils.js";

describe("session_before_compact 事件 — Phase 2/3", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("无工具调用时跳过 Phase 2", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		vi.mocked(collectToolPairs).mockReturnValue([]);
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const result = await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		expect(filterTools).not.toHaveBeenCalled();
		expect(result.compaction.summary).not.toContain("Retained Tool Results");
	});

	it("异常时返回空对象（回退内置）", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		vi.mocked(summarizeIntent).mockRejectedValue(new Error("LLM error"));
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const result = await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		expect(result).toEqual({});
	});

	it("Phase 2 判定失败（filterTools throw，D3 ②）→ handler 顶层 catch 回退内置压缩", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		vi.mocked(summarizeIntent).mockResolvedValue("user wants foo"); // 防上一用例 mockRejectedValue 泄漏
		// 防「无工具调用」用例的 collectToolPairs.mockReturnValue([]) 泄漏：显式重设非空对
		// （index.ts 对空对短路跳过 filterTools，不重设则 throw 不会触发）
		vi.mocked(collectToolPairs).mockReturnValue([
			{ toolCallId: "tc1", toolName: "read", argsSummary: "{}", resultText: "r1", messageIndex: 1 },
			{ toolCallId: "tc2", toolName: "bash", argsSummary: "{}", resultText: "r2", messageIndex: 2 },
		]);
		vi.mocked(filterTools).mockRejectedValue(new Error("Phase 2 判定批次 #0 二次零有效 verdict（工具数=2）"));
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const result = await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		// 返回 {} → pi 内置 compaction 接管（buildBridgeText + 内置摘要链）
		expect(result).toEqual({});
		expect(filterTools).toHaveBeenCalledTimes(1);
	});

	it("Phase 2 提取阶段过滤淘汰集合中的 toolCallId（D4）", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		vi.mocked(summarizeIntent).mockResolvedValue("user wants foo"); // 防上一用例 mockRejectedValue 泄漏
		// 防首用例 mockReturnValue([]) 泄漏：显式重设两个工具调用对
		vi.mocked(collectToolPairs).mockReturnValue([
			{ toolCallId: "tc1", toolName: "read", argsSummary: "{}", resultText: "r1", messageIndex: 1 },
			{ toolCallId: "tc2", toolName: "bash", argsSummary: "{}", resultText: "r2", messageIndex: 2 },
		]);
		vi.mocked(loadEvictedToolCallIds).mockReturnValue(new Set(["tc1"]));
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		// collectToolPairs mock 返回 [tc1, tc2]，tc1 ∈ 淘汰集合 → filterTools 只收 tc2
		expect(filterTools).toHaveBeenCalledWith(
			[expect.objectContaining({ toolCallId: "tc2" })],
			expect.anything(), expect.anything(), expect.anything(), undefined,
		);
	});
});
