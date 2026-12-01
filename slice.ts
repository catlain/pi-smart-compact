/**
 * branchEntries 切片 — Phase 1/2 共用输入（design D1/D2）
 *
 * 切片规则：用 getLatestCompactionEntry 定位上次 compaction entry 作为边界
 * （不看 fromHook——pi 内置写的和本扩展写的都认），返回其后的全部 entries；
 * 无 compaction entry（首次压缩）时返回全部。
 */
import { getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "./types.js";

/**
 * 取上次 compaction entry 之后到分支结尾的全部 entries。
 *
 * @param branchEntries 完整分支 entries（event.branchEntries）
 * @returns 切片结果：上次 compaction entry 之后的所有 entries；首次压缩返回原数组
 */
export function sliceAfterLatestCompaction(branchEntries: SessionEntry[]): SessionEntry[] {
	const compactionEntry = getLatestCompactionEntry(branchEntries);
	if (!compactionEntry) {
		return branchEntries;
	}
	const idx = branchEntries.findIndex((entry) => entry.id === compactionEntry.id);
	// 防御：entry 不在传入数组内（异常形态）时退回全量，不做部分切片
	if (idx === -1) {
		return branchEntries;
	}
	return branchEntries.slice(idx + 1);
}
