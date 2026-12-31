import { describe, it, expect, vi, beforeEach } from "vitest";

// session_before_compact 事件 Phase 1 测试（切片 / 凝结输入 / 过渡语）。
// manifest 必 mock——避免单测读真实 ~/.pi/agent 文件系统。
// 工厂引用 import 常量需 async 工厂（vi.mock hoisting 陷阱）
vi.mock("../intent-extractor.js", () => ({
	extractNonToolText: vi.fn(() => "user asked about foo"),
	summarizeIntent: vi.fn(async () => "user wants to understand foo"),
	// D2：透传/基线路径新依赖——截断 mock 为 identity（上限约束由 intent-extractor.passthrough 真实模块测试覆盖）
	truncateSummary: vi.fn((text: string) => ({ summary: text, truncated: false })),
	// 旧条目兼容恢复：近似真实行为（首个标记处截断），使「凝结输入 = 恢复意图」断言有意义
	extractIntentFromLegacySummary: vi.fn((summary: string) => summary.split("## Files Tracked")[0].trimEnd()),
}));
vi.mock("../tool-filter.js", () => ({
	collectToolPairs: vi.fn(() => [
		// messageIndex = toolCall 所在 entry 的切片下标；默认 0 适配单条切片 [e1] 的用例
		{ toolCallId: "tc1", toolName: "read", argsSummary: "file.ts", resultText: "content", messageIndex: 0 },
		{ toolCallId: "tc2", toolName: "bash", argsSummary: "ls", resultText: "output", messageIndex: 0 },
	]),
	filterTools: vi.fn(async () => [
		{ toolCallId: "tc1", keep: true },
		{ toolCallId: "tc2", keep: false },
	]),
}));
vi.mock("../config.js", () => ({
	getSmartCompactConfig: vi.fn(() => ({ enabled: true, intentModel: "gpt-4", filterModel: undefined, thinkingTruncateChars: 500, toolCallTruncateChars: 1000, toolResultTruncateChars: 2000, filterBatchSize: 20, intentSummaryMaxTokens: 1000 })),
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
import { extractNonToolText, summarizeIntent, truncateSummary, extractIntentFromLegacySummary } from "../intent-extractor.js";
import { collectToolPairs } from "../tool-filter.js";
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

	it("正常流程 — Phase 1+2 生成 summary（意图 + 过渡语，无清单）", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		// 重设：tc1 在切片下标 1（e2）、tc2 在下标 2——与 branchEntries 对齐（切点分支①）；
		// 用 Once 防止持久 mockReturnValue 泄漏进后续用例（切片长度不匹配 → entries[mi] 越界）
		vi.mocked(collectToolPairs).mockReturnValueOnce([
			{ toolCallId: "tc1", toolName: "read", argsSummary: "file.ts", resultText: "content", messageIndex: 1 },
			{ toolCallId: "tc2", toolName: "bash", argsSummary: "ls", resultText: "output", messageIndex: 2 },
		]);
		const result = await handler({
			preparation: {
				messagesToSummarize: [{ role: "user", content: "hello" }],
				tokensBefore: 5000,
			},
			branchEntries: [
				mkEntry("e1", { role: "user", content: "hello" }),
				mkEntry("e2", { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }] }),
				mkEntry("e3", { role: "toolResult", toolCallId: "tc1", content: "file body" }),
			],
			signal: undefined,
		}, mkCtx());

		// 3.3：Phase 1 输入 = 切片 entries（非 AgentMessage 视图）
		expect(extractNonToolText).toHaveBeenCalledWith(
			expect.arrayContaining([expect.objectContaining({ type: "message" })]),
			expect.anything(),
		);
		// 3.3：无旧 summary 时凝结输入为 undefined；第 5 参 = 本次读盘得到的意图上限（4.5 钉具体值）
		expect(summarizeIntent).toHaveBeenCalledWith(expect.anything(), undefined, expect.anything(), undefined, 1000);
		expect(result.compaction).toBeDefined();
		// D1：切点 = 保留集最早 messageIndex 所在 entry（不再透传 prep.firstKeptEntryId）
		expect(result.compaction.firstKeptEntryId).toBe("e2");
		expect(result.compaction.summary).toContain("user wants to understand foo");
		// D1：保留集不再内联进 summary（Retained Tool Results 段已删除）
		expect(result.compaction.summary).not.toContain("Retained Tool Results");
		// D3：清单不再渲染——split 段数 = 1 即分隔符零次出现（不再累积）
		expect(result.compaction.summary.split("## Files Tracked")).toHaveLength(1);
		// 3.3：过渡语（含 takeover / entries 工具指引句）拼在 summary 末尾
		expect(result.compaction.summary.endsWith(TAIL_TRANSITION_TEXT)).toBe(true);
		expect(TAIL_TRANSITION_TEXT).toContain("takeover");
		expect(TAIL_TRANSITION_TEXT).toContain("toolName:"); // entries 动作的参数指引（toolName: 与 read 分属两个反引号片段）
		// D1：意图独立存 details.intent（LLM 产物）；文件清单字段整体删除
		expect(result.compaction.details.intent).toBe("user wants to understand foo");
		expect(result.compaction.details).not.toHaveProperty("readFiles");
		expect(result.compaction.details).not.toHaveProperty("modifiedFiles");
		expect(result.compaction.details.keptTools).toBe(1);
		expect(result.compaction.details.totalTools).toBe(2);
	});

	it("透传分支：切片无纯文本时意图 = 基线意图（details.intent 优先），summary 不含清单", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		vi.mocked(extractNonToolText).mockReturnValue("   ");
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const result = await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkCompaction("c0", "之前的总结", { intent: "上轮基线意图" }), mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		expect(summarizeIntent).not.toHaveBeenCalled(); // 无文本不调 LLM
		expect(result.compaction.details.intent).toBe("上轮基线意图"); // 复用基线意图，非整份 summary
		expect(result.compaction.summary).toBe("上轮基线意图\n\n" + TAIL_TRANSITION_TEXT); // 意图 + 恰一份过渡语
		expect(result.compaction.summary).not.toContain("## Files Tracked");
	});

	it("凝结输入 = 上次 entry 的 details.intent（意图独立存放，不再取整份 summary）", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		// 前序用例 mockReturnValue 泄漏（clearAllMocks 不清 implementation），显式重设非空文本确保走 summarizeIntent 分支
		vi.mocked(extractNonToolText).mockReturnValue("user asked about foo");
		vi.mocked(summarizeIntent).mockResolvedValue("凝结后的新总结");
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkCompaction("c0", "旧总结内容", { intent: "上轮独立意图" }), mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		expect(summarizeIntent).toHaveBeenCalledWith(expect.anything(), "上轮独立意图", expect.anything(), undefined, 1000);
	});

	it("旧条目（无 details.intent）凝结输入 = 兼容恢复的意图（首个 ## Files Tracked 之前，非整份 summary）", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		vi.mocked(extractNonToolText).mockReturnValue("user asked about foo");
		vi.mocked(summarizeIntent).mockResolvedValue("凝结后的新总结");
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const legacy = "旧意图文本\n\n## Files Tracked\n- a.ts\n- b.ts";
		await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkCompaction("c0", legacy), mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		// D2 兼容路径：旧 summary 在首个标记处截断（其后全部舍弃）→ 凝结输入 = 恢复的意图
		expect(extractIntentFromLegacySummary).toHaveBeenCalledWith(legacy);
		expect(summarizeIntent).toHaveBeenCalledWith(expect.anything(), "旧意图文本", expect.anything(), undefined, 1000);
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

	it("透传分支过同一上限：truncateSummary 第 2 参 = config.intentSummaryMaxTokens（4.2 两处消费点同步变化）", async () => {
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
		vi.mocked(extractNonToolText).mockReturnValue("   ");
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		await handler({
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkCompaction("c0", "之前的总结", { intent: "上轮基线意图" }), mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		}, mkCtx());

		// 透传分支与 LLM 路径过同一上限：第 2 参显式为 mock 配置中的上限值（非 undefined 兑底）
		expect(truncateSummary).toHaveBeenCalledWith("上轮基线意图", 1000);
		expect(summarizeIntent).not.toHaveBeenCalled(); // 无文本不调 LLM（透传路径）
	});

	it("配置变更不重载生效：同一进程两次压缩分别按 1000 / 1500 执行（4.4 事件处理器内读盘守护）", async () => {
		const cfg1000 = { ...ENABLED_CONFIG, intentSummaryMaxTokens: 1000 };
		const cfg1500 = { ...ENABLED_CONFIG, intentSummaryMaxTokens: 1500 };
		// Once 序列模拟「第一次压缩后改配置」：若实现改为模块顶层读取，两次调用拿同一值 → 本用例红
		vi.mocked(getSmartCompactConfig).mockReturnValueOnce(cfg1000 as any).mockReturnValueOnce(cfg1500 as any);
		// 前序透传用例的 mockReturnValue 泄漏（clearAllMocks 不清 implementation）——显式重设非空文本确保走凝结分支
		vi.mocked(extractNonToolText).mockReturnValue("user asked about foo");
		const pi = mkPi();
		await loadExtension(pi);
		const handler = (pi as any)._handlers["session_before_compact"];
		const evt = {
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, firstKeptEntryId: "entry1" },
			branchEntries: [mkEntry("e1", { role: "user", content: "hello" })],
			signal: undefined,
		};
		await handler(evt, mkCtx());
		await handler(evt, mkCtx());

		expect(summarizeIntent).toHaveBeenCalledTimes(2);
		// 第 5 参 = 本次压缩读盘得到的意图上限：第一次 1000、第二次 1500
		expect(vi.mocked(summarizeIntent).mock.calls[0][4]).toBe(1000);
		expect(vi.mocked(summarizeIntent).mock.calls[1][4]).toBe(1500);
	});
});
