/**
 * Phase 2: 工具去留过滤器
 *
 * 收集消息中所有 toolCall+toolResult 对，基于意图判断哪些需要保留。
 */

import type { SmartCompactConfig, ToolPair, ToolVerdict, LLMCaller, ContentBlock, SessionEntry, CollectToolPairsResult } from "./types.js";
import { PREVIEW_LENGTH } from "./types.js";
import { FILTER_SYSTEM_PROMPT, FILTER_USER_PROMPT } from "./prompts.js";
import { isConstitutionalDocPath } from "@pi-atelier/shared-utils";

/**
 * 从切片 entries 中收集所有 toolCall+toolResult 对。
 *
 * 保护文档排除（任务 2.1）：read 调用的原始路径在参数截断之前提取（readPath），
 * 返回前按 isConstitutionalDocPath（shared-utils 单源，SHALL NOT 复制正则）整体滤掉命中的调用对——
 * 不进 LLM 判定、不进保留集、不参与切点推导；排除数以数组实例属性
 * excludedProtectedDocCount 附带返回（CollectToolPairsResult）。
 */
export function collectToolPairs(
	entries: SessionEntry[],
	config: SmartCompactConfig,
): CollectToolPairsResult {
	const pairs: ToolPair[] = [];
	const toolCallMap = new Map<string, { name: string; args: string; index: number; readPath?: string }>();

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
					// readPath 必须在 argsStr 序列化/截断之前从原始 arguments 提取：
					// argsSummary 是截断后的串，超长路径事后无法可靠还原（任务 2.1 硬约束）
					const readPath = extractReadPath(tb.name, tb.arguments);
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
						readPath,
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
				readPath: call.readPath,
			});
		}
	}

	// 保护文档排除（任务 2.1）：返回前整体滤掉，不进判定批次；
	// 排除数挂数组实例属性（CollectToolPairsResult），消费侧 ?? 0 兑底（vi.mock 裸数组场景）
	const judgable = pairs.filter((p) => !isConstitutionalDocPath(p.readPath));
	const result = judgable as CollectToolPairsResult;
	result.excludedProtectedDocCount = pairs.length - judgable.length;
	return result;
}

/**
 * 从 toolCall 原始 arguments 中提取 read 路径（任务 2.1）：
 * 仅 read 工具且 arguments.path 为非空字符串时有值，其他情况 undefined。
 * arguments 可为对象或 JSON 字符串（string → JSON.parse 尝试，失败即放弃）。
 */
function extractReadPath(toolName: string | undefined, args: unknown): string | undefined {
	if (toolName !== "read") return undefined;
	let obj: unknown = args;
	if (typeof obj === "string") {
		try {
			obj = JSON.parse(obj);
		} catch {
			return undefined;
		}
	}
	if (obj === null || typeof obj !== "object") return undefined;
	const path = (obj as { path?: unknown }).path;
	return typeof path === "string" && path.length > 0 ? path : undefined;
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
