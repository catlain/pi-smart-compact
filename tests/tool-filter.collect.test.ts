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

	// ─── 保护文档排除（任务 2.1）：readPath 截断前提取 + 返回前过滤 + 排除计数 ───

	it('保护文档 read 调用对整体排除，排除数挂 excludedProtectedDocCount（三类路径各命中一）', () => {
		const entries = [
			wrapMessage({
				role: 'assistant',
				content: [
					{ type: 'toolCall', id: 'tc_skill', name: 'read', arguments: { path: '.pi/skills/code-graph/SKILL.md' } },
					{ type: 'toolCall', id: 'tc_design', name: 'read', arguments: { path: 'openspec/changes/foo/design.md' } },
					{ type: 'toolCall', id: 'tc_adr', name: 'read', arguments: { path: 'docs/agent/adr/0088-workspace-dual-home.md' } },
					{ type: 'toolCall', id: 'tc_normal', name: 'read', arguments: { path: 'src/a.ts' } },
				],
			}, 'e1'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_skill', content: 's' }, 'e2'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_design', content: 'd' }, 'e3'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_adr', content: 'a' }, 'e4'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_normal', content: 'normal' }, 'e5'),
		];
		const pairs = collectToolPairs(entries, DEFAULT_CONFIG);
		// 三个保护文档对整体不在返回数组（不进判定批次）
		expect(pairs.map((p) => p.toolCallId)).toEqual(['tc_normal']);
		// 排除数以数组实例属性附带（消费侧 ?? 0 兜底前的原值）
		expect(pairs.excludedProtectedDocCount).toBe(3);
	});

	it('非 read 工具路径形似保护文档不排除（extractReadPath 仅对 read 生效）', () => {
		const entries = [
			wrapMessage({
				role: 'assistant',
				content: [
					{ type: 'toolCall', id: 'tc_bash', name: 'bash', arguments: { path: 'skills/x/SKILL.md' } },
				],
			}, 'e1'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_bash', content: 'ok' }, 'e2'),
		];
		const pairs = collectToolPairs(entries, DEFAULT_CONFIG);
		expect(pairs).toHaveLength(1);
		expect(pairs[0].toolCallId).toBe('tc_bash');
		expect(pairs[0].readPath).toBeUndefined();
		expect(pairs.excludedProtectedDocCount).toBe(0);
	});

	it('畸形 arguments 保留（非法 JSON 串/空 path/无 path 均 readPath=undefined）', () => {
		const entries = [
			wrapMessage({
				role: 'assistant',
				content: [
					{ type: 'toolCall', id: 'tc_bad_json', name: 'read', arguments: 'not-json{{' },
					{ type: 'toolCall', id: 'tc_empty_path', name: 'read', arguments: { path: '' } },
					{ type: 'toolCall', id: 'tc_no_path', name: 'read', arguments: { mode: 'rw' } },
				],
			}, 'e1'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_bad_json', content: 'r1' }, 'e2'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_empty_path', content: 'r2' }, 'e3'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_no_path', content: 'r3' }, 'e4'),
		];
		const pairs = collectToolPairs(entries, DEFAULT_CONFIG);
		expect(pairs).toHaveLength(3);
		expect(pairs.every((p) => p.readPath === undefined)).toBe(true);
		expect(pairs.excludedProtectedDocCount).toBe(0);
	});

	it('截断之前提取路径：超长 arguments 被截断仍能识别保护文档并排除（任务 2.1 硬约束）', () => {
		// filler 字段把总长推过 toolCallTruncateChars；path 排在尾部——若从截断后的 argsSummary 取路径必然还原不出
		const filler = 'f'.repeat(5000);
		const entries = [
			wrapMessage({
				role: 'assistant',
				content: [
					{ type: 'toolCall', id: 'tc_long', name: 'read', arguments: { filler, path: '.pi/skills/shepherd-usage/SKILL.md' } },
					{ type: 'toolCall', id: 'tc_long_normal', name: 'read', arguments: { filler, path: 'src/keep.ts' } },
				],
			}, 'e1'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_long', content: 'protected content' }, 'e2'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_long_normal', content: 'normal content' }, 'e3'),
		];
		const pairs = collectToolPairs(entries, DEFAULT_CONFIG);
		// argsSummary 确实被截断了（证明路径只能来自截断前提取）
		expect(pairs[0].argsSummary).toContain('[truncated]');
		expect(pairs.map((p) => p.toolCallId)).toEqual(['tc_long_normal']);
		expect(pairs.excludedProtectedDocCount).toBe(1);
	});

	it('保留对的 readPath 可见（string JSON 与 object 两种 arguments 形态）', () => {
		const entries = [
			wrapMessage({
				role: 'assistant',
				content: [
					{ type: 'toolCall', id: 'tc_str', name: 'read', arguments: '{"path":"src/a.ts"}' },
					{ type: 'toolCall', id: 'tc_obj', name: 'read', arguments: { path: 'src/b.ts' } },
				],
			}, 'e1'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_str', content: 'a' }, 'e2'),
			wrapMessage({ role: 'toolResult', toolCallId: 'tc_obj', content: 'b' }, 'e3'),
		];
		const pairs = collectToolPairs(entries, DEFAULT_CONFIG);
		expect(pairs).toHaveLength(2);
		expect(pairs[0].readPath).toBe('src/a.ts');
		expect(pairs[1].readPath).toBe('src/b.ts');
		expect(pairs.excludedProtectedDocCount).toBe(0);
	});
});
