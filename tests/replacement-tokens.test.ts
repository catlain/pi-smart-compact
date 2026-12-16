import { describe, it, expect, vi } from 'vitest';
import { summarizeIntent } from '../intent-extractor.js';
import { filterTools, formatToolList } from '../tool-filter.js';
import { DEFAULT_CONFIG } from '../config.js';
import { FILTER_USER_PROMPT, INTENT_SUMMARY_TOKEN_LIMIT, INTENT_USER_PROMPT } from '../prompts.js';
import type { ToolPair } from '../types.js';

/**
 * 回归：prompt 模板填充必须按字面量进行（2026-12-16）。
 *
 * `String.prototype.replace(searchString, replacementString)` 的 replacementString 不是字面量——
 * 其中的「替换记号」会被解释：`$$` → `$`、`$&` → 匹配到的子串、`` $` `` → 匹配位置之前的文本、
 * `$'` → 匹配位置之后的文本。模板填充值来自会话文本 / 上一轮 LLM 摘要 / LLM 抽取的 intent /
 * 工具参数与结果预览，含记号时（如 bash 回车检测惯用写法 `$'\r'`）会把模板其余部分复制进填充位置，
 * prompt 被静默写坏而调用照常发出。修复为函数式替换（`replace(search, () => value)`，函数返回值不做记号解释）。
 *
 * 期望值用 split/join（纯字面量拼接）按模板顺序独立构造，不复用被测的 replace 链。
 * 两个模板各占位符恰好出现一次、模板本身不含 `$`，故可做整串逐字相等断言（同时覆盖「其余部分不变」）。
 */

/** 替换记号四件，及其在字符串模式 replace 下被错误解释成的含义 */
const TOKENS: ReadonlyArray<readonly [string, string]> = [
	['$$', '单个美元符'],
	['$&', '匹配到的占位符本身'],
	['$`', '匹配位置之前的模板文本'],
	["$'", '匹配位置之后的模板文本'],
];

/** INTENT_USER_PROMPT 的字面量填充（独立于被测实现） */
function fillIntentPrompt(previousSummary: string, conversation: string): string {
	return INTENT_USER_PROMPT
		.split('{previousSummary}').join(previousSummary)
		.split('{conversation}').join(conversation)
		.split('{tokenLimit}').join(String(INTENT_SUMMARY_TOKEN_LIMIT));
}

/** FILTER_USER_PROMPT 的字面量填充（独立于被测实现） */
function fillFilterPrompt(intent: string, toolList: string): string {
	return FILTER_USER_PROMPT
		.split('{intent}').join(intent)
		.split('{toolList}').join(toolList);
}

const VERDICT = JSON.stringify([{ toolCallId: 'tc_1', keep: true, reason: 'still needed' }]);

function pair(overrides: Partial<ToolPair> = {}): ToolPair[] {
	return [{ toolCallId: 'tc_1', toolName: 'bash', argsSummary: '{}', resultText: 'ok', messageIndex: 0, ...overrides }];
}

describe('prompt 模板填充——替换记号按字面量', () => {
	describe('summarizeIntent', () => {
		it.each(TOKENS)('会话文本含 %s（%s）时逐字进入 prompt，其余部分不变', async (token) => {
			const conversation = `[用户]: 请统计回车符\n[AI]: 用 ${token} 写法即可`;
			const mockCall = vi.fn().mockResolvedValue('总结');
			await summarizeIntent(conversation, undefined, mockCall);
			const userPrompt = mockCall.mock.calls[0][1] as string;
			expect(userPrompt).toContain(conversation);
			expect(userPrompt).toBe(fillIntentPrompt('(无)', conversation));
		});

		it('上一轮摘要（LLM 生成）含 $\' 时逐字进入 prompt，其余部分不变', async () => {
			const previousSummary = "已排查 bash 回车检测写法 $'\\r' 的转义问题";
			const mockCall = vi.fn().mockResolvedValue('总结');
			await summarizeIntent('新对话内容', previousSummary, mockCall);
			const userPrompt = mockCall.mock.calls[0][1] as string;
			expect(userPrompt).toContain(previousSummary);
			expect(userPrompt).toBe(fillIntentPrompt(previousSummary, '新对话内容'));
		});
	});

	describe('filterTools', () => {
		it.each(TOKENS)('工具参数与结果预览含 %s（%s）时逐字进入 prompt，其余部分不变', async (token) => {
			const pairs = pair({
				argsSummary: `{"command":"printf ${token}"}`,
				resultText: `命令输出 ${token} 结束`,
			});
			const mockCall = vi.fn().mockResolvedValue(VERDICT);
			await filterTools(pairs, '修复回车统计脚本', DEFAULT_CONFIG, mockCall);
			const userPrompt = mockCall.mock.calls[0][1] as string;
			expect(userPrompt).toContain(`printf ${token}`);
			expect(userPrompt).toContain(`命令输出 ${token} 结束`);
			expect(userPrompt).toBe(fillFilterPrompt('修复回车统计脚本', formatToolList(pairs)));
		});

		it.each(TOKENS)('LLM 抽取的 intent 含 %s（%s）时逐字进入 prompt，其余部分不变', async (token) => {
			const intent = `目标是让 ${token} 在脚本里按字面量输出`;
			const pairs = pair();
			const mockCall = vi.fn().mockResolvedValue(VERDICT);
			await filterTools(pairs, intent, DEFAULT_CONFIG, mockCall);
			const userPrompt = mockCall.mock.calls[0][1] as string;
			expect(userPrompt).toContain(intent);
			expect(userPrompt).toBe(fillFilterPrompt(intent, formatToolList(pairs)));
		});
	});
});
