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
import { extractNonToolText, summarizeIntent } from "./intent-extractor.js";
import { collectToolPairs, filterTools } from "./tool-filter.js";
import { sliceAfterLatestCompaction } from "./slice.js";
import { computeInheritedFileLists, readInheritedFileLists } from "./file-inheritance.js";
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
import type { PreparationData, SessionEntry, SmartCompactDetails } from "./types.js";
import { deriveCutPoint, extractFileOps } from "./file-ops.js";
import { LOG_PREVIEW_LENGTH } from "./types.js";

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
	pi.registerCommand("smart-compact-config", {
		description: "查看/修改 smart-compact 配置（on|off）",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const arg = args.trim().toLowerCase();
			if (arg === "auto" || arg === "on" || arg === "true" || arg === "enable") {
				setSmartCompactConfig({ enabled: true });
				ctx.ui.notify("smart-compact 自动接管已开启", "info");
			} else if (arg === "manual" || arg === "off" || arg === "false" || arg === "disable") {
				setSmartCompactConfig({ enabled: false });
				ctx.ui.notify("smart-compact 自动接管已关闭（仅手动 /smart-compact 触发）", "info");
			} else {
				const config = getSmartCompactConfig();
				const status = config.enabled ? "✅ 自动接管已开启" : "❌ 自动接管已关闭（仅手动 /smart-compact 触发）";
				ctx.ui.notify(`${status}\n\n用法:\n  /smart-compact-config on   — 开启自动接管\n  /smart-compact-config off  — 关闭自动接管（仅手动 /smart-compact 触发）\n  （兼容旧词：auto ≡ on，manual ≡ off）`, "info");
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
		// 切片已定位的上次 compaction entry：凝结输入（summary 顶层字段）+ D5 双字段继承源
		const prevCompaction = getLatestCompactionEntry(branchEntries);
		const previousSummary: string | undefined = prevCompaction?.summary;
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
				intent = previousSummary ?? "(无上下文)";
			} else {
				intent = await summarizeIntent(nonToolText, previousSummary, callLLM, signal);
			}
			console.log(`[smart-compact] 意图: ${intent.slice(0, LOG_PREVIEW_LENGTH)}...`);

			// Phase 2: 工具去留判断（D4：提取阶段过滤淘汰集合，fail-open）
			console.log("[smart-compact] Phase 2: 工具去留...");
			const manifestSessionId = resolveManifestSessionId(ctx);
			const evictedToolCallIds = loadEvictedToolCallIds(manifestSessionId);
			const toolPairs = collectToolPairs(slicedEntries, config).filter(
				(p) => !evictedToolCallIds.has(p.toolCallId),
			);
			console.log(`[smart-compact] 收集到 ${toolPairs.length} 个工具调用`);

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

			// readFiles / modifiedFiles 双字段继承接管（D5）：继承段取自切片已定位的上次
			// compaction entry，本次 fileOps 由 extractFileOps 遍历全切片自算（不再读
			// prep.fileOps）——分区语义对齐内置 computeFileLists（被改过的文件只进
			// modifiedFiles），继承段在前、去重、不排序（保留激活序）
			const inheritedFiles = readInheritedFileLists(prevCompaction);
			const mergedFiles = computeInheritedFileLists(inheritedFiles, extractFileOps(slicedEntries));
			const readFiles = mergedFiles.readFiles;
			const modifiedFiles = mergedFiles.modifiedFiles;

			// D4：保留集 ∪= 写回 manifest.retentionReset（fail-open，读/写失败仅 warn 不阻断）
			mergeRetentionReset(manifestSessionId, keptPairs.map((p) => p.toolCallId));

			// summary = 意图总结 + Files Tracked + 过渡语（D1：保留集不再内联进 summary）
			let summary = intent;
			if (readFiles.length > 0 || modifiedFiles.length > 0) {
				summary += "\n\n## Files Tracked\n";
				if (readFiles.length > 0) summary += `Read: ${readFiles.join(", ")}\n`;
				if (modifiedFiles.length > 0) summary += `Modified: ${modifiedFiles.join(", ")}\n`;
			}

			// 末尾固定过渡语（D1 决定 #5）：上为全局摘要、下为最近原始消息
			summary += `\n\n${TAIL_TRANSITION_TEXT}`;

			console.log("[smart-compact] 完成");

			const details: SmartCompactDetails = {
				readFiles, modifiedFiles,
				keptTools: retainedToolCallIds.length,
				totalTools: toolPairs.length,
				cutPointSource,
				retainedToolCallIds, droppedToolCallIds,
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
