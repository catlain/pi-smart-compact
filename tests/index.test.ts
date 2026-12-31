import { describe, it, expect, vi, beforeEach } from "vitest";

// 命令测试（session_before_compact 事件测试已拆至 index.compact-event / index.compact-phase2）
// mock 工厂必须同步内联：async 工厂经动态 import 的 index.js 侧不命中 mock（vitest registry 只对同步工厂生效）
vi.mock("../config.js", () => ({
	getSmartCompactConfig: vi.fn(() => ({ enabled: true, thinkingTruncateChars: 500, toolCallTruncateChars: 1000, toolResultTruncateChars: 2000, filterBatchSize: 20, intentSummaryMaxTokens: 1000 })),
	setSmartCompactConfig: vi.fn(() => ({ enabled: true })),
	migrateLegacyConfig: vi.fn(),
}));
vi.mock("@pi-atelier/shared-utils/llm", () => ({
	createLLMCaller: vi.fn(() => vi.fn(async () => "llm response")),
}));
vi.mock("../manifest.js", () => ({
	resolveManifestSessionId: vi.fn(() => ""),
	loadEvictedToolCallIds: vi.fn(() => new Set<string>()),
	mergeRetentionReset: vi.fn(),
}));

import { setSmartCompactConfig } from "../config.js";
import { mkCtx, mkPi, loadExtension } from "./test-utils.js";

describe("smart-compact 命令", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("/smart-compact 命令", () => {
		it("设置 forceRun 并调用 ctx.compact()", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact"].handler;
			const ctx = mkCtx();
			await handler("", ctx);
			expect(ctx.compact).toHaveBeenCalled();
		});

		it("compact 不可用时不抛异常", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact"].handler;
			const ctx = mkCtx({ compact: undefined as any });
			await handler("", ctx);
			// 应该不抛异常，forceRun 被重置
			expect(true).toBe(true);
		});
	});

	describe("/smart-compact-config 命令", () => {
		it("on — 开启自动接管", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("auto", ctx);
			expect(setSmartCompactConfig).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
			expect(ctx.ui.notify).toHaveBeenCalled();
		});

		it("auto — 兼容别名（≡ on）", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("on", ctx);
			expect(setSmartCompactConfig).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
		});

		it("off — 关闭自动接管", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("manual", ctx);
			expect(setSmartCompactConfig).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
		});

		it("manual — 兼容别名（≡ off）", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("off", ctx);
			expect(setSmartCompactConfig).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
		});

		it("无参数 — 显示当前状态", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("", ctx);
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("smart-compact"), "info");
			// 4.3：回执含 intentSummaryMaxTokens 当前值（mock 配置显式值）与可设项
			const msg = (ctx.ui.notify as any).mock.calls[0][0] as string;
			expect(msg).toContain("intentSummaryMaxTokens = 1000");
			expect(msg).toContain("intent-tokens <N>");
		});

		it("intent-tokens 1500 — 合法值写入并回执下次压缩即生效", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("intent-tokens 1500", ctx);
			expect(setSmartCompactConfig).toHaveBeenCalledWith(expect.objectContaining({ intentSummaryMaxTokens: 1500 }));
			const msg = (ctx.ui.notify as any).mock.calls[0][0] as string;
			expect(msg).toContain("下一次压缩即生效");
			expect(msg).toContain("无需 /reload");
		});

		it("intent-tokens 0 — 低于下界拒绝，配置不变", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("intent-tokens 0", ctx);
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("[200, 8000]"), "error");
			expect(setSmartCompactConfig).not.toHaveBeenCalled();
		});

		it("intent-tokens -5 — 负数拒绝，配置不变", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("intent-tokens -5", ctx);
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("[200, 8000]"), "error");
			expect(setSmartCompactConfig).not.toHaveBeenCalled();
		});

		it("intent-tokens abc — 非数字拒绝，配置不变", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("intent-tokens abc", ctx);
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("[200, 8000]"), "error");
			expect(setSmartCompactConfig).not.toHaveBeenCalled();
		});

		it("intent-tokens 99999 — 超上界拒绝，配置不变", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("intent-tokens 99999", ctx);
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("[200, 8000]"), "error");
			expect(setSmartCompactConfig).not.toHaveBeenCalled();
		});

		it("intent-tokens 缺值（裸键）— 报错并回执用法，配置不变", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("intent-tokens", ctx);
			const msg = (ctx.ui.notify as any).mock.calls[0][0] as string;
			expect(msg).toContain("无法识别的参数");
			expect(msg).toContain("intent-tokens <N>"); // 回执附用法（可设项清单）
			expect(setSmartCompactConfig).not.toHaveBeenCalled();
		});

		it("未知键 — 报错并回执用法，配置不变", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("unknown-key 1", ctx);
			const msg = (ctx.ui.notify as any).mock.calls[0][0] as string;
			expect(msg).toContain("无法识别的参数");
			expect(msg).toContain("intent-tokens <N>");
			expect(setSmartCompactConfig).not.toHaveBeenCalled();
		});

		it("intent-tokens 1500 extra（三 token）— 报错并回执用法，配置不变", async () => {
			const pi = mkPi();
			await loadExtension(pi);
			const handler = (pi as any)._commands["smart-compact-config"].handler;
			const ctx = mkCtx();
			await handler("intent-tokens 1500 extra", ctx);
			const msg = (ctx.ui.notify as any).mock.calls[0][0] as string;
			expect(msg).toContain("无法识别的参数");
			expect(msg).toContain("intent-tokens <N>");
			expect(setSmartCompactConfig).not.toHaveBeenCalled();
		});
	});
});
