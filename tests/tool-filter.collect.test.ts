import { describe, it, expect } from 'vitest';
import { collectToolPairs } from '../tool-filter.js';
import { DEFAULT_CONFIG } from '../config.js';
import type { SessionEntry } from '../types.js';

/** 把裸消息包装成 SessionEntry（3.4 起 collectToolPairs 入参为切片 entries） */
function wrapMessage(m: unknown, id: string): SessionEntry {
	return { type: 'message', id, parentId: null, timestamp: 't', message: m } as SessionEntry;
}

// 2026-12-01 从 tool-filter.test.ts 拆出（文件长度）。按关注点分文件：
// 本文件 = collectToolPairs 的输入解析；tool-filter.test.ts = formatToolList/parseVerdicts/filterTools（LLM 交互）；
// tool-filter.retry.test.ts = 重试语义。

describe('collectToolPairs', () => {
	it('收集 toolCall+toolResult 对', () => {
		const messages = [
			wrapMessage({
				role: 'assistant',
				content: [
					{ type: 'toolCall', id: 'tc_1', name: 'read', arguments: '{"path":"a.ts"}' },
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
					{ type: 'toolCall', id: 'tc_1', name: 'read', arguments: '{}' },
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
					{ type: 'toolCall', id: 'tc_1', name: 'bash', arguments: longArgs },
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
					{ type: 'toolCall', id: 'tc_1', name: 'read', arguments: '{"path":"a.ts"}' },
					{ type: 'toolCall', id: 'tc_2', name: 'grep', arguments: '{"pattern":"fn"}' },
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
				content: [{ type: 'toolCall', id: 'tc_tail', name: 'bash', arguments: '{"cmd":"npm test"}' }],
			}, 'e11'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_tail', content: 'tests passed' }, 'e12'),
		];
		const pairs = collectToolPairs(tailEntries, DEFAULT_CONFIG);
		expect(pairs).toHaveLength(1);
		expect(pairs[0].toolCallId).toBe('tc_tail');
		expect(pairs[0].resultText).toContain('tests passed');
	});

	it('真实 pi session entry 形状可配对（toolCall 块字段为 id；toolResult content 为块数组）', () => {
		// 形状取自 ~/.pi/agent/sessions/*.jsonl 实录（2026-12-01 冒烟：toolCall 块曾按 toolCallId 误读致 Phase 2 空转，
		// 单测 mock 跟着错类型一起写错故未拦截——本用例以实录形状为铁锚）
		const entries = [
			wrapMessage({
				role: 'assistant',
				content: [
					{ type: 'text', text: '看一下目录' },
					{ type: 'toolCall', id: 'call_2d3726f35fae4ddeb9e5292d', name: 'ls', arguments: { path: 'src' } },
				],
			}, 'e1'),
			wrapMessage({
				role: 'toolResult',
				toolCallId: 'call_2d3726f35fae4ddeb9e5292d',
				toolName: 'ls',
				content: [{ type: 'text', text: 'a.ts\nb.ts' }],
				isError: false,
				durationMs: 12,
				timestamp: 't',
			}, 'e2'),
		];
		const pairs = collectToolPairs(entries, DEFAULT_CONFIG);
		expect(pairs).toHaveLength(1);
		expect(pairs[0].toolCallId).toBe('call_2d3726f35fae4ddeb9e5292d');
		expect(pairs[0].toolName).toBe('ls');
		expect(pairs[0].argsSummary).toContain('src');
		expect(pairs[0].resultText).toContain('a.ts');
	});
});
