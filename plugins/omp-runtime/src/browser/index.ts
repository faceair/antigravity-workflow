/**
 * Standalone browser Eval prelude controller and host integration (Chrome Relay mode).
 * Derived from oh-my-pi (MIT License).
 */
import {
	type ContentBlock,
	type EvalPrelude,
	type PreludeCallInfo,
	type PreludeInvokeContext,
	type ToolResult,
	ToolError,
	isRecord,
	throwIfAborted,
} from "../contracts";
import { withPreludeArguments } from "../utils/prelude-arguments";
import { renderFunctionRun, renderStatusCallChain } from "../utils/run-code";
import { RunOutput } from "../utils/run-output";
import { getActiveBrowserInstances, loadRelayModule, parseEnvRelayUrl, type RelayEndpointRecord } from "./launch";
import { detectNativeOverlaysOverBrowser } from "./native-windows";
// @ts-expect-error Bun imports this JavaScript source as text instead of evaluating its module shape.
import browserJavascript from "./prelude.js" with { type: "text" };
import browserPython from "./prelude.py" with { type: "text" };
import { tabCallBudgetSeconds, type TabCallStep } from "./tab-call";
import type { ScreenshotResult } from "./tab-protocol";
import { DEFAULT_TAB_NAME, type OpenTabParams, TabSupervisor, describeBrowserArgs } from "./tab-supervisor";
import { clampTimeout, enforceInlineByteCap, getDefaultStateDir, saveOutputArtifact } from "./utils";

const BROWSER_RUN_SCOPE: readonly string[] = ["tab", "page", "browser", "wait", "assert"];

export interface BrowserPreludeOptions {
	stateDir?: string;
}

export interface BrowserStatusReport {
	mode: "relay";
	activeSessionCount: number;
	activeTabCount: number;
	activeBrowserCount: number;
	sessionId?: string;
	tabs: Array<{ sessionId: string; name: string; url: string }>;
	relayEndpoints: Array<{ url: string; ready: boolean; status?: number }>;
}

export interface BrowserPreludeController extends EvalPrelude {
	getBrowserStatus(sessionId?: string): Promise<BrowserStatusReport>;
	installBrowserRelay(options?: Record<string, unknown>): Promise<unknown>;
}

const activeSupervisors = new Set<TabSupervisor>();

export async function getBrowserStatus(sessionId?: string, stateDir = getDefaultStateDir()): Promise<BrowserStatusReport> {
	let activeSessionCount = 0;
	let activeTabCount = 0;
	const tabs: BrowserStatusReport["tabs"] = [];
	for (const sup of activeSupervisors) {
		const status = await sup.getStatus(sessionId);
		activeSessionCount += status.activeSessionCount;
		activeTabCount += status.activeTabCount;
		tabs.push(...status.tabs);
	}
	const relayEndpoints: BrowserStatusReport["relayEndpoints"] = [];
	const relayMod = await loadRelayModule();
	const envUrl = process.env.OMP_BROWSER_RELAY_URL?.trim();
	const discovered: RelayEndpointRecord[] = envUrl
		? [parseEnvRelayUrl(envUrl)]
		: relayMod?.discoverRelayEndpointRecords
			? await relayMod.discoverRelayEndpointRecords(stateDir).catch(() => [])
			: relayMod?.discoverRelayEndpoints
				? (await relayMod.discoverRelayEndpoints(stateDir).catch(() => [])).map(url => ({ url }))
				: [];
	for (const rec of discovered) {
		const probe = relayMod?.probeRelayInstance
			? await relayMod.probeRelayInstance(rec.url, { token: rec.token }).catch(() => null)
			: null;
		relayEndpoints.push({
			url: rec.url,
			ready: probe?.ready ?? false,
			...(probe ? { status: probe.status } : {}),
		});
	}
	return {
		mode: "relay",
		activeSessionCount,
		activeTabCount,
		activeBrowserCount: getActiveBrowserInstances().length,
		...(sessionId ? { sessionId } : {}),
		tabs,
		relayEndpoints,
	};
}

export async function installBrowserRelay(options?: Record<string, unknown>): Promise<unknown> {
	const relayMod = await loadRelayModule();
	if (!relayMod?.installBrowserRelay) {
		throw new ToolError("Browser relay module is not available in this build");
	}
	const stateDir = typeof options?.stateDir === "string" ? options.stateDir : getDefaultStateDir();
	return await relayMod.installBrowserRelay({ ...options, stateDir });
}

function parseTabCallSteps(raw: unknown): TabCallStep[] {
	if (!Array.isArray(raw)) {
		throw new ToolError("browser action 'call' requires a 'chain' array");
	}
	return raw.map((step, index) => {
		if (!isRecord(step)) {
			throw new ToolError(`browser action 'call': chain[${index}] must be an object`);
		}
		if (typeof step.method !== "string") {
			throw new ToolError(`browser action 'call': chain[${index}].method must be a string`);
		}
		if (!Array.isArray(step.args)) {
			throw new ToolError(`browser action 'call': chain[${index}].args must be an array`);
		}
		return { method: step.method, args: step.args };
	});
}

function resolveRunCode(params: Record<string, unknown>): string {
	const code = typeof params.code === "string" ? params.code.trim() : "";
	const fn = typeof params.fn === "string" ? params.fn.trim() : "";
	if (!code === !fn) {
		throw new ToolError("browser action 'run' requires exactly one of 'code' or 'fn'");
	}
	const args = Array.isArray(params.args) ? params.args : [];
	return fn ? renderFunctionRun(fn, BROWSER_RUN_SCOPE, args) : code;
}

function describeCallForStatus(parameters: unknown): string | undefined {
	if (!isRecord(parameters)) return undefined;
	if (parameters.action === "call" && Array.isArray(parameters.chain)) {
		try {
			const steps = parseTabCallSteps(parameters.chain);
			return `tab.${renderStatusCallChain(steps, step =>
				step.method === "type" || step.method === "fill" || step.method === "clipboardWrite" ? 0 : undefined,
			)}`;
		} catch {
			return "browser.call()";
		}
	}
	return describeBrowserArgs(parameters);
}

export function createBrowserPrelude(options: BrowserPreludeOptions = {}): BrowserPreludeController {
	const stateDir = options.stateDir ?? getDefaultStateDir();
	const supervisor = new TabSupervisor(stateDir);
	activeSupervisors.add(supervisor);
	const compiledJavascript = withPreludeArguments(browserJavascript);

	return {
		name: "browser",
		exports: ["browser"],
		javascript: compiledJavascript,
		python: browserPython,

		describeCall(parameters: unknown, cellTimeoutMs: number | undefined): PreludeCallInfo {
			const call = describeCallForStatus(parameters) ?? "browser()";
			if (isRecord(parameters) && parameters.action === "call" && Array.isArray(parameters.chain)) {
				const seconds = tabCallBudgetSeconds(parameters.chain as TabCallStep[], cellTimeoutMs);
				return {
					call,
					budgetMs: (seconds ?? clampTimeout("browser", undefined)) * 1000,
					cleanupMs: 1_500,
				};
			}
			const requestedTimeout =
				isRecord(parameters) && typeof parameters.timeout === "number" ? parameters.timeout : undefined;
			const seconds = clampTimeout("browser", requestedTimeout);
			return { call, budgetMs: seconds * 1000, cleanupMs: 1_500 };
		},

		status(parameters: unknown): string | undefined {
			return describeCallForStatus(parameters);
		},

		async invoke(parameters: unknown, context: PreludeInvokeContext): Promise<ToolResult> {
			throwIfAborted(context.signal);
			if (!isRecord(parameters) || typeof parameters.action !== "string") {
				throw new ToolError("browser received invalid arguments: expected an object with 'action'");
			}
			const { session, signal } = context;
			const action = parameters.action;

			switch (action) {
				case "open": {
					const opened = await supervisor.open(
						session.sessionId,
						session.cwd,
						parameters as unknown as OpenTabParams,
						signal,
					);
					return {
						content: [],
						details: { name: opened.name, url: opened.url, title: opened.title },
					};
				}

				case "tabs": {
					const list = await supervisor.tabs(session.sessionId);
					return {
						content: [],
						details: { value: list },
					};
				}

				case "targets": {
					const list = await supervisor.targets(session.sessionId, {
						app: typeof parameters.app === "string" ? parameters.app : undefined,
						timeout: typeof parameters.timeout === "number" ? parameters.timeout : undefined,
					});
					return {
						content: [],
						details: { value: list },
					};
				}

				case "chromeDialogs": {
					const dialogs = getActiveBrowserInstances().flatMap(inst =>
						detectNativeOverlaysOverBrowser(inst.pid).map(win => ({
							id: win.id,
							kind: win.layer === 101 ? "menu" : "dialog",
							title: win.title,
							text: "",
							buttons: [] as string[],
							size: { width: win.width, height: win.height },
						})),
					);
					return {
						content: [],
						details: { value: dialogs },
					};
				}

				case "answerChromeDialog": {
					return {
						content: [],
						details: { value: false },
					};
				}

				case "allowDownloads": {
					return {
						content: [],
						details: { value: [] },
					};
				}

				case "close": {
					const closed = await supervisor.close(session.sessionId, {
						name: typeof parameters.name === "string" ? parameters.name : undefined,
						all: parameters.all === true,
						kill: parameters.kill === true,
					});
					return {
						content: [],
						details: { closed },
					};
				}

				case "call":
				case "run": {
					const name = typeof parameters.name === "string" ? parameters.name : DEFAULT_TAB_NAME;
					const requestedTimeout = typeof parameters.timeout === "number" ? parameters.timeout : undefined;
					const timeoutMs = clampTimeout("browser", requestedTimeout) * 1000;
					const ac = new AbortController();
					const combinedSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
					const timer = setTimeout(() => {
						ac.abort(new ToolError(`browser.${action} timed out after ${timeoutMs}ms`));
					}, timeoutMs);
					timer.unref?.();

					const ctx = {
						session: {
							cwd: session.cwd,
							modelName: session.modelName,
						},
						output: new RunOutput(),
						screenshots: [] as ScreenshotResult[],
						signal: combinedSignal,
						timeoutMs,
						deadline: Date.now() + timeoutMs,
					};

					let outcome;
					try {
						outcome =
							action === "call"
								? await supervisor.call(session.sessionId, name, parseTabCallSteps(parameters.chain), ctx)
								: await supervisor.run(session.sessionId, name, resolveRunCode(parameters), ctx);
					} finally {
						clearTimeout(timer);
					}

					const textChunks = outcome.displays
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map(c => c.text)
						.join("\n");
					const cappedText = textChunks
						? await enforceInlineByteCap(textChunks, {
								saveArtifact: full => saveOutputArtifact(session.stateDir, full),
							})
						: "";

					const content: ContentBlock[] = [];
					if (cappedText) content.push({ type: "text", text: cappedText });
					for (const block of outcome.displays) {
						if (block.type === "image") content.push({ ...block, detail: "original" });
					}
					if (outcome.error) {
						content.push({ type: "text", text: `${outcome.error.name}: ${outcome.error.message}` });
					}

					return {
						content,
						details: {
							name,
							value: outcome.returnValue,
							screenshots: outcome.screenshots,
							...(outcome.error ? { error: outcome.error } : {}),
						},
						...(outcome.error ? { isError: true } : {}),
					};
				}

				default:
					throw new ToolError(
						`Unknown browser action "${action}". Expected open, close, run, call, tabs, or targets.`,
					);
			}
		},

		async disposeSession(sessionId: string): Promise<void> {
			await supervisor.disposeSession(sessionId);
		},

		async disposeAll(): Promise<void> {
			activeSupervisors.delete(supervisor);
			await supervisor.disposeAll();
		},

		getBrowserStatus: (sessionId?: string) => getBrowserStatus(sessionId, stateDir),
		installBrowserRelay: (installOpts?: Record<string, unknown>) =>
			installBrowserRelay({ stateDir, ...installOpts }),
	};
}

export { TabSupervisor } from "./tab-supervisor";
export { TabWorker, type TabOpenOptions, type TabRunOutcome } from "./tab-worker";
export {
	acquireBrowserInstance,
	assertRelayAppMode,
	disposeAllBrowserInstances,
	getActiveBrowserInstances,
	releaseBrowserInstance,
	type BrowserInstance,
	type BrowserOpenTarget,
} from "./launch";
export { type FrontTabSource, type NativeTabWindow, detectNativeOverlaysOverBrowser } from "./native-windows";
