/**
 * 旧条目兼容恢复（design D2）：extractIntentFromLegacySummary 单元测试。
 *
 * 与 intent-extractor.passthrough.test.ts（透传分支 handler 级）按主题分文件。
 *
 * 覆盖：
 * - 单份 / 多份累积清单形态：首个 "## Files Tracked" 行首截断、其后全部舍弃
 * - 行中字样不误切（仅行首标记行生效）
 * - 无标题行的旧条目（清单为空形态）：历代过渡语按冻结起始标记剥离
 * - 两标记全不命中：返回原文并 console.warn 留痕（规格：旧条目标记全不命中）
 */
import { describe, it, expect, vi } from "vitest";
import { extractIntentFromLegacySummary } from "../intent-extractor.js";
import { TAIL_TRANSITION_TEXT } from "../prompts.js";

// ── 旧条目兼容恢复：首个标记行处截断、其后全部舍弃 ──

describe("extractIntentFromLegacySummary — 旧条目兼容恢复（D2）", () => {
	it("单份清单形态：返回首个标题行之前的意图，尾部空行归零", () => {
		const legacy = "会话意图文本。\n\n## Files Tracked\n- a.ts\n- b.ts\n\n" + TAIL_TRANSITION_TEXT;
		expect(extractIntentFromLegacySummary(legacy)).toBe("会话意图文本。");
	});

	it("多份累积形态（24 份清单与过渡语，历史风暴产物）：首个标题之后全部舍弃", () => {
		const intent = "风暴前的意图。";
		const block = "## Files Tracked\n- x.ts\n\n" + TAIL_TRANSITION_TEXT + "\n\n";
		const legacy = intent + "\n" + block.repeat(24);
		expect(extractIntentFromLegacySummary(legacy)).toBe(intent);
	});

	it("标记出现在行中不误切（仅行首标题行生效）", () => {
		const legacy = "意图正文提到 ## Files Tracked 字样但不在行首。\n\n## Files Tracked\n- a.ts";
		expect(extractIntentFromLegacySummary(legacy)).toBe("意图正文提到 ## Files Tracked 字样但不在行首。");
	});

	it("无标题行但有残余过渡语：剥过渡语", () => {
		const legacy = "意图文本。\n\n" + TAIL_TRANSITION_TEXT;
		expect(extractIntentFromLegacySummary(legacy)).toBe("意图文本。");
	});

	it("两标记全不命中：返回原文并 console.warn 留痕（规格：旧条目标记全不命中）", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(extractIntentFromLegacySummary("纯意图文本。")).toBe("纯意图文本。");
		expect(warn).toHaveBeenCalledTimes(1); // 不超限也留痕：标记全不命中 = 恢复降级，须可观测
		warn.mockRestore();
	});

	// 历代过渡语文案冻结样本（取自 git 历史 prompts.ts）——兼容路径的真实输入形态。
	// 不用现行 TAIL_TRANSITION_TEXT 构造：旧条目由本 change 之前的代码产出，文案是旧版。
	const LEGACY_TAIL_2026_12_01 =
		"以下是最新的 message：\n上方为会话全局摘要（凝结自此前全部历史），下方为压缩后保留的最近原始消息；两者冲突时，以原始消息为准。";
	const LEGACY_TAIL_2026_12_18 =
		"以下是最新的 message：\n上方为会话全局摘要（凝结自此前全部历史），下方为压缩后保留的最近原始消息；两者冲突时，以原始消息为准。本会话此前读过/改过哪些文件未记录在摘要中；需要时用会话分析工具查——改过的用 `takeover`，读过的用 `entries` 配 `toolName: read`。";

	it.each([
		["2026-12-01 版（全局摘要口径）", LEGACY_TAIL_2026_12_01],
		["2026-12-18 中间版", LEGACY_TAIL_2026_12_18],
	])("无标题行的旧条目（清单为空形态）：旧版过渡语 %s 按起始标记剥离", (_label, legacyTail) => {
		// 旧组装序：意图 → 清单（非空才有标题）→ 过渡语；清单为空时过渡语直接跟在意图后
		const legacy = "意图文本。\n\n" + legacyTail;
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(extractIntentFromLegacySummary(legacy)).toBe("意图文本。");
		expect(warn).not.toHaveBeenCalled(); // 命中标记不算降级
		warn.mockRestore();
	});
});
