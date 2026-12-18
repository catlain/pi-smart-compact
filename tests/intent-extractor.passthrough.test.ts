/**
 * 透传分支与旧条目兼容路径（design D1 / D2；tasks 5.2）
 *
 * 模块边界：intent-extractor / tool-filter / slice / prompts / file-ops 全真实，
 * 仅 mock config / manifest / LLM 调用层（透传分支本身不调 LLM；Phase 2 判定 mock 为全保留）。
 *
 * 覆盖：
 * (a) 切片无纯文本 → 意图 = 基线意图（details.intent 优先）过 INTENT_SUMMARY_TOKEN_LIMIT 截断
 * (b) 旧条目兼容：summary 在首个 "## Files Tracked" 行首截断、其后全部舍弃（含多份累积形态）
 * (c) 连续两次透传后 summary 清单段出现次数为 0（split 段数 = 1，即不再出现、不再累积）
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { extractIntentFromLegacySummary, truncateSummary } from "../intent-extractor.js";
import { INTENT_SUMMARY_TOKEN_LIMIT, TAIL_TRANSITION_TEXT } from "../prompts.js";
import { getSmartCompactConfig } from "../config.js";
import { createLLMCaller } from "@pi-atelier/shared-utils/llm";
import { mkCtx, mkPi, loadExtension, mkEntry, mkCompaction, ENABLED_CONFIG } from "./test-utils.js";

vi.mock("../config.js", () => ({
	getSmartCompactConfig: vi.fn(),
	setSmartCompactConfig: vi.fn(),
	migrateLegacyConfig: vi.fn(),
}));
vi.mock("../manifest.js", () => ({
	resolveManifestSessionId: vi.fn(() => ""),
	loadEvictedToolCallIds: vi.fn(() => new Set<string>()),
	mergeRetentionReset: vi.fn(),
}));
vi.mock("@pi-atelier/shared-utils/llm", () => ({
	createLLMCaller: vi.fn(),
}));

/** LLM 判定层的 user prompt 收集（mockImplementation 里闭包填充） */
const llmCalls: { system: string; user: string }[] = [];

/** 无纯文本切片 fixture：仅 assistant toolCall + toolResult（mock 铁锚：块标识字段为 id，toolResult 为独立消息） */
function mkToolSlice(prefix = "e"): any[] {
	return [
		mkEntry(`${prefix}1`, { role: "assistant", content: [{ type: "toolCall", id: `tc-${prefix}1`, name: "bash", arguments: { command: "ls -la" } }] }),
		mkEntry(`${prefix}2`, { role: "toolResult", toolCallId: `tc-${prefix}1`, isError: false, content: "file-a\nfile-b" }),
	];
}

let handler: (evt: any, ctx: unknown) => Promise<any>;

beforeEach(async () => {
	vi.clearAllMocks();
	llmCalls.length = 0;
	vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
	// Phase 2 判定 mock：单批全保留（verdict 用本地索引 "0" 经 idMap 映射回真实 toolCallId）
	vi.mocked(createLLMCaller).mockImplementation(() =>
		(async (system: string, user: string) => {
			llmCalls.push({ system, user });
			return '[{"toolCallId":"0","keep":true,"reason":"keep"}]';
		}) as any,
	);
	const pi = mkPi();
	await loadExtension(pi);
	handler = (pi as any)._handlers["session_before_compact"];
});

// ── (a) 透传分支：意图 = 基线意图过同一上限 ──

describe("透传分支（切片无纯文本）", () => {
	it("(a) 意图 = 上次 details.intent 原文，summary = 意图 + 一份过渡语，清单段零次出现", async () => {
		const result = await handler(
			{
				preparation: { messagesToSummarize: [], tokensBefore: 9000, firstKeptEntryId: "e1" },
				branchEntries: [mkCompaction("c0", "旧形态 summary 正文（含清单）", { intent: "上轮基线意图" }), ...mkToolSlice()],
				signal: undefined,
			},
			mkCtx(),
		);

		expect(result.compaction.details.intent).toBe("上轮基线意图"); // 复用意图基线，非整份 summary 透传
		expect(result.compaction.summary).toBe("上轮基线意图\n\n" + TAIL_TRANSITION_TEXT); // 意图 + 恰好一份过渡语
		expect(result.compaction.summary.split("## Files Tracked")).toHaveLength(1); // 清单段出现次数 = 0

		// 唯一 LLM 调用来自 Phase 2 判定（prompt 是工具清单形态）；Phase 1 意图路径未取 caller
		expect(createLLMCaller).toHaveBeenCalledTimes(1);
		expect(llmCalls).toHaveLength(1);
		expect(llmCalls[0].user).toContain("id=tc-e1");
	});

	it("(a) 基线意图超上限：透传产物 = truncateSummary 同源截断产物（受 INTENT_SUMMARY_TOKEN_LIMIT 约束）", async () => {
		const longIntent = "很".repeat(6000); // 按 len/4 口径约 1500 tokens > 上限 1000
		const result = await handler(
			{
				preparation: { messagesToSummarize: [], tokensBefore: 99999, firstKeptEntryId: "e1" },
				branchEntries: [mkCompaction("c0", "旧 summary", { intent: longIntent }), ...mkToolSlice()],
				signal: undefined,
			},
			mkCtx(),
		);

		const expected = truncateSummary(longIntent);
		expect(expected.truncated).toBe(true); // 前提：该输入确被判超限
		expect(result.compaction.details.intent).toBe(expected.summary); // 与真实截断函数同一产物
		expect(result.compaction.details.intent.length).toBeLessThanOrEqual(INTENT_SUMMARY_TOKEN_LIMIT * 4); // 字符预算口径（limit * 4 chars/token）
	});

	it("无恢复标记的旧形态且超上限：整体过截断，truncateSummary warn 留痕", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const longLegacy = "超长旧形态意图。".repeat(600); // 无标题行、无过渡语，约 1200 tokens > 上限
		const result = await handler({
			preparation: { messagesToSummarize: [], tokensBefore: 99999, firstKeptEntryId: "e1" },
			branchEntries: [mkCompaction("c0", longLegacy), ...mkToolSlice()],
			signal: undefined,
		}, mkCtx()) as any;

		const expected = truncateSummary(longLegacy);
		expect(expected.truncated).toBe(true); // 前提：确被判超限
		expect(result.compaction.details.intent).toBe(expected.summary); // 整体作为基线过同一截断
		expect(warn).toHaveBeenCalled(); // 截断留痕
		warn.mockRestore();
	});
});

// ── (b) 旧条目兼容恢复：首个 "## Files Tracked" 处截断、其后全部舍弃 ──

describe("extractIntentFromLegacySummary — 旧条目兼容恢复（D2）", () => {
	it("单份清单形态：返回首个标题行之前的意图，尾部空行归零", () => {
		const legacy = "会话意图文本。\n\n## Files Tracked\n- a.ts\n- b.ts\n\n" + TAIL_TRANSITION_TEXT;
		expect(extractIntentFromLegacySummary(legacy)).toBe("会话意图文本。");
	});

	it("多份累积形态（24 份清单与过渡语，历史风暴产物）：首个标题之后全部舍弃", () => {
		const intent = "风暴前的意图。";
		const block = "## Files Tracked\n- x.ts\n\n" + TAIL_TRANSITION_TEXT + "\n\n";
		const legacy = intent + "\n" + block.repeat(24);
		expect(extractIntentFromLegacySummary(legacy)).toBe(intent);
	});

	it("标记出现在行中不误切（仅行首标题行生效）", () => {
		const legacy = "意图正文提到 ## Files Tracked 字样但不在行首。\n\n## Files Tracked\n- a.ts";
		expect(extractIntentFromLegacySummary(legacy)).toBe("意图正文提到 ## Files Tracked 字样但不在行首。");
	});

	it("无标题行但有残余过渡语：剥过渡语", () => {
		const legacy = "意图文本。\n\n" + TAIL_TRANSITION_TEXT;
		expect(extractIntentFromLegacySummary(legacy)).toBe("意图文本。");
	});

	it("两标记全不命中：返回原文（无专用 warn；截断留痕在 truncateSummary）", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(extractIntentFromLegacySummary("纯意图文本。")).toBe("纯意图文本。");
		expect(warn).not.toHaveBeenCalled(); // 不超限不截断即无留痕
		warn.mockRestore();
	});
});

// ── (c) 连续两次透传：清单段不再出现、不再累积 ──

describe("连续透传链", () => {
	it("(c) 旧形态（清单已累积 2 份）出发连续两次透传：summary 清单段出现次数 = 0（split 段数 = 1）", async () => {
		// 第一次压缩：上次 entry 为旧形态（无 details.intent，summary 已是清单×2 的累积形态）
		const legacySummary =
			"原始意图。\n\n## Files Tracked\n- a.ts\n\n" + TAIL_TRANSITION_TEXT
			+ "\n\n## Files Tracked\n- a.ts\n- b.ts\n\n" + TAIL_TRANSITION_TEXT;
		const r1 = await handler(
			{
				preparation: { messagesToSummarize: [], tokensBefore: 12000, firstKeptEntryId: "e1" },
				branchEntries: [mkCompaction("c0", legacySummary), ...mkToolSlice()],
				signal: undefined,
			},
			mkCtx(),
		);

		expect(r1.compaction.details.intent).toBe("原始意图。"); // 兼容路径：基线 = 首个标题前的意图
		expect(r1.compaction.summary.split("## Files Tracked")).toHaveLength(1);

		// 第二次压缩：上次 entry = 第一次产物（details.intent 已就位）
		const r2 = await handler(
			{
				preparation: { messagesToSummarize: [], tokensBefore: 13000, firstKeptEntryId: "f1" },
				branchEntries: [mkCompaction("c1", r1.compaction.summary, r1.compaction.details), ...mkToolSlice("f")],
				signal: undefined,
			},
			mkCtx(),
		);

		expect(r2.compaction.details.intent).toBe("原始意图。"); // 复用意图基线，不再叠加
		expect(r2.compaction.summary).toBe("原始意图。\n\n" + TAIL_TRANSITION_TEXT); // 恰好一份过渡语
		expect(r2.compaction.summary.split("## Files Tracked")).toHaveLength(1); // 清单段不再出现
	});
});
