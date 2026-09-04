import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type AssistantMessage, isContextOverflow, type Model } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	PROACTIVE_COMPACTION_ERROR_PREFIX,
	ProactiveCompactionController,
	resolveCompactionSessionId,
	shouldScheduleProactiveCompaction,
} from "../extensions/auto-compact.ts";
import type { CliproxyCodexStreamSimple } from "../extensions/codex-stream.ts";

const CONTEXT_WINDOW = 372000;
const RESERVE_TOKENS = 65536;
const THRESHOLD = CONTEXT_WINDOW - RESERVE_TOKENS;

function assistantMessage(
	totalTokens: number,
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
	return {
		role: "assistant",
		content:
			stopReason === "toolUse"
				? [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } }]
				: [{ type: "text", text: "done" }],
		api: "openai-codex-responses",
		provider: "cliproxyapi",
		model: "gpt-5.6-sol",
		usage: {
			input: 100,
			output: 20,
			cacheRead: Math.max(0, totalTokens - 120),
			cacheWrite: 0,
			totalTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

describe("proactive compaction threshold", () => {
	it("schedules an over-threshold tool turn", () => {
		expect(
			shouldScheduleProactiveCompaction(assistantMessage(THRESHOLD + 1), THRESHOLD + 1, CONTEXT_WINDOW, {
				enabled: true,
				reserveTokens: RESERVE_TOKENS,
			}),
		).toBe(true);
	});

	it("uses the same strict threshold as pi", () => {
		expect(
			shouldScheduleProactiveCompaction(assistantMessage(THRESHOLD), THRESHOLD, CONTEXT_WINDOW, {
				enabled: true,
				reserveTokens: RESERVE_TOKENS,
			}),
		).toBe(false);
	});

	it("does not interrupt completed responses or disabled compaction", () => {
		expect(
			shouldScheduleProactiveCompaction(assistantMessage(THRESHOLD + 1, "stop"), THRESHOLD + 1, CONTEXT_WINDOW, {
				enabled: true,
				reserveTokens: RESERVE_TOKENS,
			}),
		).toBe(false);
		expect(
			shouldScheduleProactiveCompaction(assistantMessage(THRESHOLD + 1), THRESHOLD + 1, CONTEXT_WINDOW, {
				enabled: false,
				reserveTokens: RESERVE_TOKENS,
			}),
		).toBe(false);
	});
});

describe("proactive compaction controller", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
		vi.restoreAllMocks();
	});

	function setup(enabled = true) {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-cwd-"));
		tempDirs.push(agentDir, cwd);
		const settingsPath = join(agentDir, "settings.json");
		writeFileSync(settingsPath, `${JSON.stringify({ compaction: { enabled, reserveTokens: RESERVE_TOKENS } })}\n`);

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
				handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const closeWebSocketSessions = vi.fn();
		const controller = new ProactiveCompactionController(agentDir, "cliproxyapi", closeWebSocketSessions);
		controller.register(pi);

		const model = {
			id: "gpt-5.6-sol",
			provider: "cliproxyapi",
			api: "openai-codex-responses",
			contextWindow: CONTEXT_WINDOW,
		} as Model<Api>;
		const sessionId = "session-compact-1";
		const ctx = {
			cwd,
			model,
			sessionId,
			sessionManager: { getSessionId: () => sessionId },
			isProjectTrusted: () => false,
			getContextUsage: () => ({ tokens: THRESHOLD + 1, contextWindow: CONTEXT_WINDOW, percent: 82.4 }),
		} as unknown as ExtensionContext;
		handlers.get("session_start")?.({}, ctx);

		const baseResult = {} as ReturnType<CliproxyCodexStreamSimple>;
		const baseStream: CliproxyCodexStreamSimple = () => baseResult;
		const wrapped = controller.wrapStreamSimple(baseStream);
		return { ctx, handlers, model, wrapped, baseResult, settingsPath, closeWebSocketSessions, sessionId, controller };
	}

	it("injects one overflow before the next provider request", async () => {
		const { ctx, handlers, model, wrapped, baseResult, closeWebSocketSessions, sessionId } = setup();
		await handlers.get("turn_end")?.({ message: assistantMessage(THRESHOLD + 1), toolResults: [{}] }, ctx);

		const proactiveStream = wrapped(model, { messages: [] }, { sessionId });
		const error = await proactiveStream.result();
		expect(error.stopReason).toBe("error");
		expect(error.errorMessage).toBe(`${PROACTIVE_COMPACTION_ERROR_PREFIX} (${THRESHOLD + 1} > ${THRESHOLD})`);
		expect(isContextOverflow(error, CONTEXT_WINDOW)).toBe(true);
		expect(closeWebSocketSessions).toHaveBeenCalledWith(sessionId);
		expect(wrapped(model, { messages: [] })).toBe(baseResult);
	});

	it("resets the Codex WebSocket session on session_compact", async () => {
		const { ctx, handlers, closeWebSocketSessions, sessionId } = setup();
		await handlers.get("session_compact")?.({}, ctx);
		expect(closeWebSocketSessions).toHaveBeenCalledWith(sessionId);
	});

	it("ignores session_compact without a resolvable session id", async () => {
		const { handlers, closeWebSocketSessions } = setup();
		await handlers.get("session_compact")?.({}, {} as ExtensionContext);
		expect(closeWebSocketSessions).not.toHaveBeenCalled();
	});

	it("does not let a throwing WebSocket closer break session_compact", async () => {
		const { ctx, handlers, controller } = setup();
		controller.setCloseWebSocketSessions(() => {
			throw new Error("boom");
		});
		expect(() => handlers.get("session_compact")?.({}, ctx)).not.toThrow();
	});

	it("registers the session on OMP hosts that do not implement ctx.isProjectTrusted", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-cwd-"));
		tempDirs.push(agentDir, cwd);
		const settingsPath = join(agentDir, "settings.json");
		writeFileSync(
			settingsPath,
			`${JSON.stringify({ compaction: { enabled: true, reserveTokens: RESERVE_TOKENS } })}\n`,
		);

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
				handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const controller = new ProactiveCompactionController(agentDir, "cliproxyapi");
		controller.register(pi);

		// Oh My Pi session context: no trust prompt, so isProjectTrusted is absent.
		const ompCtx = {
			cwd,
			model: {
				id: "gpt-5.6-sol",
				provider: "cliproxyapi",
				api: "openai-codex-responses",
				contextWindow: CONTEXT_WINDOW,
			},
			getContextUsage: () => ({ tokens: 0, contextWindow: CONTEXT_WINDOW, percent: 0 }),
		} as unknown as ExtensionContext;
		Reflect.deleteProperty(ompCtx as object, "isProjectTrusted");

		expect(() => handlers.get("session_start")?.({}, ompCtx)).not.toThrow();
		expect(controller.getCompactionSettings()).toMatchObject({ enabled: true, reserveTokens: RESERVE_TOKENS });
	});

	it("does not inject the pending overflow into compaction summarization", async () => {
		const { ctx, handlers, model, wrapped, baseResult } = setup();
		await handlers.get("turn_end")?.({ message: assistantMessage(THRESHOLD + 1), toolResults: [{}] }, ctx);

		await handlers.get("session_before_compact")?.({}, ctx);
		expect(wrapped(model, { messages: [] })).toBe(baseResult);
	});

	it("reloads settings before scheduling", async () => {
		const { ctx, handlers, model, wrapped, baseResult, settingsPath } = setup();
		writeFileSync(
			settingsPath,
			`${JSON.stringify({ compaction: { enabled: false, reserveTokens: RESERVE_TOKENS } })}\n`,
		);

		await handlers.get("turn_end")?.({ message: assistantMessage(THRESHOLD + 1), toolResults: [{}] }, ctx);
		expect(wrapped(model, { messages: [] })).toBe(baseResult);
	});

	it("ignores other providers", async () => {
		const { ctx, handlers, model, wrapped, baseResult } = setup();
		const message = { ...assistantMessage(THRESHOLD + 1), provider: "other" };

		await handlers.get("turn_end")?.({ message, toolResults: [{}] }, ctx);
		expect(wrapped(model, { messages: [] })).toBe(baseResult);
	});

	it("supports OMP settings managers returned asynchronously", async () => {
		const manager = {
			get(key: string) {
				return key === "compaction.enabled" ? true : key === "compaction.reserveTokens" ? 24000 : undefined;
			},
		};
		vi.spyOn(SettingsManager, "create").mockReturnValue(Promise.resolve(manager) as unknown as SettingsManager);

		const agentDir = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-cwd-"));
		tempDirs.push(agentDir, cwd);
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
				handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const controller = new ProactiveCompactionController(agentDir, "cliproxyapi");
		controller.register(pi);

		const ctx = {
			cwd,
			isProjectTrusted: () => true,
		} as unknown as ExtensionContext;
		await handlers.get("session_start")?.({}, ctx);

		expect(controller.getCompactionSettings()).toEqual({
			enabled: true,
			reserveTokens: 24000,
		});
	});

	it("retains last known settings when a later reload or read fails", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-cwd-"));
		tempDirs.push(agentDir, cwd);

		const state = {
			enabled: true,
			reserveTokens: 20000,
			shouldThrow: false,
		};
		const manager = {
			async reload() {
				if (state.shouldThrow) {
					throw new Error("disk failure");
				}
			},
			getCompactionSettings() {
				if (state.shouldThrow) {
					throw new Error("read failure");
				}
				return {
					enabled: state.enabled,
					reserveTokens: state.reserveTokens,
				};
			},
		};
		vi.spyOn(SettingsManager, "create").mockReturnValue(manager as unknown as SettingsManager);

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
				handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const controller = new ProactiveCompactionController(agentDir, "cliproxyapi");
		controller.register(pi);

		const model = {
			id: "gpt-5.6-sol",
			provider: "cliproxyapi",
			api: "openai-codex-responses",
			contextWindow: CONTEXT_WINDOW,
		} as Model<Api>;
		const ctx = {
			cwd,
			model,
			isProjectTrusted: () => true,
			getContextUsage: () => ({ tokens: CONTEXT_WINDOW - 10000, contextWindow: CONTEXT_WINDOW, percent: 90 }),
		} as unknown as ExtensionContext;

		await handlers.get("session_start")?.({}, ctx);
		expect(controller.getCompactionSettings()).toEqual({ enabled: true, reserveTokens: 20000 });

		state.shouldThrow = true;
		await expect(
			handlers.get("turn_end")?.({ message: assistantMessage(CONTEXT_WINDOW - 10000), toolResults: [{}] }, ctx),
		).resolves.toBeUndefined();
		expect(controller.getCompactionSettings()).toEqual({ enabled: true, reserveTokens: 20000 });
	});

	it("falls back safely when SettingsManager.create throws", async () => {
		vi.spyOn(SettingsManager, "create").mockImplementation(() => {
			throw new Error("permission denied");
		});

		const agentDir = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-cwd-"));
		tempDirs.push(agentDir, cwd);
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
				handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const controller = new ProactiveCompactionController(agentDir, "cliproxyapi");
		controller.register(pi);

		const ctx = { cwd, isProjectTrusted: () => true } as unknown as ExtensionContext;
		await handlers.get("session_start")?.({}, ctx);
		expect(controller.getCompactionSettings()).toBeUndefined();
	});

	it("falls back safely when SettingsManager.create returns an unsupported object", async () => {
		vi.spyOn(SettingsManager, "create").mockReturnValue({} as unknown as SettingsManager);

		const agentDir = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-auto-compact-cwd-"));
		tempDirs.push(agentDir, cwd);
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
				handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const controller = new ProactiveCompactionController(agentDir, "cliproxyapi");
		controller.register(pi);

		const ctx = { cwd, isProjectTrusted: () => true } as unknown as ExtensionContext;
		await handlers.get("session_start")?.({}, ctx);
		expect(controller.getCompactionSettings()).toBeUndefined();
	});
});

describe("resolveCompactionSessionId", () => {
	it("prefers sessionManager.getSessionId over a stale sessionId field", () => {
		expect(
			resolveCompactionSessionId({
				sessionId: "stale",
				sessionManager: { getSessionId: () => "live-session" },
			}),
		).toBe("live-session");
	});

	it("falls back to sessionId property when sessionManager is absent", () => {
		expect(resolveCompactionSessionId({ sessionId: "direct-session" })).toBe("direct-session");
	});

	it("returns undefined when source is missing or fields are empty", () => {
		expect(resolveCompactionSessionId()).toBeUndefined();
		expect(resolveCompactionSessionId({})).toBeUndefined();
		expect(resolveCompactionSessionId({ sessionId: "   " })).toBeUndefined();
		expect(resolveCompactionSessionId({ sessionManager: { getSessionId: () => "" } })).toBeUndefined();
	});
});
