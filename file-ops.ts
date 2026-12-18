/**
 * 切点推导（D1）。
 *
 * prep.firstKeptEntryId 来自 SDK 内置 messagesToSummarize 视图，
 * 与 D1/D2 切片不一致且质量差（firstKept 偏晚）——改为从切片 entries 自算，不读 prep。
 * （1.7：fileOps 自算已删——意图独立存放后 summary 不再内联文件清单，extractFileOps 无消费者）
 */
import type { CutPointSource, SessionEntry, ToolPair } from "./types.js";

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
