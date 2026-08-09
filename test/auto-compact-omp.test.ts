import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type AssistantMessage, isContextOverflow, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROACTIVE_COMPACTION_ERROR_PREFIX, ProactiveCompactionController } from "../extensions/auto-compact.ts";
import type { CliproxyCodexStreamSimple } from "../extensions/codex-stream.ts";

// Settings state the OMP host would persist behind its path-based proxy.
const ompState = vi.hoisted(() => ({ enabled: true, reserveTokens: 65536 }));

// The @earendil-works/pi-coding-agent module exactly as Oh My Pi v17 exposes it:
// SettingsManager is a static shim whose create() returns a Promise of a
// Settings proxy (path-based get(), no reload(), no getCompactionSettings()).
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const original = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...original,
		SettingsManager: {
			create(_cwd: string, _agentDir?: string) {
				return Promise.resolve({
					get(path: string) {
						if (path === "compaction.enabled") return ompState.enabled;
						if (path === "compaction.reserveTokens") return ompState.reserveTokens;
						return undefined;
					},
				});
			},
			inMemory() {
				return {};
			},
		},
	};
});

const CONTEXT_WINDOW = 372000;
const RESERVE_TOKENS = 65536;
const THRESHOLD = CONTEXT_WINDOW - RESERVE_TOKENS;

function assistantMessage(totalTokens: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } }],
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
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

describe("proactive compaction controller on Oh My Pi", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	function setup() {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-omp-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-omp-cwd-"));
		tempDirs.push(agentDir, cwd);

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
				handlers.set(event, handler),
		} as unknown as ExtensionAPI; // mock boundary: narrower shape than ExtensionAPI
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
			getContextUsage: () => ({ tokens: THRESHOLD + 1, contextWindow: CONTEXT_WINDOW, percent: 82.4 }),
		} as unknown as ExtensionContext;

		const baseResult = {} as ReturnType<CliproxyCodexStreamSimple>;
		const wrapped = controller.wrapStreamSimple(() => baseResult);
		return { controller, ctx, handlers, model, wrapped, baseResult };
	}

	// The OMP shim settles create() asynchronously; flush the microtask queue
	// until the adapter has drained the resolved Settings proxy.
	async function flushMicrotasks(): Promise<void> {
		for (let i = 0; i < 4; i++) {
			await Promise.resolve();
		}
	}

	it("adapts to the OMP Settings proxy and schedules compaction", async () => {
		ompState.enabled = true;
		ompState.reserveTokens = RESERVE_TOKENS;
		const { controller, ctx, handlers, model, wrapped } = setup();

		handlers.get("session_start")?.({}, ctx);
		await flushMicrotasks();

		expect(controller.getCompactionSettings()).toMatchObject({ enabled: true, reserveTokens: RESERVE_TOKENS });

		await handlers.get("turn_end")?.({ message: assistantMessage(THRESHOLD + 1), toolResults: [{}] }, ctx);
		const proactiveStream = wrapped(model, { messages: [] });
		const error = await proactiveStream.result();
		expect(error.stopReason).toBe("error");
		expect(error.errorMessage).toBe(`${PROACTIVE_COMPACTION_ERROR_PREFIX} (${THRESHOLD + 1} > ${THRESHOLD})`);
		expect(isContextOverflow(error, CONTEXT_WINDOW)).toBe(true);
	});

	it("respects OMP compaction.enabled=false", async () => {
		ompState.enabled = false;
		ompState.reserveTokens = RESERVE_TOKENS;
		const { ctx, handlers, model, wrapped, baseResult } = setup();

		handlers.get("session_start")?.({}, ctx);
		await flushMicrotasks();

		await handlers.get("turn_end")?.({ message: assistantMessage(THRESHOLD + 1), toolResults: [{}] }, ctx);
		expect(wrapped(model, { messages: [] })).toBe(baseResult);
	});
});
