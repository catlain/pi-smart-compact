/**
 * Phase 1: 意图提取器
 *
 * 从消息列表中提取用户+AI 的非工具文本，调用 LLM 生成意图总结。
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { estimateTokens } from "@pi-atelier/shared-utils";
import type { SmartCompactConfig, LLMCaller, ContentBlock, SessionEntry } from "./types.js";
import { INTENT_SYSTEM_PROMPT, INTENT_USER_PROMPT, INTENT_SUMMARY_TOKEN_LIMIT, LEGACY_TAIL_TRANSITION_PREFIX } from "./prompts.js";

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
 * （实现唯一归宿主 SDK，ADR-0098），不另起字符数粗估。
 * 截断算法（估算驱动，design D5）：初剪（LIMIT*4 仅作初剪，不按公式反算
 * 预算终稿——公式与估算口径耦合，CJK 加权口径下会放过超限产物）→ 段/句
 * 边界优先 → 估算校验循环（边界回退 / 无边界时 10% 渐进收紧）→ 循环出口
 * 即产物二次校验（est(前缀) ≤ LIMIT 才放行）。cut 严格单调递减、
 * est("")=0 ≤ LIMIT 保证终止。发生截断时 console.warn 留痕一次。
 */
export function truncateSummary(
	text: string,
	maxTokens: number = INTENT_SUMMARY_TOKEN_LIMIT,
): { summary: string; truncated: boolean } {
	if (estimateTokens(text) <= maxTokens) {
		return { summary: text, truncated: false };
	}
	// 初剪：全 ASCII 时 maxTokens*4 恰为上限预算，含 CJK 时偏大，仅作初剪
	let cut = Math.min(text.length, maxTokens * 4);
	// 边界优先：回退到初剪范围内最近的段/句边界（句末标点/换行）之后；无边界维持初剪点
	const boundary = findBoundaryBefore(text, cut - 1);
	if (boundary >= 0) cut = boundary + 1;
	// 估算校验循环：产物仍超限则回退到更早边界；无边界可用时 10% 渐进收紧
	while (estimateTokens(text.slice(0, cut)) > maxTokens) {
		// 产物末字符本身是边界时，回退搜索须越过它，保证 cut 严格递减（防死循环）
		const skip = isBoundaryChar(text[cut - 1]) ? 2 : 1;
		const earlier = findBoundaryBefore(text, cut - skip);
		cut = earlier >= 0 ? earlier + 1 : Math.floor(cut * 0.9);
	}
	// 截断产物二次校验：出口时 est(前缀) ≤ LIMIT 已由循环条件保证，估算值仅留痕
	const truncatedEstimate = estimateTokens(text.slice(0, cut));
	console.warn(
		`[smart-compact] 意图总结超限（估算 ${estimateTokens(text)} tokens > 上限 ${maxTokens}），已截断至 ${truncatedEstimate} tokens`,
	);
	return { summary: text.slice(0, cut), truncated: true };
}

/** 段/句边界字符集（沿用现行判定：换行 + 中英文句末标点，切点落在边界字符之后） */
const SUMMARY_BOUNDARY_CHARS = ["\n", "。", ".", "！", "!", "？", "?"];

function isBoundaryChar(ch: string): boolean {
	return SUMMARY_BOUNDARY_CHARS.includes(ch);
}

/** 在 [0, from] 范围内找最大的边界字符位置；无则 -1（from < 0 恒 -1，防 lastIndexOf 负索引按 0 处理误命中） */
function findBoundaryBefore(text: string, from: number): number {
	if (from < 0) return -1;
	let best = -1;
	for (const ch of SUMMARY_BOUNDARY_CHARS) {
		const idx = text.lastIndexOf(ch, from);
		if (idx > best) best = idx;
	}
	return best;
}

/**
 * 调用 LLM 生成意图总结（生成后按 maxTokens 估算截断兜底，上限经参数传入，默认 INTENT_SUMMARY_TOKEN_LIMIT）
 */
export async function summarizeIntent(
	conversation: string,
	previousSummary: string | undefined,
	callLLM: LLMCaller,
	signal?: AbortSignal,
	maxTokens: number = INTENT_SUMMARY_TOKEN_LIMIT,
): Promise<string> {
	// 模板填充一律函数式替换：replacement 来自上一轮 LLM 摘要与会话文本，须按字面量进入 prompt。
	// 字符串 replacement 会解释替换记号（$$ / $& / $` / $'），含 $'\r' 等 bash 写法时模板其余部分被注入填充位置。
	const userPrompt = INTENT_USER_PROMPT
		.replace("{previousSummary}", () => previousSummary ?? "(无)")
		.replace("{conversation}", () => conversation)
		.replace("{tokenLimit}", () => String(maxTokens));

	const result = await callLLM(INTENT_SYSTEM_PROMPT, userPrompt, signal);
	return truncateSummary(result.trim(), maxTokens).summary;
}

/**
 * 从旧形态 summary 恢复意图（透传分支兼容：上次 compaction entry 无 details.intent 时）。
 *
 * 旧形态 summary = 意图 + `## Files Tracked` 清单（清单非空才有标题）+ 过渡语；
 * 本函数在首个标记行处截断、其后全部舍弃——标记行 = 清单标题行，或清单为空时
 * 紧跟意图的过渡语起始行。过渡语按历代共用的起始标记行首匹配
 * （LEGACY_TAIL_TRANSITION_PREFIX 常量单源引用，冻结字面量：旧条目由本 change
 * 之前的代码产出，文案是旧版，拿现行 TAIL_TRANSITION_TEXT 去匹配恒失配）。
 * 两类标记全不命中时返回原文并 console.warn 留痕（更老形态，交由调用方整体过截断）。
 */
export function extractIntentFromLegacySummary(summary: string): string {
	// 逐行找首个标记行（行首匹配，行中字符串不误切），取该行起点为截断点：
	// 清单标题行，或清单为空时紧跟意图的过渡语起始行
	let cut = -1;
	let pos = 0;
	for (const line of summary.split("\n")) {
		if (line.startsWith("## Files Tracked") || line.startsWith(LEGACY_TAIL_TRANSITION_PREFIX)) {
			cut = pos;
			break;
		}
		pos += line.length + 1;
	}
	if (cut < 0) {
		// 标记全不命中：返回原文交调用方整体过截断，console.warn 留痕（恢复降级须可观测）
		console.warn("[smart-compact] 旧条目兼容恢复：标记全不命中，整体作为意图候选");
		return summary;
	}
	return summary.slice(0, cut).trimEnd();
}
