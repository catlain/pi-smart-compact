import { describe, it, expect, vi } from 'vitest';
import { formatToolList, parseVerdicts, filterTools } from '../tool-filter.js';
import { DEFAULT_CONFIG } from '../config.js';

// 2026-12-01 collectToolPairs 的测试拆至 tool-filter.collect.test.ts（文件长度，按关注点分文件）。
// 本文件：formatToolList / filterTools / parseVerdicts（LLM 交互）；重试语义见 tool-filter.retry.test.ts。

describe('tool-filter', () => {
	describe('formatToolList', () => {
		it('格式化包含工具信息', () => {
			const pairs = [
				{ toolCallId: 'tc_1', toolName: 'read', argsSummary: '{"path":"a.ts"}', resultText: 'content', messageIndex: 0 },
			];
			const result = formatToolList(pairs as any);
			expect(result).toContain('tc_1');
			expect(result).toContain('read');
			expect(result).toContain('a.ts');
		});
	});

	describe('filterTools', () => {
		it('空列表返回空数组', async () => {
			const mockCall = vi.fn();
			const result = await filterTools([], 'test intent', DEFAULT_CONFIG, mockCall);
			expect(result).toEqual([]);
			expect(mockCall).not.toHaveBeenCalled();
		});

		it('调用 LLM 并解析结果', async () => {
			const mockCall = vi.fn().mockResolvedValue(
				'[{"toolCallId":"tc_1","keep":true,"reason":"still needed"}]',
			);
			const pairs = [
				{ toolCallId: 'tc_1', toolName: 'read', argsSummary: '{"path":"a.ts"}', resultText: 'content', messageIndex: 0 },
			];
			const result = await filterTools(pairs as any, 'test intent', DEFAULT_CONFIG, mockCall);
			expect(result).toHaveLength(1);
			expect(result[0].toolCallId).toBe('tc_1');
			expect(result[0].keep).toBe(true);
		});

		it('整批零 verdict → 原样重试一次成功（D3 ①，原「保守保留」语义已废弃）', async () => {
			const mockCall = vi.fn()
				.mockResolvedValueOnce('[]') // 首次垃圾返回（零有效 verdict）
				.mockResolvedValueOnce('[{"toolCallId":"tc_1","keep":true,"reason":"needed"},{"toolCallId":"tc_2","keep":false,"reason":"done"}]'); // 重试成功
			const pairs = [
				{ toolCallId: 'tc_1', toolName: 'read', argsSummary: '{}', resultText: 'content', messageIndex: 0 },
				{ toolCallId: 'tc_2', toolName: 'grep', argsSummary: '{}', resultText: 'matches', messageIndex: 1 },
			];
			const result = await filterTools(pairs as any, 'test', DEFAULT_CONFIG, mockCall);
			expect(mockCall).toHaveBeenCalledTimes(2); // 原样重发一次（同 prompt）
			expect(mockCall.mock.calls[0]).toEqual(mockCall.mock.calls[1]); // 重试不改输入
			expect(result).toHaveLength(2);
			expect(result[0].keep).toBe(true);
			expect(result[1].keep).toBe(false);
		});

		it('分批调用 LLM（超过 batchSize）', async () => {
			// D3 后恒 '[]' 会触发重试/throw，改用有效 verdict：每批返回全部 keep
			const verdictFor = (ids: string[]) =>
				JSON.stringify(ids.map((id) => ({ toolCallId: id, keep: true, reason: 'ok' })));
			const mockCall = vi.fn()
				.mockResolvedValueOnce(verdictFor(['tc_0', 'tc_1']))
				.mockResolvedValueOnce(verdictFor(['tc_2', 'tc_3']))
				.mockResolvedValueOnce(verdictFor(['tc_4']));
			const config = { ...DEFAULT_CONFIG, filterBatchSize: 2 };
			const pairs = Array.from({ length: 5 }, (_, i) => ({
				toolCallId: `tc_${i}`, toolName: 'read', argsSummary: '{}', resultText: 'content', messageIndex: i,
			}));
			const result = await filterTools(pairs as any, 'test', config, mockCall);
			expect(mockCall).toHaveBeenCalledTimes(3); // 3 批：2+2+1（每批 1 次调用，无重试）
			expect(result).toHaveLength(5);
			expect(result.every((v) => v.keep)).toBe(true);
		});

		it('LLM 返回拒绝 verdict', async () => {
			const mockCall = vi.fn().mockResolvedValue(
				'[{"toolCallId":"tc_1","keep":false,"reason":"completed step"}]',
			);
			const pairs = [
				{ toolCallId: 'tc_1', toolName: 'edit', argsSummary: '{}', resultText: 'written', messageIndex: 0 },
			];
			const result = await filterTools(pairs as any, 'test', DEFAULT_CONFIG, mockCall);
			expect(result).toHaveLength(1);
			expect(result[0].keep).toBe(false);
			expect(result[0].reason).toBe('completed step');
		});

		it('传入 abort signal', async () => {
			// D3 后零 verdict 会重试/throw，改用有效 verdict 验证 signal 透传
			const mockCall = vi.fn().mockResolvedValue('[{"toolCallId":"tc_1","keep":true,"reason":"ok"}]');
			const controller = new AbortController();
			const pairs = [
				{ toolCallId: 'tc_1', toolName: 'read', argsSummary: '{}', resultText: 'content', messageIndex: 0 },
			];
			await filterTools(pairs as any, 'test', DEFAULT_CONFIG, mockCall, controller.signal);
			expect(mockCall.mock.calls[0][2]).toBe(controller.signal);
		});

		it('LLM 用本地索引映射回原始 toolCallId', async () => {
			// LLM 可能用本地索引 [0], [1] 而不是原始 toolCallId
			const mockCall = vi.fn().mockResolvedValue(
				'[{"toolCallId":"0","keep":true,"reason":"needed"}]',
			);
			const pairs = [
				{ toolCallId: 'tc_real_1', toolName: 'read', argsSummary: '{}', resultText: 'content', messageIndex: 0 },
			];
			const result = await filterTools(pairs as any, 'test', DEFAULT_CONFIG, mockCall);
			expect(result[0].toolCallId).toBe('tc_real_1');
		});
	});

	describe('parseVerdicts', () => {
		it('解析有效 JSON 数组', () => {
			const raw = '[{"toolCallId":"tc_1","keep":true,"reason":"still needed"},{"toolCallId":"tc_2","keep":false,"reason":"completed"}]';
			const verdicts = parseVerdicts(raw);
			expect(verdicts).toHaveLength(2);
			expect(verdicts[0].toolCallId).toBe('tc_1');
			expect(verdicts[0].keep).toBe(true);
			expect(verdicts[1].keep).toBe(false);
		});

		it('解析 markdown code block 中的 JSON', () => {
			const raw = '```json\n[{"toolCallId":"tc_1","keep":true,"reason":"ok"}]\n```';
			const verdicts = parseVerdicts(raw);
			expect(verdicts).toHaveLength(1);
			expect(verdicts[0].keep).toBe(true);
		});

		it('解析失败返回空数组（零有效 verdict，触发上层重试/回退，D3）', () => {
			const verdicts = parseVerdicts('not valid json at all');
			expect(verdicts).toEqual([]);
		});

		it('非数组 JSON 返回空数组', () => {
			const verdicts = parseVerdicts('{"not":"array"}');
			expect(verdicts).toEqual([]);
		});
	});
});
