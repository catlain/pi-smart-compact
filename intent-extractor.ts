/**
 * Phase 1: 意图提取器
 *
 * 从消息列表中提取用户+AI 的非工具文本，调用 LLM 生成意图总结。
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { estimateTokens } from "@pi-atelier/shared-utils";
import type { SmartCompactConfig, LLMCaller, ContentBlock, SessionEntry } from "./types.js";
import { INTENT_SYSTEM_PROMPT, INTENT_USER_PROMPT, INTENT_SUMMARY_TOKEN_LIMIT, TAIL_TRANSITION_TEXT } from "./prompts.js";

/**
 * 从切片 entries 中提取非工具文本（user 的纯文本 + assistant 的非 toolCall/thinking 文本）
 */
export function extractNonToolText(
	entries: SessionEntry[],
	config: SmartCompactConfig,
): string {
	const parts: string[] = [];

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const text = extractTextFromContent(msg.content);
			if (text) parts.push(`[用户]: ${text}`);
		} else if (msg.role === "assistant") {
			const text = extractAssistantText(msg, config);
			if (text) parts.push(`[AI]: ${text}`);
		}
		// toolResult、bashExecution 等角色跳过
	}

	return parts.join("\n\n");
}

/**
 * 从 assistant 消息中提取非工具文本（跳过 thinking 块和 toolCall 块）
 */
function extractAssistantText(
	msg: AssistantMessage,
	config: SmartCompactConfig,
): string {
	if (!Array.isArray(msg.content)) {
		if (typeof msg.content === "string") return msg.content;
		return "";
	}

	const texts: string[] = [];
	for (const block of msg.content as ContentBlock[]) {
		if (block.type === "text" && "text" in block) {
			texts.push((block as { type: "text"; text: string }).text);
		}
		// 跳过 thinking、toolCall、toolResult 等块
	}

	return texts.join("\n");
}

/**
 * 从 content 中提取纯文本
 */
function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";

	const texts: string[] = [];
	for (const block of content as ContentBlock[]) {
		if (block.type === "text" && "text" in block) {
			texts.push((block as { type: "text"; text: string }).text);
		}
	}
	return texts.join("\n");
}

/**
 * 生成后截断兜底（design D2「超限由 prompt 约束 + 生成后估算截断兜底」）。
 *
 * 估算口径：复用 shared-utils 全生态统一 token 估算器 estimateTokens
 * （4 字符 ≈ 1 token，向上取整），不另起字符数粗估。
 * 截断策略：优先在句/段边界（句末标点/换行）截断，预算内无边界时硬截断兜底；
 * 发生截断时 console.warn 留痕。
 */
export function truncateSummary(text: string): { summary: string; truncated: boolean } {
	if (estimateTokens(text) <= INTENT_SUMMARY_TOKEN_LIMIT) {
		return { summary: text, truncated: false };
	}
	// 字符预算换算：estimateTokens = ceil(chars / 4)，chars ≤ limit*4 时 tokens ≤ limit
	const maxChars = INTENT_SUMMARY_TOKEN_LIMIT * 4;
	const head = text.slice(0, maxChars);
	// 预算内最后一个句末标点（中英文）或换行，取不到则硬截断
	const boundary = Math.max(
		head.lastIndexOf("\n"),
		head.lastIndexOf("。"),
		head.lastIndexOf("."),
		head.lastIndexOf("！"),
		head.lastIndexOf("!"),
		head.lastIndexOf("？"),
		head.lastIndexOf("?"),
	);
	const cut = boundary >= 0 ? boundary + 1 : maxChars;
	console.warn(
		`[smart-compact] 意图总结超限（估算 ${estimateTokens(text)} tokens > 上限 ${INTENT_SUMMARY_TOKEN_LIMIT}），已截断至 ${estimateTokens(text.slice(0, cut))} tokens`,
	);
	return { summary: text.slice(0, cut), truncated: true };
}

/**
 * 调用 LLM 生成意图总结（生成后按 INTENT_SUMMARY_TOKEN_LIMIT 估算截断兜底）
 */
export async function summarizeIntent(
	conversation: string,
	previousSummary: string | undefined,
	callLLM: LLMCaller,
	signal?: AbortSignal,
): Promise<string> {
	// 模板填充一律函数式替换：replacement 来自上一轮 LLM 摘要与会话文本，须按字面量进入 prompt。
	// 字符串 replacement 会解释替换记号（$$ / $& / $` / $'），含 $'\r' 等 bash 写法时模板其余部分被注入填充位置。
	const userPrompt = INTENT_USER_PROMPT
		.replace("{previousSummary}", () => previousSummary ?? "(无)")
		.replace("{conversation}", () => conversation)
		.replace("{tokenLimit}", () => String(INTENT_SUMMARY_TOKEN_LIMIT));

	const result = await callLLM(INTENT_SYSTEM_PROMPT, userPrompt, signal);
	return truncateSummary(result.trim()).summary;
}

/**
 * 从旧形态 summary 恢复意图（透传分支兼容：上次 compaction entry 无 details.intent 时）。
 *
 * 旧形态 summary = 意图 + `## Files Tracked` 清单 + 过渡语；本函数在首个
 * `## Files Tracked` 标题行处截断、其后全部舍弃，再剥残余过渡语
 * （TAIL_TRANSITION_TEXT 常量单源引用，不复制文案）。
 * 两类标记（标题行 / 过渡语）全不命中时返回原文（更老形态，交由调用方整体过截断）。
 */
export function extractIntentFromLegacySummary(summary: string): string {
	// 逐行找首个标题行（行首匹配，行中字符串不误切），取该行起点为截断点
	let cut = -1;
	let pos = 0;
	for (const line of summary.split("\n")) {
		if (line.startsWith("## Files Tracked")) {
			cut = pos;
			break;
		}
		pos += line.length + 1;
	}
	if (cut < 0) {
		// 标题未命中——尝试剥残余过渡语
		const tIdx = summary.indexOf(TAIL_TRANSITION_TEXT);
		if (tIdx < 0) return summary; // 标记全不命中，返回原文
		return summary.slice(0, tIdx).trimEnd();
	}
	const head = summary.slice(0, cut);
	// 剥残余过渡语（防御：正常形态过渡语在标题之后，已随截断舍弃）
	const tIdx = head.indexOf(TAIL_TRANSITION_TEXT);
	return (tIdx >= 0 ? head.slice(0, tIdx) : head).trimEnd();
}
