import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { truncateSummary, summarizeIntent } from '../intent-extractor.js';
import { INTENT_SUMMARY_TOKEN_LIMIT as LIMIT } from '../prompts.js';

/**
 * 3.3a 生成后截断兜底（design D2 / spec R2③「summary 长度受上限约束」）
 * + cjk-aware-token-estimate D4 第 3 层（口径注入断言）：
 * vi.mock 注入两种估算口径（chars/4 与 CJK 加权）验证 truncateSummary
 * 的截断收敛逻辑——口径数值本身不是被测对象（真实宿主口径由
 * shared-utils / bundle 层测试承担），收敛行为才是。
 */

/** 可切换估算实现（vi.mock 工厂闭包引用；调用期才解引用，规避 hoist TDZ） */
let estimateImpl: (text: string) => number;

vi.mock("@pi-atelier/shared-utils", () => ({
	estimateTokens: (text: string) => estimateImpl(text),
}));

/** 口径①：宿主公开导出口径 ceil(len/4) */
const estCharsOver4 = (text: string) => Math.ceil(text.length / 4);

/** 口径②：CJK 加权（CJK 字符 17/20、其余 5/20，出口向上取整；纯中文 ≈ 0.85 token/字） */
const CJK_CHAR = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const estCjkWeighted = (text: string) => {
	let cjk = 0;
	for (const ch of text) {
		if (CJK_CHAR.test(ch)) cjk++;
	}
	return Math.ceil((17 * cjk + 5 * (text.length - cjk)) / 20);
};

/** 口径②下 est 恰为 LIMIT 的最小纯中文长度：17 × 1176 = 19992 → ceil(/20) = 1000 */
const CJK_LEN_AT_LIMIT = 1176;

const CALIBERS = [
	{ name: "chars/4 口径（宿主公开导出）", est: estCharsOver4 },
	{ name: "CJK 加权口径（17/20 与 5/20）", est: estCjkWeighted },
] as const;

describe.each(CALIBERS)("truncateSummary（生成后截断兜底）—— %s", ({ est }) => {
	beforeEach(() => {
		estimateImpl = est;
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("未超限原样返回（truncated=false、无 warn）", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// 两口径下均远低于上限（16 字符：chars/4 → 4 tokens；CJK 加权 → 14 tokens）
		const text = "这是一段普通长度的总结。不超上限。";
		const { summary, truncated } = truncateSummary(text);
		expect(truncated).toBe(false);
		expect(summary).toBe(text);
		expect(warn).not.toHaveBeenCalled();
	});

	it("恰好等于上限时原样返回（≤ 判定）", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		// 各口径分别构造 est 恰为 LIMIT 的边界文本：
		// chars/4 → ceil(4000/4) = 1000；CJK 加权 → ceil(17×1176/20) = 1000
		const text =
			est === estCharsOver4 ? "好".repeat(LIMIT * 4) : "好".repeat(CJK_LEN_AT_LIMIT);
		const { summary, truncated } = truncateSummary(text);
		expect(truncated).toBe(false);
		expect(summary).toBe(text);
	});

	it("超长输出被截断至上限内（按注入口径复核），并在句边界截断", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// 每句 100 字符（'很'×99 + '。'）共 50 句 = 5000 字符：
		// chars/4 口径 1250 tokens、CJK 加权口径 4250 tokens——两口径下均超限
		const sentence = `${"很".repeat(99)}。`;
		const text = sentence.repeat(50);
		const { summary, truncated } = truncateSummary(text);
		expect(truncated).toBe(true);
		// 二次校验：截断产物按注入口径估算 ≤ 上限（不按 LIMIT*4 公式反算放行）
		expect(est(summary)).toBeLessThanOrEqual(LIMIT);
		// 句边界截断：切点落在边界字符之后（产物以句号收尾）
		expect(summary.endsWith("。")).toBe(true);
		// 产物是原文前缀，且确实截掉了内容
		expect(text.startsWith(summary)).toBe(true);
		expect(summary.length).toBeLessThan(text.length);
		// 恰留痕一次
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain("[smart-compact]");
	});

	it("无任何边界字符时按 10% 渐进收紧收敛到上限内（含 CJK 加权口径下旧公式预算放过的场景）", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// 6000 汉字无句末标点/换行：chars/4 口径 1500 tokens、CJK 加权口径 5100 tokens。
		// 旧实现按 LIMIT*4 反算只截到 4000 字符即放行，产物在 CJK 加权口径下仍超限；
		// 本用例锁定修复行为：产物按注入口径必须收敛到上限内。
		const text = "很".repeat(6000);
		const { summary, truncated } = truncateSummary(text);
		expect(truncated).toBe(true);
		expect(est(summary)).toBeLessThanOrEqual(LIMIT);
		expect(text.startsWith(summary)).toBe(true);
		expect(summary.length).toBeLessThan(text.length);
		expect(warn).toHaveBeenCalledTimes(1);
	});
});

describe.each(CALIBERS)("summarizeIntent 生成后截断（R2③）—— %s", ({ est }) => {
	beforeEach(() => {
		estimateImpl = est;
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("LLM 返回超长输出时 summarizeIntent 返回截断后的 summary", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const raw = "很".repeat(6000);
		const callLLM = vi.fn().mockResolvedValue(raw);
		const result = await summarizeIntent("对话", undefined, callLLM as any);
		expect(est(result)).toBeLessThanOrEqual(LIMIT);
		expect(raw.startsWith(result)).toBe(true);
	});

	it("LLM 返回正常输出时原样返回（trim 后）", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const callLLM = vi.fn().mockResolvedValue("  正常总结。  ");
		const result = await summarizeIntent("对话", undefined, callLLM as any);
		expect(result).toBe("正常总结。");
	});
});

describe.each(CALIBERS)("配置后两处消费点同步变化（4.2：maxTokens=X）—— %s", ({ est }) => {
	beforeEach(() => {
		estimateImpl = est;
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// X 取区间 [200, 8000] 内合法值（truncate 层不校验区间，取合法值贴近真实场景）；
	// 口径数值本身不是被测对象（Design Note 陷阱条）——只验截断收敛随 X 同步变化
	const X = 300;

	it(`truncateSummary(text, ${X})：超限产物按 X 截断（估算 ≤ X）`, () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// 3000 汉字：chars/4 口径 750 tokens、CJK 加权口径 2550 tokens——两口径下均超 X
		const text = "很".repeat(3000);
		const { summary, truncated } = truncateSummary(text, X);
		expect(truncated).toBe(true);
		expect(est(summary)).toBeLessThanOrEqual(X);
		expect(text.startsWith(summary)).toBe(true);
		// 截断留痕含上限值 X
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain(String(X));
	});

	it(`truncateSummary(text, 足够大值)：truncated=false 原样返回`, () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// 3000 汉字：chars/4 口径 750、CJK 加权口径 2550——均远低于 99999
		const text = "很".repeat(3000);
		const { summary, truncated } = truncateSummary(text, 99999);
		expect(truncated).toBe(false);
		expect(summary).toBe(text);
		expect(warn).not.toHaveBeenCalled();
	});

	it(`summarizeIntent(…, ${X})：{tokenLimit} 填充 X 且截断兜底按 X 执行`, async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const raw = "很".repeat(6000); // 两口径下均远超 X
		const callLLM = vi.fn().mockResolvedValue(raw);
		const result = await summarizeIntent("对话", undefined, callLLM as any, undefined, X);
		// 同步变化断言①：prompt 模板 {tokenLimit} 填充 X
		const userPrompt = callLLM.mock.calls[0][1] as string;
		expect(userPrompt).toContain(String(X));
		// 同步变化断言②：生成产物截断兜底按 X 执行（估算 ≤ X）
		expect(est(result)).toBeLessThanOrEqual(X);
		expect(raw.startsWith(result)).toBe(true);
	});
});
