/**
 * readFiles / modifiedFiles 双字段继承接管（design D5）。
 *
 * pi 对 fromHook=true 的 entry 不继承 details（compaction.js:21 官方设计：
 * extensions manage their own details），内置继承的是 readFiles 与 modifiedFiles
 * 两个字段（compaction.js:24-29，写入形态见 :723 details: { readFiles, modifiedFiles }）。
 * 因此 smart-compact 在生成 compaction 产物时自行维护双字段继承，与 pi 内置形态同构。
 */
import type { CompactionEntry, PreparationData } from "./types.js";

export interface InheritedFileLists {
	readFiles: string[];
	modifiedFiles: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** 只收字符串成员（脏元素丢弃，类型契约 details.readFiles: string[]） */
function sanitizeStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

/**
 * 从上次 compaction entry 读继承段（D5 第 2 步）。
 * 无 details / 缺字段 / 类型不符 → 视为空数组（兼容 pi 内置 entry 无自定义 details
 * 的情形与首次压缩）。不看 fromHook——pi 内置写的和 smart-compact 自己写的都要认。
 */
export function readInheritedFileLists(
	prevCompaction?: CompactionEntry | null,
): InheritedFileLists {
	const details = isRecord(prevCompaction?.details) ? prevCompaction.details : undefined;
	return {
		readFiles: sanitizeStringArray(details?.readFiles),
		modifiedFiles: sanitizeStringArray(details?.modifiedFiles),
	};
}

/**
 * 继承段与本次 fileOps 合并（D5 第 3 步）：
 * - modifiedFiles = 继承段.modifiedFiles ∪ fileOps.edited ∪ fileOps.written
 * - readFiles = (继承段.readFiles ∪ fileOps.read) 剔除 modifiedFiles 成员
 *   （分区语义对齐内置 computeFileLists，compaction/utils.js:58：被改过的文件只进 modifiedFiles）
 * - 两数组继承段在前、本次段在后、去重、不做字母序排序（有意偏离内置 .sort()，
 *   保留激活序——对齐 context-restore「数组序即激活序」的预算截断方向）
 */
export function computeInheritedFileLists(
	inherited: InheritedFileLists,
	fileOps?: PreparationData["fileOps"],
): InheritedFileLists {
	const readOp = fileOps?.read instanceof Set ? fileOps.read : new Set<string>();
	const editedOp = fileOps?.edited instanceof Set ? fileOps.edited : new Set<string>();
	const writtenOp = fileOps?.written instanceof Set ? fileOps.written : new Set<string>();

	const modifiedFiles: string[] = [];
	const seenModified = new Set<string>();
	for (const f of [...inherited.modifiedFiles, ...editedOp, ...writtenOp]) {
		if (!seenModified.has(f)) {
			seenModified.add(f);
			modifiedFiles.push(f);
		}
	}

	const readFiles: string[] = [];
	const seenRead = new Set<string>();
	for (const f of [...inherited.readFiles, ...readOp]) {
		if (seenModified.has(f)) continue; // 被改过的文件只进 modifiedFiles
		if (!seenRead.has(f)) {
			seenRead.add(f);
			readFiles.push(f);
		}
	}

	return { readFiles, modifiedFiles };
}
