/**
 * 实录钉住回归：窗口规则下 deriveCutPoint 三分支（任务 5.5 + 5.9a）
 *
 * 两个真实「钉住」案例（fixture：.pi/tmp/01a28310-pinning-fixture-x3k9.json）：
 * - 样本一 01a27e4a：当时现行规则（collectToolPairs 保留集）把切点钉在切片第 4 条的保护
 *   文档 read 上（compactionDetails.firstKeptEntryId = 82e22658）；D6 保留窗口（50K tokens，
 *   从切片末尾向前累加，跨线那条计入窗口）把切点解放到窗口内最早保留工具所在 entry
 *   （同口径实测：w=726，切点=753/793 近尾部）。
 * - 样本二 01a278e0：现行锚 firstKeptEntryId=7ac1180e 在切片第 0 条；同口径实测 w=680，
 *   切点=696/737。
 *
 * 断言策略：窗口起点 w 与窗口内最早保留工具下标 minKept 均由 setup 用与实现完全相同的
 * 口径动态复算（estimateTokens 同源、阈值常量同源、保留集按当时 verdict 筛），断言
 * 「切点 = minKept」的语义 + 动态区间下界（> 窗口外最大保留工具下标，实测样本一 419 /
 * 样本二 525）防「退回钉现行锚 entry」的回归；不硬编码单点下标，避免 SDK token 估算器
 * 版本漂移导致测试误报。
 *
 * keptPairs 由测试直接从实录条目确定性构造（保留集 = fixture.compactionDetails.
 * retainedToolCallIds，即 Phase 2 verdict=keep 的工具对；保护文档读取进批次前已被排除，
 * 不在清单内），不 mock、不调 LLM。
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { deriveCutPoint } from "../file-ops.js";
import type { SessionEntry, ToolPair } from "../types.js";
import {
	buildKeptPairs,
	findFixtureRecord,
	findSessionFile,
	lastUserIndex,
	replaySlice,
	sampleSessionsRoot,
	windowStart,
	type FixtureRecord,
} from "./cutpoint-replay-utils.js";

const SAMPLES = ["01a27e4a", "01a278e0"] as const;

for (const SAMPLE_ID of SAMPLES) {
	const fixtureRec: FixtureRecord | null = findFixtureRecord(SAMPLE_ID);
	const sessionPath = fixtureRec ? findSessionFile(sampleSessionsRoot, SAMPLE_ID) : null;

	describe.skipIf(!fixtureRec || !sessionPath)(
		`deriveCutPoint — 实录钉住回归（样本 ${SAMPLE_ID}，5.5 + 5.9a）`,
		() => {
			let slice: SessionEntry[] = [];
			let w = 0;
			let keptPairs: ToolPair[] = [];
			let fkIdx = -1; // 现行规则锚（firstKeptEntryId）在切片中的下标
			let idAt: (idx: number) => string = () => "";

			beforeAll(() => {
				const rec = fixtureRec as FixtureRecord;
				const raw = readFileSync(sessionPath as string, "utf8");
				slice = replaySlice(raw, rec.compactionDetails.tokensBefore);
				idAt = (idx) => (slice[idx] as any).id as string;
				// 重放一致性守卫：切片 id 序列与 fixture 导出时逐条一致（文件 append-only 前提下的确定性锚）
				expect(slice).toHaveLength(rec.sliceLen);
				expect(slice.map((e) => (e as any).id as string)).toEqual(rec.slice.map((e) => e.id));
				// verdict 口径守卫：retained 非空、与 dropped 无交集（保留集筛的可靠性锚）
				const { retainedToolCallIds, droppedToolCallIds } = rec.compactionDetails;
				expect(retainedToolCallIds.length).toBeGreaterThan(0);
				expect(retainedToolCallIds.filter((id) => droppedToolCallIds.includes(id))).toEqual([]);

				// 现行规则锚：当时切点钉在 firstKeptEntryId 所在 entry（样本一第 4 条 = 保护文档 read）
				fkIdx = slice.findIndex((e) => (e as any).id === rec.compactionDetails.firstKeptEntryId);
				expect(fkIdx).toBeGreaterThanOrEqual(0);
				if (SAMPLE_ID === "01a27e4a") {
					expect(fkIdx).toBe(4);
					expect(rec.protectedReads.map((r) => r.sliceIndex)).toContain(4);
				}

				w = windowStart(slice);
				keptPairs = buildKeptPairs(slice, new Set(retainedToolCallIds));
			}, 60000);

			it("5.5① 窗口内有保留工具：切点 = 窗口内最早保留工具所在 entry，不再钉现行锚 entry", () => {
				const keptInWindow = keptPairs.filter((p) => p.messageIndex >= w);
				expect(keptInWindow.length).toBeGreaterThan(0);
				const minKept = Math.min(...keptInWindow.map((p) => p.messageIndex));

				const cp = deriveCutPoint(slice, keptPairs);
				expect(cp.cutPointSource).toBe("retention-window");
				expect(cp.cutIndex).toBe(minKept);
				// 窗口边界含等号：切点不在窗口起点之前
				expect(cp.cutIndex).toBeGreaterThanOrEqual(w);
				// 实录回归锚（同口径复算，不写死）：样本一切点=753/793（现行锚=4）、样本二=696/737
				// （现行锚=0），均远大于窗口外最大保留工具下标（419/525）；若窗口规则失效退化回
				// 现行保留集，切点会钉回现行锚 entry——动态下界防此回归
				const outsideMax = Math.max(...keptPairs.filter((p) => p.messageIndex < w).map((p) => p.messageIndex));
				expect(cp.cutIndex).toBeGreaterThan(outsideMax);
				expect(cp.firstKeptEntryId).toBe(idAt(cp.cutIndex));
				// 对照：同一切片在现行规则下切点钉在现行锚 entry，窗口规则必须不同
				expect(cp.firstKeptEntryId).not.toBe(idAt(fkIdx));
			});

			it("5.5② 窗口内无保留工具（保留工具全在窗口外）：回落切片最后一条 user 消息", () => {
				const outsideOnly = keptPairs.filter((p) => p.messageIndex < w);
				expect(outsideOnly.length).toBeGreaterThan(0);

				const cp = deriveCutPoint(slice, outsideOnly);
				const expected = lastUserIndex(slice);
				expect(expected).toBeGreaterThan(0);
				expect(cp.cutPointSource).toBe("last-user");
				expect(cp.cutIndex).toBe(expected);
				expect(cp.cutIndex).toBeLessThan(w);
				expect(cp.firstKeptEntryId).toBe(idAt(expected));
			});

			it("5.5③ 切片无 user 消息：切点回退切片首 entry + console.warn（裁剪实录子集）", () => {
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
				const noUser = slice.filter((e) => (e as any).message?.role !== "user");
				expect(noUser.length).toBeGreaterThan(0);
				expect(lastUserIndex(noUser)).toBe(-1);

				const cp = deriveCutPoint(noUser, []);
				expect(cp.cutPointSource).toBe("slice-head");
				expect(cp.cutIndex).toBe(0);
				expect(cp.firstKeptEntryId).toBe((noUser[0] as any).id as string);
				expect(warnSpy).toHaveBeenCalledTimes(1);
				expect(String(warnSpy.mock.calls[0]?.[0])).toContain("无 user 消息");
				vi.restoreAllMocks();
			});

			it("5.9a 窗口外保留工具不参与切点：cutIndex 落在窗口内且避开窗外全部保留工具与保护文档", () => {
				const cp = deriveCutPoint(slice, keptPairs);
				const keptInWindow = keptPairs.filter((p) => p.messageIndex >= w);
				const minKept = Math.min(...keptInWindow.map((p) => p.messageIndex));
				expect(cp.cutIndex).toBe(minKept);

				// 窗口外保留工具（verdict=keep 但 messageIndex < w）的条目均不得成为切点
				const outsideIdx = new Set(keptPairs.filter((p) => p.messageIndex < w).map((p) => p.messageIndex));
				expect(outsideIdx.has(cp.cutIndex)).toBe(false);
				// 保护文档 read（fixture.protectedReads，无 verdict 不在保留集）同样不钉切点
				const protectedIdx = new Set((fixtureRec as FixtureRecord).protectedReads.map((r) => r.sliceIndex));
				expect(protectedIdx.has(cp.cutIndex)).toBe(false);
				expect(cp.cutIndex).not.toBe(fkIdx);
				expect(minKept).toBeGreaterThanOrEqual(w);
			});
		},
	);
}
