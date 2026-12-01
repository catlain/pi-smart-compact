import { describe, it, expect, vi } from 'vitest';
import { collectToolPairs, formatToolList, parseVerdicts, filterTools } from '../tool-filter.js';
import { DEFAULT_CONFIG } from '../config.js';
import type { SessionEntry } from '../types.js';

/** 把裸消息包装成 SessionEntry（3.4 起 collectToolPairs 入参为切片 entries） */
function wrapMessage(m: unknown, id: string): SessionEntry {
	return { type: 'message', id, parentId: null, timestamp: 't', message: m } as SessionEntry;
}

describe('tool-filter', () => {
	describe('collectToolPairs', () => {
		it('收集 toolCall+toolResult 对', () => {
			const messages = [
				wrapMessage({
					role: 'assistant',
					content: [
						{ type: 'toolCall', toolCallId: 'tc_1', name: 'read', arguments: '{"path":"a.ts"}' },
					],
				}, 'e1'),
				wrapMessage({
					role: 'toolResult',
					toolCallId: 'tc_1',
					content: 'file content here',
				}, 'e2'),
			];
			const pairs = collectToolPairs(messages, DEFAULT_CONFIG);
			expect(pairs).toHaveLength(1);
			expect(pairs[0].toolCallId).toBe('tc_1');
			expect(pairs[0].toolName).toBe('read');
			expect(pairs[0].resultText).toBe('file content here');
		});

		it('忽略无 toolCallId 的 toolResult', () => {
			const messages = [
				wrapMessage({
					role: 'toolResult',
					content: 'orphan result',
				}, 'e1'),
			];
			const pairs = collectToolPairs(messages, DEFAULT_CONFIG);
			expect(pairs).toHaveLength(0);
		});

		it('截断过长的 toolResult', () => {
			const longResult = 'x'.repeat(3000);
			const messages = [
				wrapMessage({
					role: 'assistant',
					content: [
						{ type: 'toolCall', toolCallId: 'tc_1', name: 'read', arguments: '{}' },
					],
				}, 'e1'),
				wrapMessage({
					role: 'toolResult',
					toolCallId: 'tc_1',
					content: longResult,
				}, 'e2'),
			];
			const pairs = collectToolPairs(messages, DEFAULT_CONFIG);
			expect(pairs[0].resultText.length).toBeLessThan(3000);
			expect(pairs[0].resultText).toContain('[truncated]');
		});

		it('截断过长的 toolCall arguments', () => {
			const longArgs = 'a'.repeat(2000);
			const messages = [
				wrapMessage({
					role: 'assistant',
					content: [
						{ type: 'toolCall', toolCallId: 'tc_1', name: 'bash', arguments: longArgs },
					],
				}, 'e1'),
				wrapMessage({
					role: 'toolResult',
					toolCallId: 'tc_1',
					content: 'ok',
				}, 'e2'),
			];
			const pairs = collectToolPairs(messages, DEFAULT_CONFIG);
			expect(pairs[0].argsSummary.length).toBeLessThan(2000);
			expect(pairs[0].argsSummary).toContain('[truncated]');
		});

		it('多个工具对正确配对', () => {
			const messages = [
				wrapMessage({
					role: 'assistant',
					content: [
						{ type: 'toolCall', toolCallId: 'tc_1', name: 'read', arguments: '{"path":"a.ts"}' },
						{ type: 'toolCall', toolCallId: 'tc_2', name: 'grep', arguments: '{"pattern":"fn"}' },
					],
				}, 'e1'),
				wrapMessage({
					role: 'toolResult',
					toolCallId: 'tc_1',
					content: 'content a',
				}, 'e2'),
				wrapMessage({
					role: 'toolResult',
					toolCallId: 'tc_2',
					content: 'match: fn()',
				}, 'e3'),
			];
			const pairs = collectToolPairs(messages, DEFAULT_CONFIG);
			expect(pairs).toHaveLength(2);
			expect(pairs[0].toolName).toBe('read');
			expect(pairs[1].toolName).toBe('grep');
		});

		it('空消息列表返回空数组', () => {
			const pairs = collectToolPairs([], DEFAULT_CONFIG);
			expect(pairs).toHaveLength(0);
		});

		it('非 message 类型 entry 被跳过', () => {
			const entries = [
				{ type: 'compaction', id: 'c1', parentId: null, timestamp: 't', summary: '旧总结', firstKeptEntryId: 'e1', tokensBefore: 100 },
				wrapMessage({ role: 'toolResult', toolCallId: 'tc_9', content: 'x' }, 'e9'),
			] as SessionEntry[];
			const pairs = collectToolPairs(entries, DEFAULT_CONFIG);
			expect(pairs).toHaveLength(0);
		});

		it('切片尾部的工具结果参与判定（D2：尾巴不丢失）', () => {
			// 模拟 sliceAfterLatestCompaction 的产物：compaction entry 之后的尾巴消息
			const tailEntries = [
				wrapMessage({ role: 'user', content: '压缩后继续的新任务' }, 'e10'),
				wrapMessage({
					role: 'assistant',
					content: [{ type: 'toolCall', toolCallId: 'tc_tail', name: 'bash', arguments: '{"cmd":"npm test"}' }],
				}, 'e11'),
				wrapMessage({ role: 'toolResult', toolCallId: 'tc_tail', content: 'tests passed' }, 'e12'),
			];
			const pairs = collectToolPairs(tailEntries, DEFAULT_CONFIG);
			expect(pairs).toHaveLength(1);
			expect(pairs[0].toolCallId).toBe('tc_tail');
			expect(pairs[0].resultText).toContain('tests passed');
		});
	});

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
