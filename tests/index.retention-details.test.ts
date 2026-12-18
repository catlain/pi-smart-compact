/**
 * 1.7 单元测试：handler 级 details 三字段（D5）+ 切点来源透出 + WRONG 不透传 + summary 无归档段
 *
 * mock 骨架与 index.compact-event.test.ts 对齐（manifest 工厂含 1.5 新增 mergeRetentionReset）；
 * 每用例 mockReturnValueOnce 显式设值，防工厂默认值经 clearAllMocks 泄漏（memory 判例）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../intent-extractor.js", () => ({
	extractNonToolText: vi.fn(() => "user asked about foo"),
	summarizeIntent: vi.fn(async () => "user wants to understand foo"),
}));
vi.mock("../tool-filter.js", () => ({
	collectToolPairs: vi.fn(() => []),
	filterTools: vi.fn(async () => []),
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
	mergeRetentionReset: vi.fn(),
}));

import { getSmartCompactConfig } from "../config.js";
import { collectToolPairs, filterTools } from "../tool-filter.js";
import { mkCtx, mkPi, loadExtension, mkEntry, ENABLED_CONFIG } from "./test-utils.js";

/** 两条工具对的切片：tc1(read)@idx1 保留 / tc2(bash)@idx3 淘汰 */
const PAIRS = [
	{ toolCallId: "tc1", toolName: "read", argsSummary: "a.ts", resultText: "body", messageIndex: 1 },
	{ toolCallId: "tc2", toolName: "bash", argsSummary: "ls", resultText: "out", messageIndex: 3 },
];
const ENTRIES = [
	mkEntry("e0", { role: "user", content: "hello" }),
	mkEntry("e1", { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }] }),
	mkEntry("e2", { role: "toolResult", toolCallId: "tc1", content: "body" }),
	mkEntry("e3", { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "bash", arguments: { command: "ls" } }] }),
	mkEntry("e4", { role: "toolResult", toolCallId: "tc2", content: "out" }),
];

async function runHandler(prepOverrides: Record<string, unknown> = {}) {
	const pi = mkPi();
	await loadExtension(pi);
	const handler = (pi as any)._handlers["session_before_compact"];
	return handler(
		{
			preparation: { messagesToSummarize: [{ role: "user", content: "hello" }], tokensBefore: 5000, ...prepOverrides },
			branchEntries: ENTRIES,
			signal: undefined,
		},
		mkCtx(),
	);
}

describe("session_before_compact — details 三字段（D5）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
	});

	it("retention-window 分支：cutPointSource/retainedToolCallIds/droppedToolCallIds + keptTools 恒等", async () => {
		vi.mocked(collectToolPairs).mockReturnValueOnce(PAIRS);
		vi.mocked(filterTools).mockResolvedValueOnce([
			{ toolCallId: "tc1", keep: true },
			{ toolCallId: "tc2", keep: false },
		] as any);
		const result = await runHandler();
		const c = result.compaction;
		expect(c.details.cutPointSource).toBe("retention-window");
		expect(c.details.retainedToolCallIds).toEqual(["tc1"]);
		expect(c.details.droppedToolCallIds).toEqual(["tc2"]);
		// 恒等式：keptTools === retainedToolCallIds.length
		expect(c.details.keptTools).toBe(c.details.retainedToolCallIds.length);
		expect(c.details.keptTools).toBe(1);
		expect(c.details.totalTools).toBe(2);
		expect(c.firstKeptEntryId).toBe("e1");
	});

	it("prep.firstKeptEntryId 故意给错值（WRONG）不被透传", async () => {
		vi.mocked(collectToolPairs).mockReturnValueOnce(PAIRS);
		vi.mocked(filterTools).mockResolvedValueOnce([
			{ toolCallId: "tc1", keep: true },
			{ toolCallId: "tc2", keep: false },
		] as any);
		const result = await runHandler({ firstKeptEntryId: "WRONG" });
		expect(result.compaction.firstKeptEntryId).not.toBe("WRONG");
		expect(result.compaction.firstKeptEntryId).toBe("e1");
	});

	it("summary 不含 Retained Tool Results 归档段（D1）", async () => {
		vi.mocked(collectToolPairs).mockReturnValueOnce(PAIRS);
		vi.mocked(filterTools).mockResolvedValueOnce([
			{ toolCallId: "tc1", keep: true },
			{ toolCallId: "tc2", keep: false },
		] as any);
		const result = await runHandler();
		expect(result.compaction.summary).not.toContain("Retained Tool Results");
	});

	it("全 drop（保留集空）：cutPointSource = last-user，retained 空 + 恒等 0", async () => {
		vi.mocked(collectToolPairs).mockReturnValueOnce(PAIRS);
		vi.mocked(filterTools).mockResolvedValueOnce([
			{ toolCallId: "tc1", keep: false },
			{ toolCallId: "tc2", keep: false },
		] as any);
		const result = await runHandler();
		const c = result.compaction;
		expect(c.details.cutPointSource).toBe("last-user");
		expect(c.firstKeptEntryId).toBe("e0");
		expect(c.details.retainedToolCallIds).toEqual([]);
		expect(c.details.droppedToolCallIds).toEqual(["tc1", "tc2"]);
		expect(c.details.keptTools).toBe(c.details.retainedToolCallIds.length);
	});
});
