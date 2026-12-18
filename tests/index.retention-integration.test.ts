/**
 * 1.8 集成测试：retention 全链路（切片 → evicted 过滤 → 判定 → 切点 → fileOps → summary →
 * details → retentionReset 写入），内部管线真实跑，外部依赖（LLM/config/manifest）mock。
 *
 * 断言口径：
 * ① mergeRetentionReset 写入参数 = keep 幸存者 tcIds（sid 复用读侧 resolveManifestSessionId 结果）
 * ② keep 幸存者最早 toolCall entry id === firstKeptEntryId
 * ③ drop 幸存者 tcId 不出现在任何 manifest 写入参数
 * ④ prep.fileOps 与 prep.firstKeptEntryId 均不被读取（spy getter 零调用）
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
	resolveManifestSessionId: vi.fn(() => "sess-1"),
	loadEvictedToolCallIds: vi.fn(() => new Set<string>()),
	mergeRetentionReset: vi.fn(),
}));

import { getSmartCompactConfig } from "../config.js";
import { mergeRetentionReset } from "../manifest.js";
import { collectToolPairs, filterTools } from "../tool-filter.js";
import { mkCtx, mkPi, loadExtension, mkEntry, ENABLED_CONFIG } from "./test-utils.js";

/** 三条工具对：tc1(read)@1 keep / tc2(bash)@3 drop / tc3(edit)@5 keep */
const PAIRS = [
	{ toolCallId: "tc1", toolName: "read", argsSummary: "a.ts", resultText: "body", messageIndex: 1 },
	{ toolCallId: "tc2", toolName: "bash", argsSummary: "ls", resultText: "out", messageIndex: 3 },
	{ toolCallId: "tc3", toolName: "edit", argsSummary: "b.ts", resultText: "done", messageIndex: 5 },
];
const ENTRIES = [
	mkEntry("e0", { role: "user", content: "hello" }),
	mkEntry("e1", { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }] }),
	mkEntry("e2", { role: "toolResult", toolCallId: "tc1", content: "body" }),
	mkEntry("e3", { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "bash", arguments: { command: "ls" } }] }),
	mkEntry("e4", { role: "toolResult", toolCallId: "tc2", content: "out" }),
	mkEntry("e5", { role: "assistant", content: [{ type: "toolCall", id: "tc3", name: "edit", arguments: { path: "b.ts" } }] }),
	mkEntry("e6", { role: "toolResult", toolCallId: "tc3", content: "done" }),
];

async function runHandlerWith(prep: Record<string, unknown>) {
	const pi = mkPi();
	await loadExtension(pi);
	const handler = (pi as any)._handlers["session_before_compact"];
	return handler(
		{ preparation: prep, branchEntries: ENTRIES, signal: undefined },
		mkCtx(),
	);
}

function basePrep(): Record<string, unknown> {
	return {
		messagesToSummarize: [{ role: "user", content: "hello" }],
		tokensBefore: 5000,
		// D1/D5 验收点：handler 不得读取这两个字段（值故意给错，spy getter 取证）
		fileOps: { read: ["ghost.ts"], edited: [], written: [] },
		firstKeptEntryId: "WRONG",
	};
}

describe("retention 全链路集成（切片→过滤→判定→切点→fileOps→summary→details→retentionReset）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
	});

	it("keep 幸存者写入 retentionReset；drop 幸存者不入写入；切点=保留窗口内最早保留 entry；prep 两字段零读取", async () => {
		vi.mocked(collectToolPairs).mockReturnValueOnce(PAIRS);
		vi.mocked(filterTools).mockResolvedValueOnce([
			{ toolCallId: "tc1", keep: true },
			{ toolCallId: "tc2", keep: false },
			{ toolCallId: "tc3", keep: true },
		] as any);

		const prep = basePrep();
		const fileOpsSpy = vi.spyOn(prep, "fileOps", "get");
		const firstKeptSpy = vi.spyOn(prep, "firstKeptEntryId", "get");

		const result = await runHandlerWith(prep);
		const c = result.compaction;

		// ① 写入参数：sid（读侧同源）+ keep 幸存者（tc1、tc3，按切片顺序）
		expect(vi.mocked(mergeRetentionReset)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(mergeRetentionReset)).toHaveBeenCalledWith("sess-1", ["tc1", "tc3"]);
		// ③ drop 幸存者不入写入参数
		expect(vi.mocked(mergeRetentionReset).mock.calls[0][1]).not.toContain("tc2");

		// ② keep 幸存者最早 toolCall entry id === firstKeptEntryId
		expect(c.firstKeptEntryId).toBe("e1");
		expect(c.details.cutPointSource).toBe("retention-window");
		expect(c.details.retainedToolCallIds).toEqual(["tc1", "tc3"]);
		expect(c.details.droppedToolCallIds).toEqual(["tc2"]);
		expect(c.details.keptTools).toBe(c.details.retainedToolCallIds.length);

		// ④ prep.fileOps / prep.firstKeptEntryId 零读取
		expect(fileOpsSpy).not.toHaveBeenCalled();
		expect(firstKeptSpy).not.toHaveBeenCalled();
	});

	it("全 drop：retentionReset 写入参数为空数组（不含任何 tcId），恒等 0===0", async () => {
		vi.mocked(collectToolPairs).mockReturnValueOnce(PAIRS);
		vi.mocked(filterTools).mockResolvedValueOnce([
			{ toolCallId: "tc1", keep: false },
			{ toolCallId: "tc2", keep: false },
			{ toolCallId: "tc3", keep: false },
		] as any);

		const prep = basePrep();
		const result = await runHandlerWith(prep);
		const c = result.compaction;

		expect(vi.mocked(mergeRetentionReset)).toHaveBeenCalledWith("sess-1", []);
		const writtenIds = vi.mocked(mergeRetentionReset).mock.calls[0][1] as string[];
		expect(writtenIds).not.toContain("tc1");
		expect(writtenIds).not.toContain("tc2");
		expect(writtenIds).not.toContain("tc3");
		expect(c.details.keptTools).toBe(0);
		expect(c.details.retainedToolCallIds).toEqual([]);
		expect(c.firstKeptEntryId).toBe("e0"); // 保留集空 → 切片最后一条 user 消息
	});
});
