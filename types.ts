/**
 * Smart-Compact v2 类型定义
 *
 * 两阶段压缩：意图总结 → 工具去留判断
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { INTENT_SUMMARY_TOKEN_LIMIT } from "./prompts.js";

// SDK session entry 类型（branchEntries 切片/压缩 entry 继承用，SDK 1.5.2+）
export type { SessionEntry, CompactionEntry } from "@earendil-works/pi-coding-agent";

/** 扩展配置 */
export interface SmartCompactConfig {
	/** 是否自动接管 pi 的 compaction（默认 false，手动 /smart-compact 触发） */
	enabled: boolean;

	/** 意图总结使用的模型（空则用 session 默认模型） */
	intentModel?: string;

	/** Phase 1 意图总结输出 token 上限（有效区间 [200, 8000]，命令层校验拒绝越界值） */
	intentSummaryMaxTokens: number;

	/** 工具去留判断使用的模型（空则用 session 默认模型） */
	filterModel?: string;

	/** thinking 块截断字符数 */
	thinkingTruncateChars: number;

	/** toolCall arguments 截断字符数 */
	toolCallTruncateChars: number;

	/** toolResult 内容截断字符数 */
	toolResultTruncateChars: number;

	/** 工具去留判断的批大小（每批多少个工具一起判断） */
	filterBatchSize: number;
}

export const DEFAULT_CONFIG: SmartCompactConfig = {
	enabled: false,
	intentModel: undefined,
	intentSummaryMaxTokens: INTENT_SUMMARY_TOKEN_LIMIT,
	filterModel: undefined,
	thinkingTruncateChars: 500,
	toolCallTruncateChars: 1000,
	toolResultTruncateChars: 2000,
	filterBatchSize: 20,
};

/** 一个工具调用+结果对 */
export interface ToolPair {
	/** 工具调用 ID */
	toolCallId: string;
	/** 工具名称 */
	toolName: string;
	/** 工具参数摘要 */
	argsSummary: string;
	/** 工具结果文本 */
	resultText: string;
	/** 在原始消息列表中的位置（用于排序） */
	messageIndex: number;
	/** 参数截断之前提取的原始路径（仅 read 工具且 arguments.path 为非空字符串；其他工具 undefined）——保护文档排除依据（任务 2.1；argsSummary 是截断后序列化串，不能作路径来源） */
	readPath?: string;
}

/** collectToolPairs 的返回：工具对数组 + 附带排除计数（数组实例属性形态，
 *  保持数组下标/长度语义不变以兼容既有消费者与 vi.mock 裸数组——
 *  mock 未挂属性时消费侧以 undefined 兜底）。 */
export interface CollectToolPairsResult extends Array<ToolPair> {
	/** 本次被 isConstitutionalDocPath 排除出判定批次的保护文档读取调用对数 */
	excludedProtectedDocCount?: number;
}

/** 工具去留判断结果 */
export interface ToolVerdict {
	toolCallId: string;
	keep: boolean;
	reason: string;
}

/** LLM caller 函数签名 */
export type LLMCaller = (
	system: string,
	user: string,
	signal?: AbortSignal,
) => Promise<string>;

/** 消息内容块联合类型 */
export type ContentBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name?: string; arguments?: unknown }
	| { type: string; [key: string]: unknown };

/** SessionBeforeCompactEvent.preparation 的实际结构（SDK 类型不完整，补充定义） */
export interface PreparationData {
	messagesToSummarize: AgentMessage[];
	previousSummary?: string;
	firstKeptEntryId: string;
	tokensBefore: number;
}

/** 命名常量 */
export const MIN_TAIL_TEXT_LENGTH = 100;
export const LOG_PREVIEW_LENGTH = 100;
export const PREVIEW_LENGTH = 300;

/** 切点来源（1.6 details.cutPointSource）：retention-window=保留窗口内有保留工具 / last-user=最后 user 消息 / slice-head=切片首 entry 兜底；retention=旧口径（保留集非空取整段最早保留工具），8.2 起新代码不再产生，枚举保留供旧 compaction 条目对账 */
export type CutPointSource = "retention" | "last-user" | "slice-head" | "retention-window";

/** CompactionResult.details 形状（意图独立存放 + 切点来源 + 保留/淘汰幸存者清单） */
export interface SmartCompactDetails {
	/** 本次压缩的意图（截断后的最终文本；跨压缩凝结基线/透传源） */
	intent: string;
	/** keep 幸存者数（恒等式 keptTools === retainedToolCallIds.length） */
	keptTools: number;
	totalTools: number;
	/** 切点来源 */
	cutPointSource: CutPointSource;
	/** keep 幸存者 toolCallId 清单 */
	retainedToolCallIds: string[];
	/** drop 幸存者 toolCallId 清单 */
	droppedToolCallIds: string[];
	/** 本次被排除的保护文档读取调用对数（任务 2.2，供冒烟与 verify 对账） */
	excludedProtectedDocCount: number;
}
