/**
 * 保护文档不进 Phase 2 保留判定（design D4；tasks 5.3）
 *
 * 全链真实：tool-filter 模块零 mock —— collectToolPairs / filterTools / index handler 真实运行，
 * 仅 mock config / manifest / LLM 调用层（批 2 并入项：不 mock tool-filter 的用例）。
 *
 * 断言口径（design D4）：
 * - 不进批次：LLM 判定 prompt 不含保护文档 toolCallId / 路径（未被这些 toolCallId 调用）
 * - 不进保留集：retainedToolCallIds / droppedToolCallIds 不含保护 id（被排除对没有 verdict）
 * - 不参与切点推导：firstKeptEntryId 不落在保护文档读取所在 entry
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { collectToolPairs, filterTools } from "../tool-filter.js";
import { getSmartCompactConfig } from "../config.js";
import { createLLMCaller } from "@pi-atelier/shared-utils/llm";
import { mkCtx, mkPi, loadExtension, mkEntry, ENABLED_CONFIG } from "./test-utils.js";

vi.mock("../config.js", () => ({
	getSmartCompactConfig: vi.fn(),
	setSmartCompactConfig: vi.fn(),
	migrateLegacyConfig: vi.fn(),
}));
vi.mock("../manifest.js", () => ({
	resolveManifestSessionId: vi.fn(() => ""),
	loadEvictedToolCallIds: vi.fn(() => new Set<string>()),
	mergeRetentionReset: vi.fn(),
}));
vi.mock("@pi-atelier/shared-utils/llm", () => ({
	createLLMCaller: vi.fn(),
}));

/** 保护文档三类路径形态（shared-utils isConstitutionalDocPath 单源真实判定） */
const PROTECTED = [
	{ id: "tc-skill", path: "C:/Users/Administrator/.pi/agent/skills/code-graph/SKILL.md" },
	{ id: "tc-change", path: "C:/Users/Administrator/.pi/agent/git/github.com/catlain/openspec/changes/demo/design.md" },
	{ id: "tc-note", path: "C:/Users/Administrator/.pi/agent/git/github.com/catlain/docs/agent/designs/smart-compact.md" },
];

/** read 调用 + 结果配对 fixture（mock 铁锚：toolCall 块标识字段为 id，toolResult 为独立消息） */
function mkRead(id: string, path: string): any[] {
	return [
		mkEntry(`${id}-call`, { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }] }),
		mkEntry(`${id}-result`, { role: "toolResult", toolCallId: id, isError: false, content: "file content" }),
	];
}

/** 切片：3 个保护文档读取（头部）+ 普通 read + bash + 尾部 user */
function mkBranchEntries(): any[] {
	return [
		mkEntry("e0", { role: "user", content: "帮我看下项目结构" }),
		...mkRead("tc-skill", PROTECTED[0].path),
		...mkRead("tc-change", PROTECTED[1].path),
		...mkRead("tc-note", PROTECTED[2].path),
		...mkRead("tc-src", "src/a.ts"),
		mkEntry("tc-bash-x-call", { role: "assistant", content: [{ type: "toolCall", id: "tc-bash-x", name: "bash", arguments: { command: "ls src" } }] }),
		mkEntry("tc-bash-x-result", { role: "toolResult", toolCallId: "tc-bash-x", isError: false, content: "a.ts\nb.ts" }),
		mkEntry("e-last", { role: "user", content: "继续" }),
	];
}

/** LLM 层调用收集（Phase 1 意图第 1 次，Phase 2 判定第 2 次） */
const llmCalls: { system: string; user: string }[] = [];

let handler: (evt: any, ctx: unknown) => Promise<any>;

beforeEach(async () => {
	vi.clearAllMocks();
	llmCalls.length = 0;
	vi.mocked(getSmartCompactConfig).mockReturnValue(ENABLED_CONFIG as any);
	let n = 0;
	vi.mocked(createLLMCaller).mockImplementation(() =>
		(async (system: string, user: string) => {
			llmCalls.push({ system, user });
			n++;
			// 第 1 次 = Phase 1 意图；第 2 次 = Phase 2 判定（本地索引 0→tc-src keep、1→tc-bash drop）
			return n === 1
				? "端到端意图总结。"
				: '[{"toolCallId":"0","keep":true,"reason":"need"},{"toolCallId":"1","keep":false,"reason":"stale"}]';
		}) as any,
	);
	const pi = mkPi();
	await loadExtension(pi);
	handler = (pi as any)._handlers["session_before_compact"];
});

// ── 端到端：批次入口过滤在真实调用链上生效 ──

describe("Phase 2 端到端（collectToolPairs + filterTools 真实链）", () => {
	it("保护文档读取整体退出判定：LLM prompt 无其 id/路径，verdict/保留集/切点均不含", async () => {
		const result = await handler(
			{
				preparation: { messagesToSummarize: [{ role: "user", content: "帮我看下项目结构" }], tokensBefore: 30000, firstKeptEntryId: "e0" },
				branchEntries: mkBranchEntries(),
				signal: undefined,
			},
			mkCtx(),
		);

		// Phase 2 判定 prompt（第 2 次调用）：不含保护 id 与保护路径
		expect(llmCalls.length).toBe(2);
		const phase2Prompt = llmCalls[1].user;
		for (const p of PROTECTED) {
			expect(phase2Prompt).not.toContain(p.id);
			expect(phase2Prompt).not.toContain(p.path);
		}
		expect(phase2Prompt).toContain("id=tc-src"); // 批次仅剩普通工具
		expect(phase2Prompt).toContain("id=tc-bash-x");

		const details = result.compaction.details;
		expect(details.excludedProtectedDocCount).toBe(3); // 三类保护路径全部排除
		expect(details.totalTools).toBe(2); // 保护对不计入 totalTools
		expect(details.retainedToolCallIds).toEqual(["tc-src"]);
		expect(details.droppedToolCallIds).toEqual(["tc-bash-x"]);
		for (const p of PROTECTED) {
			expect(details.retainedToolCallIds).not.toContain(p.id); // 被排除对没有 verdict，不进保留集
			expect(details.droppedToolCallIds).not.toContain(p.id);
		}
		// 切点钉在普通 read 所在 entry（"tc-src-call"），不落在任何保护文档读取 entry
		expect(result.compaction.firstKeptEntryId).toBe("tc-src-call");
	});
});

// ── tool-filter 直调：批次排除与 fail-open 边界 ──

describe("collectToolPairs / filterTools 直调（真实模块）", () => {
	it("三类保护路径全部排除并计数；普通对保留 readPath", () => {
		const pairs = collectToolPairs(mkBranchEntries(), ENABLED_CONFIG as any) as any;
		const ids = pairs.map((p: any) => p.toolCallId);
		for (const p of PROTECTED) expect(ids).not.toContain(p.id);
		expect(ids).toEqual(["tc-src", "tc-bash-x"]);
		expect(pairs.excludedProtectedDocCount).toBe(3);
		expect(pairs.find((p: any) => p.toolCallId === "tc-src").readPath).toBe("src/a.ts");
	});

	it("真实 filterTools 收到的判定批次不含保护对：prompt 无保护 id，verdict 仅普通工具", async () => {
		const pairs = collectToolPairs(mkBranchEntries(), ENABLED_CONFIG as any) as any;
		const callLLM = vi.fn(async (_system: string, user: string) =>
			'[{"toolCallId":"0","keep":true,"reason":"need"},{"toolCallId":"1","keep":false,"reason":"stale"}]',
		);
		const verdicts = await filterTools(pairs, "意图", ENABLED_CONFIG as any, callLLM as any);

		const prompt = callLLM.mock.calls.map((c) => c[1]).join("\n");
		for (const p of PROTECTED) expect(prompt).not.toContain(p.id);
		expect(verdicts.map((v) => v.toolCallId)).toEqual(["tc-src", "tc-bash-x"]);
	});

	it("保护排除仅对 read 名下的调用生效：bash（command 含保护路径字样）不排除", () => {
		const entries = [
			mkEntry("u0", { role: "user", content: "看下" }),
			mkEntry("b1-call", { role: "assistant", content: [{ type: "toolCall", id: "tc-cat", name: "bash", arguments: { command: `cat ${PROTECTED[0].path}` } }] }),
			mkEntry("b1-result", { role: "toolResult", toolCallId: "tc-cat", isError: false, content: "..." }),
		];
		const pairs = collectToolPairs(entries, ENABLED_CONFIG as any) as any;
		expect(pairs.map((p: any) => p.toolCallId)).toEqual(["tc-cat"]);
		expect(pairs.excludedProtectedDocCount).toBe(0);
	});

	it("arguments 畸形（非对象）读不到路径：fail-open 保留在批次、不误排除", () => {
		const entries = [
			mkEntry("u0", { role: "user", content: "看下" }),
			mkEntry("t1-call", { role: "assistant", content: [{ type: "toolCall", id: "tc-bad", name: "read", arguments: "not-an-object" }] }),
			mkEntry("t1-result", { role: "toolResult", toolCallId: "tc-bad", isError: false, content: "x" }),
		];
		const pairs = collectToolPairs(entries, ENABLED_CONFIG as any) as any;
		expect(pairs.map((p: any) => p.toolCallId)).toEqual(["tc-bad"]);
		expect(pairs.excludedProtectedDocCount).toBe(0);
	});
});
