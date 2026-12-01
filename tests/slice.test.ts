import { describe, expect, it } from "vitest";
import { sliceAfterLatestCompaction } from "../slice.js";
import type { SessionEntry } from "../types.js";

/** 构造一条消息 entry（SessionEntry 包装形态） */
function msgEntry(id: string, role: string, content: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role, content },
	} as any as SessionEntry;
}

/** 构造一条 compaction entry */
function compEntry(id: string): SessionEntry {
	return {
		type: "compaction",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		summary: "旧的总结",
		firstKeptEntryId: "e2",
		tokensBefore: 1000,
	};
}

describe("sliceAfterLatestCompaction", () => {
	it("含 compaction entry 时：返回该 entry 之后的全部 entries", () => {
		const entries: SessionEntry[] = [
			msgEntry("e1", "user", "早期消息"),
			compEntry("c1"),
			msgEntry("e2", "user", "压缩后消息 A"),
			msgEntry("e3", "assistant", "压缩后消息 B"),
		];
		const sliced = sliceAfterLatestCompaction(entries);
		expect(sliced).toHaveLength(2);
		expect(sliced.map((e) => e.id)).toEqual(["e2", "e3"]);
	});

	it("首次压缩（无 compaction entry）时：返回全部 entries", () => {
		const entries: SessionEntry[] = [
			msgEntry("e1", "user", "消息 A"),
			msgEntry("e2", "assistant", "消息 B"),
		];
		const sliced = sliceAfterLatestCompaction(entries);
		expect(sliced).toHaveLength(2);
		expect(sliced.map((e) => e.id)).toEqual(["e1", "e2"]);
	});

	it("compaction entry 本身不混入切片结果", () => {
		const entries: SessionEntry[] = [
			msgEntry("e1", "user", "早期消息"),
			compEntry("c1"),
			msgEntry("e2", "user", "压缩后消息"),
		];
		const sliced = sliceAfterLatestCompaction(entries);
		expect(sliced.some((e) => e.type === "compaction")).toBe(false);
		expect(sliced.some((e) => e.id === "c1")).toBe(false);
	});

	it("空数组输入返回空数组", () => {
		expect(sliceAfterLatestCompaction([])).toEqual([]);
	});

	it("存在多个 compaction entry 时以最后一个为边界", () => {
		const entries: SessionEntry[] = [
			compEntry("c1"),
			msgEntry("e1", "user", "第一次压缩后"),
			compEntry("c2"),
			msgEntry("e2", "user", "第二次压缩后"),
		];
		const sliced = sliceAfterLatestCompaction(entries);
		expect(sliced.map((e) => e.id)).toEqual(["e2"]);
	});
});
