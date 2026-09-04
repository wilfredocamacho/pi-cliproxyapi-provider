import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CliproxyCodexStreamSimple } from "./codex-stream.ts";

export const PROACTIVE_COMPACTION_ERROR_PREFIX = "context_length_exceeded: proactive compaction threshold reached";

export interface ProactiveCompactionSettings {
	enabled: boolean;
	reserveTokens: number;
}

/**
 * Unified compaction-settings surface.
 *
 * Pi exposes `SettingsManager.create()` as a synchronous settings manager with
 * `reload()` / `getCompactionSettings()`. Oh My Pi v17 shims `SettingsManager`
 * entirely: its `create()` returns a Promise of a Settings proxy that only
 * offers path-based `get()` reads and needs no reload.
 */
interface CompactionSettingsSource {
	reload(): Promise<void>;
	getCompactionSettings(): ProactiveCompactionSettings;
}

/** Oh My Pi legacy-shim settings proxy (path-based reads). */
interface OmpSettingsProxy {
	get(path: string): unknown;
}

function toCompactionSettingsSource(value: unknown): CompactionSettingsSource | undefined {
	if (value && typeof (value as CompactionSettingsSource).reload === "function") {
		return value as CompactionSettingsSource;
	}
	const omp = value as OmpSettingsProxy;
	if (value && typeof omp.get === "function") {
		return {
			async reload() {
				// The OMP proxy reads the latest persisted state on every get().
			},
			getCompactionSettings() {
				const reserveTokens = omp.get("compaction.reserveTokens");
				return {
					enabled: omp.get("compaction.enabled") === true,
					reserveTokens: typeof reserveTokens === "number" && Number.isFinite(reserveTokens) ? reserveTokens : 0,
				};
			},
		};
	}
	return undefined;
}

export function shouldScheduleProactiveCompaction(
	message: AssistantMessage,
	contextTokens: number,
	contextWindow: number,
	settings: ProactiveCompactionSettings,
): boolean {
	if (!settings.enabled || message.stopReason !== "toolUse") {
		return false;
	}
	if (!message.content.some((block) => block.type === "toolCall")) {
		return false;
	}
	if (!Number.isFinite(contextTokens) || contextTokens <= 0) {
		return false;
	}
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
		return false;
	}
	if (!Number.isFinite(settings.reserveTokens) || settings.reserveTokens < 0) {
		return false;
	}

	return contextTokens > contextWindow - settings.reserveTokens;
}

export function createProactiveCompactionStream(model: Model<Api>, contextTokens: number, threshold: number) {
	const stream = createAssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: `${PROACTIVE_COMPACTION_ERROR_PREFIX} (${contextTokens} > ${threshold})`,
		timestamp: Date.now(),
	};

	queueMicrotask(() => {
		stream.push({ type: "start", partial: output });
		stream.push({ type: "error", reason: "error", error: output });
		stream.end();
	});

	return stream;
}

export class ProactiveCompactionController {
	private settingsSource: CompactionSettingsSource | undefined;
	private pending: { modelKey: string; contextTokens: number; threshold: number } | undefined;

	constructor(
		private readonly agentDir: string,
		private readonly providerId: string,
	) {}

	register(pi: ExtensionAPI): void {
		pi.on("session_start", (_event, ctx) => {
			// Oh My Pi hosts have no project-trust prompt and omit ctx.isProjectTrusted;
			// fall back to trust (Pi's own default when the option is omitted). OMP also
			// shims SettingsManager.create() to return a Promise of its settings proxy,
			// so resolve both host shapes before use.
			const projectTrusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
			const created = SettingsManager.create(ctx.cwd, this.agentDir, { projectTrusted }) as unknown;
			const source = toCompactionSettingsSource(created);
			if (source) {
				this.settingsSource = source;
			} else if (typeof (created as PromiseLike<unknown>)?.then === "function") {
				void (created as PromiseLike<unknown>).then((resolved) => {
					const ompSource = toCompactionSettingsSource(resolved);
					if (ompSource) {
						this.settingsSource = ompSource;
					}
				});
			}
			this.pending = undefined;
		});

		pi.on("session_shutdown", () => {
			this.settingsSource = undefined;
			this.pending = undefined;
		});

		pi.on("session_before_compact", () => {
			// Compaction summaries use the same provider stream. Clear the synthetic
			// overflow before pi invokes the summarizer so it cannot abort compaction.
			this.pending = undefined;
		});

		pi.on("session_compact", () => {
			this.pending = undefined;
		});

		pi.on("agent_settled", () => {
			this.pending = undefined;
		});

		pi.on("turn_end", async (event, ctx) => {
			const message = event.message;
			if (message.role !== "assistant" || message.provider !== this.providerId) {
				return;
			}
			if (!ctx.model || ctx.model.provider !== this.providerId || ctx.model.id !== message.model) {
				return;
			}

			const settingsSource = this.settingsSource;
			if (!settingsSource) {
				return;
			}
			await settingsSource.reload();
			const settings = settingsSource.getCompactionSettings();
			const contextTokens = ctx.getContextUsage()?.tokens;
			if (contextTokens === null || contextTokens === undefined) {
				return;
			}
			if (!shouldScheduleProactiveCompaction(message, contextTokens, ctx.model.contextWindow, settings)) {
				return;
			}

			this.pending = {
				modelKey: this.modelKey(ctx.model),
				contextTokens,
				threshold: ctx.model.contextWindow - settings.reserveTokens,
			};
		});
	}

	getCompactionSettings(): ProactiveCompactionSettings | undefined {
		return this.settingsSource?.getCompactionSettings();
	}

	wrapStreamSimple(streamSimple: CliproxyCodexStreamSimple): CliproxyCodexStreamSimple {
		return (model, context, options) => {
			const pending = this.pending;
			if (!pending || pending.modelKey !== this.modelKey(model)) {
				return streamSimple(model, context, options);
			}

			this.pending = undefined;
			return createProactiveCompactionStream(model, pending.contextTokens, pending.threshold);
		};
	}

	private modelKey(model: Pick<Model<Api>, "provider" | "id">): string {
		return `${model.provider}/${model.id}`;
	}
}
