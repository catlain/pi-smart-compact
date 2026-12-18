/**
 * 保留窗口边界（任务 5.9b/c/d，合成小切片）
 *
 * b — 窗口累加口径：从切片末尾按 estimateTokens(JSON.stringify(entry)) 向前累加，
 *     累加和首次超过 RETENTION_WINDOW_TOKENS 时停在当前条（恰好跨过预算的那条计入窗口）。
 *     构造「跨线条上带保留工具」的切片：若跨线条被错误排除在窗口外，其上的保留工具
 *     会被 filter(idx >= w) 剔除，切点后移或回落 last-user —— 断言切点 = 跨线条即验证口径。
 * c — 切点 entry 自身跨窗口边界时仍被选中：filter 用 `>= w`（含等号），保留工具恰在
 *     窗口起点那条（messageIndex === w）时仍参与 min(messageIndex)。
 * d — 切片短于窗口：整段累加不超预算 → w = 0，窗口 = 整段切片，切点 = 全局最早保留
 *     工具所在 entry —— 与现行规则行为一致，且不因「切片尾部还有 user 消息」而回落。
 *
 * 合成条目沿用既有测试的 mkEntry 形态；跨线由 setup 用与实现同源口径动态验证，
 * 填充长度只保证「必跨线」，不依赖 token 密度精确值。
 */
import { describe, expect, it } from "vitest";
import { estimateTokens } from "@pi-atelier/shared-utils";
import { deriveCutPoint } from "../file-ops.js";
import { RETENTION_WINDOW_TOKENS } from "../prompts.js";
import type { SessionEntry, ToolPair } from "../types.js";

function mkEntry(id: string, message: Record<string, unknown>): any {
	return { type: "message", id, parentId: null, timestamp: "t", message };
}

function userEntry(id: string): any {
	return mkEntry(id, { role: "user", content: `hello from ${id}` });
}

function assistantEntry(id: string, content: unknown[]): any {
	return mkEntry(id, { role: "assistant", content });
}

function toolCallBlock(id: string): Record<string, unknown> {
	return { type: "toolCall", id, name: "read", arguments: { path: "src/a.ts" } };
}

function pair(tcId: string, messageIndex: number): ToolPair {
	return { toolCallId: tcId, toolName: "read", argsSummary: "", resultText: "", messageIndex };
}

const est = (entry: unknown) => estimateTokens(JSON.stringify(entry));

/**
 * 构造跨线切片：[user, ..., big(可含 toolCall), ...tail]，
 * 使从末尾累加时跨线恰好停在 big（w = bigIdx），返回切片与 big 下标。
 */
function buildCrossingSlice(bigCalls: Record<string, unknown>[], tailCount = 1): { entries: SessionEntry[]; bigIdx: number } {
	const filler = "x".repeat(300000); // ≈75K tokens（ASCII），保证单条必跨 50K 预算
	const entries: any[] = [userEntry("e0")];
	const bigContent: Record<string, unknown>[] = [{ type: "text", text: filler }, ...bigCalls];
	const bigIdx = entries.length + 1; // 预留一条垫条目
	entries.push(mkEntry("e-pad", { role: "toolResult", toolCallId: "tc-pad", isError: false, content: "ok" }));
	entries.push(assistantEntry(`e-big`, bigContent));
	for (let i = 0; i < tailCount; i++) entries.push(userEntry(`e-tail${i}`));

	// 口径守卫：从末尾累加到 big 恰好首次跨线（跨线那条计入窗口）
	let sum = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		sum += est(entries[i]);
		if (sum > RETENTION_WINDOW_TOKENS) {
			expect(i).toBe(bigIdx);
			break;
		}
	}
	return { entries: entries as SessionEntry[], bigIdx };
}

describe("deriveCutPoint — 保留窗口边界（5.9b/c/d，合成切片）", () => {
	it("5.9b 窗口累加口径：恰好跨过预算的那条计入窗口，其上的保留工具被选中", () => {
		const { entries, bigIdx } = buildCrossingSlice([toolCallBlock("tc-big")]);
		const w = (() => {
			let sum = 0;
			for (let i = entries.length - 1; i >= 0; i--) {
				sum += est(entries[i]);
				if (sum > RETENTION_WINDOW_TOKENS) return i;
			}
			return 0;
		})();
		expect(w).toBe(bigIdx);

		const cp = deriveCutPoint(entries, [pair("tc-big", bigIdx)]);
		expect(cp.cutPointSource).toBe("retention-window");
		expect(cp.cutIndex).toBe(bigIdx);
		expect(cp.firstKeptEntryId).toBe((entries[bigIdx] as any).id as string);
	});

	it("5.9c 切点 entry 自身跨窗口边界仍被选中：messageIndex === w 时 `>= w` 成立（含等号）", () => {
		const { entries, bigIdx } = buildCrossingSlice([toolCallBlock("tc-at-boundary")], 1);
		// 跨线条之后再放一个保留工具：若边界等号失效（> w），切点会移到它
		const afterIdx = bigIdx + 1;
		entries[afterIdx] = assistantEntry("e-after", [{ type: "text", text: "pad" }, toolCallBlock("tc-after")]);
		const w = (() => {
			let sum = 0;
			for (let i = entries.length - 1; i >= 0; i--) {
				sum += est(entries[i]);
				if (sum > RETENTION_WINDOW_TOKENS) return i;
			}
			return 0;
		})();
		expect(w).toBe(bigIdx);

		const cp = deriveCutPoint(entries, [pair("tc-at-boundary", bigIdx), pair("tc-after", afterIdx)]);
		expect(cp.cutPointSource).toBe("retention-window");
		expect(cp.cutIndex).toBe(bigIdx); // min(≥w) 取到窗口边界上的切点条
		expect(cp.firstKeptEntryId).toBe((entries[bigIdx] as any).id as string);
	});

	it("5.9d 切片短于窗口：窗口 = 整段切片，切点 = 最早保留工具（与现行行为一致）", () => {
		// 全切片 token 总和远小于预算 → windowStart 返回 0，整段都是窗口
		const entries: any[] = [
			userEntry("e0"),
			assistantEntry("e1", [{ type: "text", text: "pad" }, toolCallBlock("tc-early")]),
			userEntry("e2"),
			assistantEntry("e3", [{ type: "text", text: "pad" }, toolCallBlock("tc-late")]),
		];
		let sum = 0;
		for (const e of entries) sum += est(e);
		expect(sum).toBeLessThan(RETENTION_WINDOW_TOKENS);

		// 两个保留工具分居切片两端：min(≥0) 取全局最早 —— 与现行规则行为一致
		const cp = deriveCutPoint(entries, [pair("tc-early", 1), pair("tc-late", 3)]);
		expect(cp.cutPointSource).toBe("retention-window");
		expect(cp.cutIndex).toBe(1);
		expect(cp.firstKeptEntryId).toBe("e1");
	});
});
