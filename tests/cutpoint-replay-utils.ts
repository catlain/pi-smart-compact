/**
 * 实录切点回归的 fixture 定位与切片重放工具（自 file-ops.cutpoint-pinned-regression.test.ts
 * 提取，shepherd 文件行数阈值）。
 *
 * fixture：distill 导出的两个真实「钉住」案例元数据（.pi/tmp/01a28310-pinning-fixture-x3k9.json，
 * 只读）；实录条目来自 fixture 记录的原始 session .jsonl（~/.pi/agent/sessions/，append-only）。
 * 切片重放与导出脚本同款：tokensBefore 定位压缩条目 → 沿 parentId 回溯分支 →
 * 「上一压缩 → 本压缩」之间；已与 fixture.slice 的 id 序列逐条比对一致。
 * 保留集口径：按当时 verdict（compactionDetails.retainedToolCallIds）筛，不用「全部非保护
 * 工具」近似——保护文档读取进批次前已被排除，不在 verdict 清单内。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { estimateTokens } from "@pi-atelier/shared-utils";
import { RETENTION_WINDOW_TOKENS } from "../prompts.js";
import type { SessionEntry, ToolPair } from "../types.js";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));

/** fixture 元数据（distill 导出，只读） */
const FIXTURE_PATH = join(TESTS_DIR, "..", "..", ".pi", "tmp", "01a28310-pinning-fixture-x3k9.json");
const SESSIONS_ROOT = join(homedir(), ".pi", "agent", "sessions");

export interface FixtureRecord {
	compactionEntryId: string;
	compactionDetails: {
		tokensBefore: number;
		firstKeptEntryId: string | null;
		/** Phase 2 verdict = keep 的 toolCall id 清单（保留集口径源） */
		retainedToolCallIds: string[];
		/** verdict = drop 的 toolCall id 清单（与 retained 无交集） */
		droppedToolCallIds: string[];
	};
	sliceLen: number;
	protectedReads: { sliceIndex: number; entryId: string; toolCallId: string; path: string }[];
	slice: { id: string }[];
}

export function findFixtureRecord(sampleId: string): FixtureRecord | null {
	if (!existsSync(FIXTURE_PATH)) return null;
	const all = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Record<string, FixtureRecord>;
	return all[sampleId] ?? null;
}

export function findSessionFile(root: string, prefix: string): string | null {
	if (!existsSync(root)) return null;
	const re = new RegExp(`_${prefix}[0-9a-f-]*\\.jsonl$`);
	for (const f of readdirSync(root, { recursive: true })) {
		const s = String(f);
		if (re.test(s)) return join(root, s);
	}
	return null;
}

export const sampleSessionsRoot = SESSIONS_ROOT;

/** 沿 parentId 从压缩条目回溯出当时的分支，取「上一压缩 → 本压缩」之间的切片（与导出脚本同款） */
export function replaySlice(rawText: string, tokensBefore: number): SessionEntry[] {
	const all: SessionEntry[] = [];
	for (const line of rawText.split("\n")) {
		const t = line.trim();
		if (!t) continue;
		try {
			all.push(JSON.parse(t) as SessionEntry);
		} catch {
			/* 坏行跳过（与导出脚本同款） */
		}
	}
	const target = all.find((e) => (e as any).type === "compaction" && (e as any).tokensBefore === tokensBefore);
	if (!target) throw new Error(`replay: no compaction entry with tokensBefore=${tokensBefore}`);
	const byId = new Map<string, SessionEntry>(all.map((e) => [(e as any).id as string, e]));
	const branch: SessionEntry[] = [];
	let cur: SessionEntry | undefined = target;
	while (cur) {
		branch.push(cur);
		const pid = (cur as any).parentId as string | null;
		cur = pid ? byId.get(pid) : undefined;
	}
	branch.reverse();
	const targetIdx = branch.length - 1;
	let prev = -1;
	for (let i = targetIdx - 1; i >= 0; i--) {
		if ((branch[i] as any).type === "compaction") {
			prev = i;
			break;
		}
	}
	return branch.slice(prev + 1, targetIdx);
}

/** 保留窗口起点（与 file-ops.deriveCutPoint 同款口径：从末尾累加，跨线那条计入窗口） */
export function windowStart(entries: SessionEntry[]): number {
	let sum = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		sum += estimateTokens(JSON.stringify(entries[i]));
		if (sum > RETENTION_WINDOW_TOKENS) return i;
	}
	return 0;
}

/**
 * 保留集 = Phase 2 verdict 为 keep 的工具对（fixture `compactionDetails.retainedToolCallIds`，
 * 确定性构造，不 mock、不调 LLM）；保护文档读取在进批次前已被排除（无 verdict，不在列表内）。
 */
export function buildKeptPairs(entries: SessionEntry[], retainedIds: Set<string>): ToolPair[] {
	const pairs: ToolPair[] = [];
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i] as any;
		if (e?.type !== "message" || e.message?.role !== "assistant" || !Array.isArray(e.message.content)) continue;
		for (const b of e.message.content) {
			if (b?.type !== "toolCall" || typeof b.id !== "string" || !retainedIds.has(b.id)) continue;
			pairs.push({ toolCallId: b.id, toolName: String(b.name ?? ""), argsSummary: "", resultText: "", messageIndex: i });
		}
	}
	return pairs;
}

export function lastUserIndex(entries: SessionEntry[]): number {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as any;
		if (e?.type === "message" && e.message?.role === "user") return i;
	}
	return -1;
}
