/**
 * manifest 读取 — context-manager 淘汰集合消费方（design D4/D6/D7）
 *
 * 数据源：`distill/<sid>/manifest.json`（路径经 shared-utils 单一事实源）。
 * 过滤集 = agingDeleted ∪ manuallyDeleted（distilled 为旧机制遗留字段，不纳入）。
 * fail-open：任何读取/解析失败视为空淘汰集合，不重试、不中断压缩。
 */
import { readFileSync } from "node:fs";
import { getContextManifestPath } from "@pi-atelier/shared-utils/context-manifest";

/**
 * sid 解析（两步 fallback，design D4）：
 * ctx.sessionManager.getSessionId() 优先 → PI_SESSION_ID 兜底 → 空串（路径层落 anon/）。
 * 每一步独立 try/catch，任何异常按空串处理。
 */
export function resolveManifestSessionId(ctx: unknown): string {
	try {
		const sid = (
			ctx as { sessionManager?: { getSessionId?: () => string | undefined } }
		)?.sessionManager?.getSessionId?.();
		if (typeof sid === "string" && sid) return sid;
	} catch {
		// getSessionId 抛异常 → 落到 env 兜底
	}
	try {
		const env = process.env["PI_SESSION_ID"];
		if (env) return env;
	} catch {
		// 环境变量读取异常 → 空串
	}
	return "";
}

/**
 * 读取淘汰集合（agingDeleted ∪ manuallyDeleted）。
 * manifest 缺失 / 不可读 / 坏 JSON / 字段缺失或类型不符 → 空集合（fail-open）。
 */
export function loadEvictedToolCallIds(sessionId: string): Set<string> {
	const empty = new Set<string>();
	let raw: string;
	try {
		raw = readFileSync(getContextManifestPath(sessionId), "utf-8");
	} catch {
		return empty;
	}

	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return empty;
	}

	const record = data as Record<string, unknown> | null;
	const agingDeleted = record?.["agingDeleted"];
	const manuallyDeleted = record?.["manuallyDeleted"];
	if (!Array.isArray(agingDeleted) || !Array.isArray(manuallyDeleted)) {
		return empty;
	}

	return new Set([
		...agingDeleted.filter((id): id is string => typeof id === "string"),
		...manuallyDeleted.filter((id): id is string => typeof id === "string"),
	]);
}
