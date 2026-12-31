/**
 * Smart-Compact v2 prompt 模板
 */

// ─── Phase 1: 意图总结 ───

/**
 * Phase 1 意图总结输出 token 上限的默认值（默认 1000 tokens），
 * 经 SmartCompactConfig.intentSummaryMaxTokens 可配置（本常量即配置默认值单源）。
 * 双重约束，两处消费点须同步：作为 prompt 内的输出约束值填充（INTENT_USER_PROMPT 的 {tokenLimit}）+
 * summarizeIntent 生成后按本值估算截断兜底（intent-extractor.ts truncateSummary）。
 */
export const INTENT_SUMMARY_TOKEN_LIMIT = 1000;

/**
 * 保留窗口 token 预算（design D6）：切点搜索范围限于此窗口。
 * 取值锚定压缩阈值 200K 的四分之一，不做配置项。
 */
export const RETENTION_WINDOW_TOKENS = 50000;

/**
 * summary 末尾的固定过渡语（design D1 决定 #5）。
 * pi 在 compaction entry 正文后紧接着拼接尾巴消息，此段告知模型：
 * 上方为凝结摘要、下方为最近原始消息，冲突以原文为准；
 * 末句指引用会话分析工具查历史文件操作（动作名与 pi-session-analyzer 现有一致）。
 */
export const TAIL_TRANSITION_TEXT = `以下是最新的 message：
上方为此前历史的凝结摘要（以最近一段为重点），下方为压缩后保留的最近原始消息；两者冲突时，以原始消息为准。本会话此前读过/改过哪些文件未记录在摘要中；需要时用会话分析工具查——改过的用 \`takeover\`，读过的用 \`entries\` 配 \`toolName: read\`。`;

/**
 * 旧条目兼容用过渡语起始标记（冻结字面量，SHALL NOT 随现行过渡语文案改写）。
 * 历代过渡语（2026-12-01 全局摘要口径 / 2026-12-18 中间版 / 现行最近口径）均以同一首行起头。
 * 兼容路径只在上次 compaction entry 无 details.intent（本 change 之前的代码产出）时走到，
 * 旧条目的过渡语文案是旧版——拿现行 TAIL_TRANSITION_TEXT 去匹配恒失配，故按本起始标记剥离。
 */
export const LEGACY_TAIL_TRANSITION_PREFIX = "以下是最新的 message：";

export const INTENT_SYSTEM_PROMPT = `You are a conversation analyst. Your job is to condense the latest segment of a session between a user and an AI coding assistant into a structured summary: what the final segment is about — the current task, blockers just discovered, and the next step — with earlier history only as one-sentence background on how things got here, plus the latest state as of the end (what was just completed, what comes next).

Output format (markdown):

## Intent
1-3 sentences describing what the latest segment is about — the current task, blockers just discovered, and the next step — with earlier history only as one-sentence background.

## Key Decisions
Important decisions made so far (with reasons).

## Progress
- ✅ Done: what's already completed
- 🔄 In Progress: what's currently being worked on
- ⏳ Pending: what remains to be done
- The latest state at the end of the conversation MUST be reflected here.

## Critical Context
File paths, function names, error messages, or other details needed to continue the work.

Rules:
- Be specific: include actual file paths, function names, error messages
- Be concise: no filler, no repetition
- Focus on what matters for continuing the work
- Write in the same language as the user's messages`;

export const INTENT_USER_PROMPT = `Analyze the most recent segment of the session below and produce a condensed structured summary.

<previous-summary>
{previousSummary}
</previous-summary>

If a previous summary is provided above, your output is a CONDENSED REPLACEMENT of it — NOT an append: fold what it already covers into the sections above in condensed form; never copy it verbatim or repeat it as a separate block. If it is "(无)", there is no earlier compaction — ignore that section.

<conversation>
{conversation}
</conversation>

Keep the summary under {tokenLimit} tokens.`;

// ─── Phase 2: 工具去留判断 ───

export const FILTER_SYSTEM_PROMPT = `You are a context manager for an AI coding assistant. Given the current task intent and a list of tool invocations, decide which tool results should be KEPT (they contain information still needed) and which can be DISCARDED (they are no longer relevant).

Rules:
- KEEP only tools whose results are essential — losing them would make the current step impossible to continue (code being referenced right now, errors being debugged, content just written that still needs verification)
- DISCARD tools whose results were only needed for a completed step (e.g., a read that was already processed, a successful write, exploratory searches that led nowhere)
- DISCARD intermediate artifacts of investigation: diagnostic scripts, reads done merely to locate line numbers, test runs already verified
- Output valid JSON array only, no markdown fences`;

export const FILTER_USER_PROMPT = `Recent task intent:
{intent}

Tool invocations to judge:
{toolList}

Output a JSON array. Each element:
{"toolCallId": "<id>", "keep": true/false, "reason": "<brief reason>"}

Output the JSON array only:`;
