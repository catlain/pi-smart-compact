/**
 * smart-compact v2 — 两阶段增强压缩
 *
 * Phase 1: 提取用户+AI 非工具文本 → LLM 生成意图总结
 * Phase 2: 基于意图判断每个工具调用去留 → 删掉不需要的
 * 压缩结果 = 意图总结 + 保留的工具结果原文
 */
import type {
	CompactionResult,
	SessionBeforeCompactEvent,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";
import { extractNonToolText, summarizeIntent, truncateSummary, extractIntentFromLegacySummary } from "./intent-extractor.js";
import { collectToolPairs, filterTools } from "./tool-filter.js";
import { sliceAfterLatestCompaction } from "./slice.js";
import {
	resolveManifestSessionId,
	loadEvictedToolCallIds,
	mergeRetentionReset,
} from "./manifest.js";
import { TAIL_TRANSITION_TEXT } from "./prompts.js";
import {
	getSmartCompactConfig,
	setSmartCompactConfig,
	migrateLegacyConfig,
} from "./config.js";
import { createLLMCaller } from "@pi-atelier/shared-utils/llm";
import { estimateTokens } from "@pi-atelier/shared-utils";
import type { PreparationData, SessionEntry, SmartCompactConfig, SmartCompactDetails } from "./types.js";
import { deriveCutPoint } from "./file-ops.js";
import { LOG_PREVIEW_LENGTH } from "./types.js";

/** 从 compaction entry 的 details 读 intent 字段（意图独立存放；脏类型/空串 → undefined） */
function readDetailsIntent(entry?: { details?: unknown } | null): string | undefined {
	const intent = (entry?.details as Record<string, unknown> | undefined)?.intent;
	return typeof intent === "string" && intent.length > 0 ? intent : undefined;
}

export default async function (pi: ExtensionAPI) {
	let forceRun = false;

	// 启动时一次性迁移旧配置文件 → settings.json
	migrateLegacyConfig();

	// ─── /smart-compact 命令 ───
	pi.registerCommand("smart-compact", {
		description: "两阶段增强压缩：意图总结 + 工具去留",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			forceRun = true;
			console.log("[smart-compact] 触发增强压缩...");
			if (typeof ctx.compact === 'function') {
				ctx.compact();
			} else {
				forceRun = false;
				console.error("[smart-compact] ctx.compact() 不可用，请使用 pi 内置 /compact");
			}
		},
	});

	// ─── /smart-compact-config 命令 ───
	// 键 intent-tokens ↔ 配置字段 intentSummaryMaxTokens（意图总结 token 上限，有效区间 [200, 8000]，仅命令层校验）
	pi.registerCommand("smart-compact-config", {
		description: "查看/修改 smart-compact 配置（on|off|intent-tokens <N>）",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const usage = (config: SmartCompactConfig) =>
				`当前状态: ${config.enabled ? "✅ 自动接管已开启" : "❌ 自动接管已关闭（仅手动 /smart-compact 触发）"}\n意图总结 token 上限 intentSummaryMaxTokens = ${config.intentSummaryMaxTokens}\n\n用法:\n  /smart-compact-config on                    — 开启自动接管\n  /smart-compact-config off                   — 关闭自动接管（仅手动 /smart-compact 触发）\n  /smart-compact-config intent-tokens <N>     — 设置意图总结 token 上限（[200, 8000] 内的正整数，下一次压缩即生效）\n  （兼容旧词：auto ≡ on，manual ≡ off）`;
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			if (tokens.length === 0) {
				// 无参：显示 enabled 状态 + intentSummaryMaxTokens 当前值 + 可设项清单
				ctx.ui.notify(usage(getSmartCompactConfig()), "info");
				return;
			}
			if (tokens.length === 1) {
				// 单 token：落既有开关词表（向后兼容不变）
				const arg = tokens[0].toLowerCase();
				if (arg === "auto" || arg === "on" || arg === "true" || arg === "enable") {
					try {
						setSmartCompactConfig({ enabled: true });
						ctx.ui.notify("smart-compact 自动接管已开启", "info");
					} catch (err) {
						const reason = err instanceof Error ? err.message : String(err);
						ctx.ui.notify(`❌ ${reason}`, "error");
					}
				} else if (arg === "manual" || arg === "off" || arg === "false" || arg === "disable") {
					try {
						setSmartCompactConfig({ enabled: false });
						ctx.ui.notify("smart-compact 自动接管已关闭（仅手动 /smart-compact 触发）", "info");
					} catch (err) {
						const reason = err instanceof Error ? err.message : String(err);
						ctx.ui.notify(`❌ ${reason}`, "error");
					}
				} else {
					// 未命中词表的单 token（含裸 intent-tokens 缺值）→ 报错并输出用法
					ctx.ui.notify(`❌ 无法识别的参数: ${tokens[0]}\n\n${usage(getSmartCompactConfig())}`, "error");
				}
				return;
			}
			// 恰好两 token 且首 token 为 intent-tokens 才走设置；token 总数 ≠ 2（如 intent-tokens 后多传参数）与其余未知键报错并输出用法
			if (tokens[0].toLowerCase() !== "intent-tokens" || tokens.length !== 2) {
				ctx.ui.notify(`❌ 无法识别的参数: ${tokens.join(" ")}\n\n${usage(getSmartCompactConfig())}`, "error");
				return;
			}
			// 数值校验：只接受纯十进制整数字面量（^\d+$，拒绝 1e3 / +1500 / 0x10 / 1500.0 等形态），区间 [200, 8000]
			const n = Number(tokens[1]);
			if (!/^\d+$/.test(tokens[1]) || !Number.isSafeInteger(n) || n < 200 || n > 8000) {
				ctx.ui.notify(`❌ intent-tokens 需为 [200, 8000] 内的正整数，收到: ${tokens[1]}`, "error");
				return;
			}
			try {
				setSmartCompactConfig({ intentSummaryMaxTokens: n });
				ctx.ui.notify(`✅ intentSummaryMaxTokens 已设为 ${n}，下一次压缩即生效，无需 /reload`, "info");
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`❌ ${reason}`, "error");
			}
		},
	});

	// ─── 核心事件处理器 ───
	pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
		const config = getSmartCompactConfig();

		if (!config.enabled && !forceRun) {
			console.log("[smart-compact] 已禁用，使用 pi 内置 compaction");
			return {};
		}
		forceRun = false;

		const { preparation, signal } = event;
		const prep = preparation as unknown as PreparationData;

		// Phase 1/2 共用输入：上次 compaction entry 之后到分支结尾的全部 entries（D1/D2 切片）
		const branchEntries = (event.branchEntries ?? []) as SessionEntry[];
		const slicedEntries = sliceAfterLatestCompaction(branchEntries);
		// 切片已定位的上次 compaction entry：基线意图来源（details.intent 优先，旧 entry 从 summary 兼容恢复）
		const prevCompaction = getLatestCompactionEntry(branchEntries);
		const previousSummary: string | undefined = prevCompaction?.summary;
		// 基线意图（意图独立存放）：上次 entry 有 details.intent 直接取；旧 entry 无该字段时
		// 经兼容函数从 summary 恢复（剥清单与过渡语）——不把整份 summary 传进凝结/透传
		const prevIntent = readDetailsIntent(prevCompaction);
		const recoveredIntent = previousSummary !== undefined ? extractIntentFromLegacySummary(previousSummary) : undefined;
		const baselineIntent = prevIntent ?? (recoveredIntent && recoveredIntent.length > 0 ? recoveredIntent : undefined);
		// 切点 firstKeptEntryId 不再读 prep（D1 三分支）——Phase 3 按保留集/user 兜底/首 entry 自推
		const tokensBefore: number = prep.tokensBefore ?? 0;

		if (slicedEntries.length === 0) {
			console.log("[smart-compact] 没有需要摘要的消息，跳过");
			return {};
		}

		console.log(`[smart-compact] 接管: ${slicedEntries.length} 条 entries`);

		try {
			const callLLM = createLLMCaller(ctx, config.intentModel, { label: "[smart-compact]" });

			// ─── Phase 1: 意图总结 ───
			console.log("[smart-compact] Phase 1: 提取意图...");
			const nonToolText = extractNonToolText(slicedEntries, config);

			let intent: string;
			if (nonToolText.trim().length === 0) {
				// 透传分支：切片无文本 → 意图 = 基线意图（details.intent 或兼容恢复），过同一截断上限；
				// 不整体透传整份 summary（含清单/过渡语的老形态不原样续传）
				intent = baselineIntent !== undefined
					? truncateSummary(baselineIntent, config.intentSummaryMaxTokens).summary
					: "(无上下文)";
			} else {
				// 凝结分支：基线意图（非整份 summary）作为上一轮凝结输入传给 LLM
				intent = await summarizeIntent(nonToolText, baselineIntent, callLLM, signal, config.intentSummaryMaxTokens);
			}
			console.log(`[smart-compact] 意图: ${intent.slice(0, LOG_PREVIEW_LENGTH)}...`);

			// Phase 2: 工具去留判断（D4：提取阶段过滤淘汰集合，fail-open）
			console.log("[smart-compact] Phase 2: 工具去留...");
			const manifestSessionId = resolveManifestSessionId(ctx);
			const evictedToolCallIds = loadEvictedToolCallIds(manifestSessionId);
			const collected = collectToolPairs(slicedEntries, config);
			// 任务 2.2：保护文档排除数必须在 evicted 过滤之前从返回值取出
			// （filter 返回新数组会丢数组实例属性；vi.mock 裸数组 → undefined → ?? 0 兜底）
			const excludedProtectedDocCount = collected.excludedProtectedDocCount ?? 0;
			const toolPairs = collected.filter(
				(p) => !evictedToolCallIds.has(p.toolCallId),
			);
			console.log(`[smart-compact] 收集到 ${toolPairs.length} 个工具调用`);
			if (excludedProtectedDocCount > 0) {
				console.log(`[smart-compact] 排除 ${excludedProtectedDocCount} 个保护文档读取（不进判定批次）`);
			}

			let verdicts: Map<string, boolean>;
			if (toolPairs.length === 0) {
				verdicts = new Map();
			} else {
				const filterCallLLM = config.filterModel
					? createLLMCaller(ctx, config.filterModel, { label: "[smart-compact]" })
					: callLLM;
				const results = await filterTools(toolPairs, intent, config, filterCallLLM, signal);
				verdicts = new Map(results.map((v) => [v.toolCallId, v.keep]));
			}

			const keptPairs = toolPairs.filter((p) => verdicts.get(p.toolCallId) !== false);
			const keptCount = keptPairs.length;
			console.log(`[smart-compact] 保留 ${keptCount}/${toolPairs.length} 个工具结果`);

			// ─── Phase 3: 构建压缩结果 ───
			// D5：幸存者清单（keptTools === retainedToolCallIds.length 恒等）
			const retainedToolCallIds = keptPairs.map((p) => p.toolCallId);
			const droppedToolCallIds = toolPairs.filter((p) => verdicts.get(p.toolCallId) === false).map((p) => p.toolCallId);

			// 切点推导三分支（D1，不再读 prep.firstKeptEntryId）——规则见 file-ops.ts
			const { cutIndex, firstKeptEntryId, cutPointSource } = deriveCutPoint(slicedEntries, keptPairs);
			console.log(
				`[smart-compact] 切点: 切片 ${slicedEntries.length} 条 entries，切点下标 ${cutIndex}，被总结 ${cutIndex} 条 entry，约 ${estimateTokens(JSON.stringify(slicedEntries.slice(0, cutIndex)))} tokens`,
			);

			// D4：保留集 ∪= 写回 manifest.retentionReset（fail-open，读/写失败仅 warn 不阻断）
			mergeRetentionReset(manifestSessionId, keptPairs.map((p) => p.toolCallId));

			// summary = 意图 + 过渡语（意图独立存 details.intent；文件清单不再内联，
			// 跨压缩继承经基线意图完成）
			const summary = `${intent}\n\n${TAIL_TRANSITION_TEXT}`;

			console.log("[smart-compact] 完成");

			const details: SmartCompactDetails = {
				intent,
				keptTools: retainedToolCallIds.length,
				totalTools: toolPairs.length,
				cutPointSource,
				retainedToolCallIds, droppedToolCallIds,
				excludedProtectedDocCount,
			};
			const result: CompactionResult<SmartCompactDetails> = {
				summary, firstKeptEntryId, tokensBefore, details,
			};

			return { compaction: result };
		} catch (err) {
			console.error(`[smart-compact] 失败，回退 pi 内置: ${err}`);
			return {};
		}
	});
}
