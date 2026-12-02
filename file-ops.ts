/**
 * 切点推导 + fileOps 自算（D1）。
 *
 * prep.firstKeptEntryId / prep.fileOps 来自 SDK 内置 messagesToSummarize 视图，
 * 与 D1/D2 切片不一致且质量差（firstKept 偏晚、fileOps 只看最后一个 toolResult 的
 * filePaths）——改为从切片 entries 自算，不读 prep。
 */
import type { ContentBlock, CutPointSource, PreparationData, SessionEntry, ToolPair } from "./types.js";

/** 切点：firstKeptEntryId（透传 CompactionResult）+ cutIndex（切片下标，日志用）+ 来源枚举（D5） */
export interface CutPoint {
	firstKeptEntryId: string;
	cutIndex: number;
	/** 切点来源：retention=保留集非空 / last-user=最后 user 消息 / slice-head=切片首 entry 兕底 */
	cutPointSource: CutPointSource;
}

/**
 * 切点推导三分支（D1）：
 * ① 保留集非空 → 最早保留工具的 toolCall 所在 assistant entry（slice[min(messageIndex)]）
 * ② 保留集为空（无幸存者/全 drop/manifest 读失败）→ 切片最后一条 user 消息
 * ③ 切片无 user 消息 → 切片首 entry + console.warn
 */
export function deriveCutPoint(entries: SessionEntry[], keptPairs: ToolPair[]): CutPoint {
	const keptIndices = keptPairs.map((p) => p.messageIndex);
	if (keptIndices.length > 0) {
		const cutIndex = Math.min(...keptIndices);
		return { cutIndex, firstKeptEntryId: entries[cutIndex].id, cutPointSource: "retention" };
	}
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "message" && (e.message as { role?: string }).role === "user") {
			return { cutIndex: i, firstKeptEntryId: e.id, cutPointSource: "last-user" };
		}
	}
	console.warn("[smart-compact] 切片无 user 消息，切点回退到切片首 entry");
	return { cutIndex: 0, firstKeptEntryId: entries[0].id, cutPointSource: "slice-head" };
}

/**
 * 从切片 entries 自算 fileOps（D1，替代 prep.fileOps）：遍历全部 assistant 消息的
 * toolCall 块，name ∈ {read, edit, write} → 取 arguments.path 归入对应集合；
 * 对应 toolResult isError === true 的调用不计入（写失败不算改过）。
 */
export function extractFileOps(entries: SessionEntry[]): PreparationData["fileOps"] {
	const fileOps = {
		read: new Set<string>(),
		edited: new Set<string>(),
		written: new Set<string>(),
	};

	// 第一遍：收集 isError === true 的 toolCallId（对应调用不计入）
	const errorCallIds = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message as { role?: string; toolCallId?: string; isError?: boolean };
		if (msg.role === "toolResult" && msg.isError === true && msg.toolCallId) {
			errorCallIds.add(msg.toolCallId);
		}
	}

	// 第二遍：收集 assistant 消息中 read/edit/write toolCall 的 arguments.path
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message as { role?: string; content?: unknown };
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content as ContentBlock[]) {
			if (block.type !== "toolCall") continue;
			const tb = block as { type: "toolCall"; id: string; name?: string; arguments?: unknown };
			if (tb.name !== "read" && tb.name !== "edit" && tb.name !== "write") continue;
			if (errorCallIds.has(tb.id)) continue;
			let args: unknown = tb.arguments;
			if (typeof args === "string") {
				try {
					args = JSON.parse(args);
				} catch {
					continue;
				}
			}
			const path = (args as { path?: unknown } | null)?.path;
			if (typeof path !== "string" || path.length === 0) continue;
			if (tb.name === "read") fileOps.read.add(path);
			else if (tb.name === "edit") fileOps.edited.add(path);
			else fileOps.written.add(path);
		}
	}

	return fileOps;
}
