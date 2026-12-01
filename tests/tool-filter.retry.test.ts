import { describe, it, expect, vi, afterEach } from 'vitest';
import { filterTools } from '../tool-filter.js';
import { DEFAULT_CONFIG } from '../config.js';
import type { ToolPair } from '../types.js';

/** 构造指定数量的工具对 */
function makePairs(n: number): ToolPair[] {
	return Array.from({ length: n }, (_, i) => ({
		toolCallId: `tc_${i}`,
		toolName: 'read',
		argsSummary: '{}',
		resultText: `content ${i}`,
		messageIndex: i,
	}));
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('filterTools D3 失败模式（零 verdict 重试 / 二次空 throw / 漏报保守保留）', () => {
	it('二次仍空 → console.error 带批次上下文（批号/工具数/模型）后 throw', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const mockCall = vi.fn().mockResolvedValue('not json at all'); // 恒垃圾 → 两次解析均零 verdict
		const config = { ...DEFAULT_CONFIG, filterModel: 'gpt-test' };
		await expect(
			filterTools(makePairs(2) as ToolPair[], 'test', config, mockCall),
		).rejects.toThrow(/批次 #0/);
		expect(mockCall).toHaveBeenCalledTimes(2); // 恰好重试一次，不做更多
		expect(errorSpy).toHaveBeenCalledTimes(1);
		const msg = String(errorSpy.mock.calls[0][0]);
		expect(msg).toContain('#0'); // 批号
		expect(msg).toContain('工具数=2'); // 工具数
		expect(msg).toContain('gpt-test'); // 模型
	});

	it('filterModel 未配置时 console.error 模型段为 session 默认占位', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const mockCall = vi.fn().mockResolvedValue('garbage');
		await expect(
			filterTools(makePairs(1) as ToolPair[], 'test', DEFAULT_CONFIG, mockCall),
		).rejects.toThrow();
		const msg = String(errorSpy.mock.calls[0][0]);
		expect(msg).toContain('session 默认');
	});

	it('多批场景：前批成功、后批二次空 → 整体 throw（不做部分批次落盘）', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const config = { ...DEFAULT_CONFIG, filterBatchSize: 2 };
		const mockCall = vi.fn()
			.mockResolvedValueOnce('[{"toolCallId":"tc_0","keep":true,"reason":"ok"},{"toolCallId":"tc_1","keep":true,"reason":"ok"}]')
			.mockResolvedValueOnce('garbage') // 批 #1 首次
			.mockResolvedValueOnce('garbage'); // 批 #1 重试
		await expect(
			filterTools(makePairs(4) as ToolPair[], 'test', config, mockCall),
		).rejects.toThrow(/批次 #1/);
		expect(mockCall).toHaveBeenCalledTimes(3); // 批#0 一次 + 批#1 两次
		const msg = String(errorSpy.mock.calls[0][0]);
		expect(msg).toContain('#1');
	});

	it('LLM 正常返回但漏报个别 toolCallId → 保守保留（D3 收窄后的兜底分支）', async () => {
		const mockCall = vi.fn().mockResolvedValue(
			'[{"toolCallId":"tc_0","keep":false,"reason":"done"}]', // 只报了 tc_0，漏 tc_1
		);
		const result = await filterTools(makePairs(2) as ToolPair[], 'test', DEFAULT_CONFIG, mockCall);
		expect(mockCall).toHaveBeenCalledTimes(1); // 判定有效，不触发重试
		expect(result).toHaveLength(2);
		const dropped = result.find((v) => v.toolCallId === 'tc_0');
		const kept = result.find((v) => v.toolCallId === 'tc_1');
		expect(dropped?.keep).toBe(false);
		expect(kept?.keep).toBe(true);
		expect(kept?.reason).toContain('保守保留');
	});
});
