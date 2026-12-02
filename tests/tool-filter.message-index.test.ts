/**
 * collectToolPairs — messageIndex 配对锚定（D1 切点推导锚点）。
 *
 * deriveCutPoint 分支①以保留集的 messageIndex 为切片下标取切点 entry——
 * 「配对键 toolCallId ↔ toolCall 所在 assistant entry 的切片下标」这层对应
 * 关系必须单测锚定（smart-compact-live-retention 节 1 任务 1.1）。
 */
import { describe, expect, it } from "vitest";
import { collectToolPairs } from "../tool-filter.js";
import { DEFAULT_CONFIG } from "../config.js";
import { mkEntry } from "./test-utils.js";
import type { SessionEntry } from "../types.js";

describe("collectToolPairs — messageIndex 配对锚定（D1 切点推导锚点）", () => {
	it("messageIndex 透出 toolCall 所在 assistant entry 的切片下标（配对键 toolCallId ↔ 切片下标）", () => {
		// 下标对照表：0=user / 1=assistant(tc_a) / 2=toolResult(tc_a) / 3=非 message entry
		//            / 4=assistant(tc_b) / 5=toolResult(tc_b)
		const entries: SessionEntry[] = [
			mkEntry("e0", { role: "user", content: "开始任务" }),
			mkEntry("e1", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc_a", name: "read", arguments: '{"path":"a.ts"}' }],
			}),
			mkEntry("e2", { role: "toolResult", toolCallId: "tc_a", content: "body" }),
			{
				type: "compaction",
				id: "cx",
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				summary: "之前的总结",
				firstKeptEntryId: "e0",
				tokensBefore: 100,
			} as unknown as SessionEntry,
			mkEntry("e4", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc_b", name: "bash", arguments: '{"command":"ls"}' }],
			}),
			mkEntry("e5", { role: "toolResult", toolCallId: "tc_b", content: "out" }),
		];

		const pairs = collectToolPairs(entries, DEFAULT_CONFIG);

		// messageIndex === toolCall 所在 entry 在传入数组（切片）中的下标；
		// 非 message entry 也占一个下标位——下标计数以传入数组为准，不受 entry 类型影响
		expect(pairs.map((p) => [p.toolCallId, p.messageIndex])).toEqual([
			["tc_a", 1],
			["tc_b", 4],
		]);
	});
});
