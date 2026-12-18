/**
 * 切点推导（D1）。
 *
 * prep.firstKeptEntryId 来自 SDK 内置 messagesToSummarize 视图，
 * 与 D1/D2 切片不一致且质量差（firstKept 偏晚）——改为从切片 entries 自算，不读 prep。
 * （1.7：fileOps 自算已删——意图独立存放后 summary 不再内联文件清单，extractFileOps 无消费者）
 */
import { estimateTokens } from "@pi-atelier/shared-utils";
import type { CutPointSource, SessionEntry, ToolPair } from "./types.js";
import { RETENTION_WINDOW_TOKENS } from "./prompts.js";

/** 切点：firstKeptEntryId（透传 CompactionResult）+ cutIndex（切片下标，日志用）+ 来源枚举（D5） */
export interface CutPoint {
	firstKeptEntryId: string;
	cutIndex: number;
	/** 切点来源：retention-window=保留窗口内有保留工具 / last-user=最后 user 消息 / slice-head=切片首 entry 兕底（retention 为旧口径枚举值，新代码不再产生，供旧 compaction 条目对账） */
	cutPointSource: CutPointSource;
}

/**
 * 切点推导三分支（D1 + D6 保留窗口）：
 * ① 保留窗口内有保留工具 → 窗口内最早保留工具的 toolCall 所在 assistant entry
 *    （slice[min(messageIndex >= w)]），source = "retention-window"
 * ② 窗口内无保留工具（无幸存者/全 drop/保留工具全在窗口外）→ 切片最后一条 user 消息
 * ③ 切片无 user 消息 → 切片首 entry + console.warn
 *
 * 保留窗口（D6）：起点 w = 从切片末尾按 estimateTokens(JSON.stringify(entry)) 向前累加，
 * 累加和首次超过 RETENTION_WINDOW_TOKENS 时停在当前条（恰好跨过预算的那条计入窗口）；
 * 切片整体不足预算时 w = 0（窗口 = 整段切片）。
 */
export function deriveCutPoint(entries: SessionEntry[], keptPairs: ToolPair[]): CutPoint {
	// 保留窗口起点 w：从切片末尾向前累加 token 估算，首次超预算停在当前条
	let w = 0;
	let sum = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		sum += estimateTokens(JSON.stringify(entries[i]));
		if (sum > RETENTION_WINDOW_TOKENS) {
			w = i;
			break;
		}
	}
	const keptIndices = keptPairs.map((p) => p.messageIndex).filter((idx) => idx >= w);
	if (keptIndices.length > 0) {
		const cutIndex = Math.min(...keptIndices);
		return { cutIndex, firstKeptEntryId: entries[cutIndex].id, cutPointSource: "retention-window" };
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
