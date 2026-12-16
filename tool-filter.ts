/**
 * Phase 2: 工具去留过滤器
 *
 * 收集消息中所有 toolCall+toolResult 对，基于意图判断哪些需要保留。
 */

import type { SmartCompactConfig, ToolPair, ToolVerdict, LLMCaller, ContentBlock, SessionEntry } from "./types.js";
import { PREVIEW_LENGTH } from "./types.js";
import { FILTER_SYSTEM_PROMPT, FILTER_USER_PROMPT } from "./prompts.js";

/**
 * 从切片 entries 中收集所有 toolCall+toolResult 对
 */
export function collectToolPairs(
	entries: SessionEntry[],
	config: SmartCompactConfig,
): ToolPair[] {
	const pairs: ToolPair[] = [];
	const toolCallMap = new Map<string, { name: string; args: string; index: number }>();

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const msg = entry.message;

		// 收集 assistant 消息中的 toolCall
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content as ContentBlock[]) {
				// pi session entry 的 toolCall 块用 id（pi-ai ToolCall）；toolCallId 只出现在 toolResult 消息上。
				// 2026-12-01 冒烟实测：此处曾误写 toolCallId → 配对全失 → Phase 2 空转（单测 mock 跟着类型一起错，未拦截）。
				if (block.type === "toolCall" && "id" in block) {
					const tb = block as { type: "toolCall"; id: string; name?: string; arguments?: unknown };
					const argsStr = typeof tb.arguments === "string"
						? tb.arguments
						: JSON.stringify(tb.arguments ?? {});
					const truncated = argsStr.length > config.toolCallTruncateChars
						? argsStr.slice(0, config.toolCallTruncateChars) + "...[truncated]"
						: argsStr;

					toolCallMap.set(tb.id, {
						name: tb.name ?? "unknown",
						args: truncated,
						index: i,
					});
				}
			}
		}

		// 收集 toolResult
		if (msg.role === "toolResult") {
			const toolCallId = (msg as { toolCallId?: string }).toolCallId;
			if (!toolCallId) continue;

			const call = toolCallMap.get(toolCallId);
			if (!call) continue;

			const resultText = extractToolResultText(msg, config);
			pairs.push({
				toolCallId,
				toolName: call.name,
				argsSummary: call.args,
				resultText,
				messageIndex: call.index,
			});
		}
	}

	return pairs;
}

/**
 * 提取 toolResult 的文本内容
 */
function extractToolResultText(message: { content?: unknown }, config: SmartCompactConfig): string {
	const content = (message as { content?: unknown }).content;
	let text = "";

	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		const texts: string[] = [];
		for (const block of content as ContentBlock[]) {
			if (block.type === "text" && "text" in block) {
				texts.push((block as { type: "text"; text: string }).text);
			}
		}
		text = texts.join("\n");
	}

	// 截断过长的结果
	if (text.length > config.toolResultTruncateChars) {
		text = text.slice(0, config.toolResultTruncateChars) + "...[truncated]";
	}

	return text;
}

/**
 * 格式化工具列表用于 prompt
 */
export function formatToolList(pairs: ToolPair[]): string {
	return pairs.map((p, i) =>
		`[${i}] id=${p.toolCallId} tool=${p.toolName}\n  args: ${p.argsSummary}\n  result (preview): ${previewResult(p.resultText)}`
	).join("\n\n");
}

function previewResult(text: string): string {
	if (text.length <= PREVIEW_LENGTH) return text;
	return text.slice(0, PREVIEW_LENGTH) + "...";
}

/**
 * 解析 LLM 返回的 JSON verdict 数组
 */
export function parseVerdicts(raw: string): ToolVerdict[] {
	// 尝试提取 JSON（支持 markdown code block 和裸 JSON）
	let jsonStr = raw.trim();

	// 去掉 markdown code fence
	const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
	if (fenceMatch) {
		jsonStr = fenceMatch[1].trim();
	}

	try {
		const parsed = JSON.parse(jsonStr);
		if (!Array.isArray(parsed)) return [];
		return parsed.map((v: Record<string, unknown>) => ({
			toolCallId: String(v["toolCallId"] ?? ""),
			keep: v["keep"] !== false,
			reason: String(v["reason"] ?? ""),
		}));
	} catch {
		// 解析失败 → 返回空数组（零有效 verdict，由 filterBatch 触发重试/整体回退，design D3）
		return [];
	}
}

/**
 * 单批次判定（design D3 失败模式）：
 * 「非空输入却零有效 verdict」（LLM 返回垃圾）→ 原样重试一次（同输入重发，不改 prompt——
 * 垃圾多为偶发截断/格式漂移，重试性价比最高）；
 * 二次仍空 → console.error 带批次上下文（批号/工具数/模型）后 throw，
 * 交 handler 既有顶层 catch（console.error + return {}）→ pi 内置压缩接管本次压缩。
 */
async function filterBatch(
	batch: ToolPair[],
	intent: string,
	config: SmartCompactConfig,
	callLLM: LLMCaller,
	signal: AbortSignal | undefined,
	batchIndex: number,
): Promise<ToolVerdict[]> {
	// 模板填充一律函数式替换（同 intent-extractor.ts）：replacement 来自 LLM 抽取的 intent 与工具参数/结果预览，
	// 字符串 replacement 会解释替换记号（$$ / $& / $` / $'），按字面量进入 prompt 才安全。
	const userPrompt = FILTER_USER_PROMPT
		.replace("{intent}", () => intent)
		.replace("{toolList}", () => formatToolList(batch));
	const idMap = new Map(batch.map((p, idx) => [String(idx), p.toolCallId]));

	const call = () => callLLM(FILTER_SYSTEM_PROMPT, userPrompt, signal);

	let raw = await call();
	let verdicts = parseVerdicts(raw);
	if (verdicts.length === 0) {
		// 非空输入却零有效 verdict → 原样重试一次（D3 步骤 ①）
		raw = await call();
		verdicts = parseVerdicts(raw);
		if (verdicts.length === 0) {
			// 二次仍空 → 整体压缩失败（D3 步骤 ②）：留痕后 throw，交 handler 顶层 catch 回退内置压缩
			const model = config.filterModel || "(session 默认模型)";
			console.error(
				`[smart-compact] Phase 2 判定批次 #${batchIndex} 二次零有效 verdict（工具数=${batch.length}，模型=${model}），整体回退 pi 内置压缩`,
			);
			throw new Error(
				`Phase 2 判定批次 #${batchIndex} 二次零有效 verdict（工具数=${batch.length}）`,
			);
		}
	}

	// 将本地索引映射回原始 toolCallId
	const mapped: ToolVerdict[] = verdicts.map((v) => ({
		...v,
		toolCallId: idMap.get(v.toolCallId) ?? v.toolCallId,
	}));

	// LLM 正常返回但漏报个别 toolCallId → 保守保留（D3 收窄后的兑底分支：
	// 批次已有有效 verdict 说明判定大体成功，个别遗漏全删不合适；
	// 「整批零 verdict」已在上方 throw，不再进入此分支）
	for (const p of batch) {
		if (!mapped.some((v) => v.toolCallId === p.toolCallId)) {
			mapped.push({
				toolCallId: p.toolCallId,
				keep: true,
				reason: "LLM 未返回判断，保守保留",
			});
		}
	}
	return mapped;
}

/**
 * 批量判断工具去留
 */
export async function filterTools(
	pairs: ToolPair[],
	intent: string,
	config: SmartCompactConfig,
	callLLM: LLMCaller,
	signal?: AbortSignal,
): Promise<ToolVerdict[]> {
	if (pairs.length === 0) return [];

	const allVerdicts: ToolVerdict[] = [];
	const batchSize = config.filterBatchSize;
	let batchIndex = 0;

	for (let i = 0; i < pairs.length; i += batchSize) {
		const batch = pairs.slice(i, i + batchSize);
		allVerdicts.push(
			...(await filterBatch(batch, intent, config, callLLM, signal, batchIndex)),
		);
		batchIndex++;
	}

	return allVerdicts;
}
