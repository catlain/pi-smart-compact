import { describe, it, expect, vi, afterEach } from 'vitest';
import { truncateSummary, summarizeIntent } from '../intent-extractor.js';
import { INTENT_SUMMARY_TOKEN_LIMIT } from '../prompts.js';

/**
 * 3.3a 生成后截断兜底（design D2 / spec R2③「summary 长度受上限约束」）
 * 估算口径：shared-utils estimateTokens（4 字符 ≈ 1 token，向上取整）
 */
describe('truncateSummary（生成后截断兜底）', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('未超限原样返回', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const text = '这是一段普通长度的总结。不超上限。';
		const { summary, truncated } = truncateSummary(text);
		expect(truncated).toBe(false);
		expect(summary).toBe(text);
		expect(warn).not.toHaveBeenCalled();
	});

	it('超长输出被截断至上限内，并在句边界截断', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		// 构造超限文本：每句 100 字符（400 字节内），共 40 句 → 4000 字符 ≈ 1000 tokens 上限之上
		const sentence = `${'很'.repeat(99)}。`;
		const text = sentence.repeat(50); // 5000 字符 → 1250 tokens > 1000
		const { summary, truncated } = truncateSummary(text);
		expect(truncated).toBe(true);
		expect(summary.length).toBeLessThanOrEqual(INTENT_SUMMARY_TOKEN_LIMIT * 4);
		// 估算口径复核：截断结果 tokens 不超上限
		expect(Math.ceil(summary.length / 4)).toBeLessThanOrEqual(INTENT_SUMMARY_TOKEN_LIMIT);
		// 句边界截断：截断结果以句号收尾（不是把句子截一半）
		expect(summary.endsWith('。')).toBe(true);
		// 确实截掉了内容
		expect(summary.length).toBeLessThan(text.length);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain('[smart-compact]');
	});

	it('预算内无句边界时硬截断兜底', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		// 无任何句末标点/换行的超长文本
		const text = '很'.repeat(6000);
		const { summary, truncated } = truncateSummary(text);
		expect(truncated).toBe(true);
		expect(summary.length).toBeLessThanOrEqual(INTENT_SUMMARY_TOKEN_LIMIT * 4);
		expect(Math.ceil(summary.length / 4)).toBeLessThanOrEqual(INTENT_SUMMARY_TOKEN_LIMIT);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('恰好等于上限时原样返回（≤ 判定）', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		// 4000 字符 → ceil(4000/4) = 1000 tokens = 上限 → 不截断
		const text = '好'.repeat(INTENT_SUMMARY_TOKEN_LIMIT * 4);
		const { summary, truncated } = truncateSummary(text);
		expect(truncated).toBe(false);
		expect(summary).toBe(text);
	});
});

describe('summarizeIntent 生成后截断（R2③）', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('LLM 返回超长输出时 summarizeIntent 返回截断后的 summary', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const callLLM = vi.fn().mockResolvedValue('很'.repeat(6000));
		const result = await summarizeIntent('对话', undefined, callLLM as any);
		expect(result.length).toBeLessThanOrEqual(INTENT_SUMMARY_TOKEN_LIMIT * 4);
		expect(Math.ceil(result.length / 4)).toBeLessThanOrEqual(INTENT_SUMMARY_TOKEN_LIMIT);
	});

	it('LLM 返回正常输出时原样返回（trim 后）', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const callLLM = vi.fn().mockResolvedValue('  正常总结。  ');
		const result = await summarizeIntent('对话', undefined, callLLM as any);
		expect(result).toBe('正常总结。');
	});
});
