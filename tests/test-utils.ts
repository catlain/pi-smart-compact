/**
 * 测试共享工具（自 index.test.ts / index.compact-event.test.ts 提取，shepherd 文件行数阈值）
 */
import { vi } from "vitest";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export function mkCtx(overrides?: Partial<ExtensionCommandContext>): ExtensionCommandContext {
	return {
		ui: { notify: vi.fn(), custom: vi.fn() },
		compact: vi.fn(),
		...overrides,
	} as any;
}

export function mkPi(): ExtensionAPI {
	const commands: Record<string, any> = {};
	const handlers: Record<string, any> = {};
	return {
		registerCommand: vi.fn((name: string, def: any) => { commands[name] = def; }),
		on: vi.fn((event: string, handler: any) => { handlers[event] = handler; }),
		_commands: commands,
		_handlers: handlers,
	} as any;
}

export async function loadExtension(pi: ExtensionAPI) {
	const mod = await import("../index.js");
	await mod.default(pi);
}

/** 构造 message entry fixture（SessionEntry 包装形态） */
export function mkEntry(id: string, message: unknown): any {
	return { type: "message", id, parentId: null, timestamp: "t", message };
}

/** 构造 compaction entry fixture（details 可选：新形态含 intent，旧形态无 details） */
export function mkCompaction(id: string, summary: string, details?: Record<string, unknown>): any {
	const entry: Record<string, unknown> = { type: "compaction", id, parentId: null, timestamp: "t", summary, firstKeptEntryId: "e0", tokensBefore: 100 };
	if (details) entry.details = details;
	return entry;
}

/** 默认开启态配置（各事件用例 mockReturnValue 用） */
export const ENABLED_CONFIG = { enabled: true, intentModel: "gpt-4", filterModel: "", filterBatchSize: 20, thinkingTruncateChars: 500, toolCallTruncateChars: 1000, toolResultTruncateChars: 2000, intentSummaryMaxTokens: 1000 };

// ── vi.mock 工厂常量（vi.mock 是 per-file hoisting，工厂对象共享、声明各文件一行） ──

export const MOCK_INTENT_EXTRACTOR = {
	extractNonToolText: vi.fn(() => "user asked about foo"),
	summarizeIntent: vi.fn(async () => "user wants to understand foo"),
};

export const MOCK_TOOL_FILTER = {
	collectToolPairs: vi.fn(() => [
		{ toolCallId: "tc1", toolName: "read", argsSummary: "file.ts", resultText: "content" },
		{ toolCallId: "tc2", toolName: "bash", argsSummary: "ls", resultText: "output" },
	]),
	filterTools: vi.fn(async () => [
		{ toolCallId: "tc1", keep: true },
		{ toolCallId: "tc2", keep: false },
	]),
};

export const MOCK_CONFIG = {
	getSmartCompactConfig: vi.fn(() => ({ enabled: true, intentModel: "gpt-4", filterModel: undefined, thinkingTruncateChars: 500, toolCallTruncateChars: 1000, toolResultTruncateChars: 2000, filterBatchSize: 20, intentSummaryMaxTokens: 1000 })),
	setSmartCompactConfig: vi.fn(() => ({ enabled: true })),
	migrateLegacyConfig: vi.fn(),
};

export const MOCK_LLM = {
	createLLMCaller: vi.fn(() => vi.fn(async () => "llm response")),
};

export const MOCK_MANIFEST = {
	resolveManifestSessionId: vi.fn(() => ""),
	loadEvictedToolCallIds: vi.fn(() => new Set<string>()),
	mergeRetentionReset: vi.fn(),
};
