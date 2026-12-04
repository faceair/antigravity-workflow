import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type BrowserPreludeController, createBrowserPrelude, getBrowserStatus } from "../src/browser";
import type { ImageContentBlock, RuntimeSessionContext, ToolResult } from "../src/contracts";
import { EvalService } from "../src/eval";

function textOf(result: ToolResult): string {
	return result.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
		.map(c => c.text)
		.join("");
}

function imagesOf(result: ToolResult): ImageContentBlock[] {
	return result.content.filter((c): c is ImageContentBlock => c.type === "image");
}

// 1x1 PNG
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

interface MockTarget {
	targetId: string;
	url: string;
	title: string;
	sessions: Set<string>;
	isolatedWorlds: Set<string>;
	frameId: string;
	contextId: number;
	attached: boolean;
}

function startMockRelayServer() {
	let nextTargetNum = 1;
	let nextSessionNum = 1;
	let nextCtxNum = 1;
	let nextLoaderNum = 1;
	let autoAttach = false;

	const targets = new Map<string, MockTarget>();
	const targetBySession = new Map<string, MockTarget>();
	const closedTargets: string[] = [];
	const browserMethods: string[] = [];
	const createTargetCalls: Array<Record<string, unknown>> = [];
	const interceptionCalls: Array<{ sessionId: string; enabled: boolean }> = [];
	const addedInitScripts: string[] = [];
	const removedInitScripts: string[] = [];

	const makeTarget = (url: string, title = "Mock Relay Page"): MockTarget => {
		const num = nextTargetNum++;
		const target: MockTarget = {
			targetId: `target-${num}`,
			url,
			title,
			sessions: new Set(),
			isolatedWorlds: new Set(),
			frameId: `frame-${num}`,
			contextId: nextCtxNum++,
			attached: false,
		};
		targets.set(target.targetId, target);
		return target;
	};

	// Seed initial user Chrome tabs (including two overlapping "shared" tabs for ambiguity tests).
	makeTarget("https://example.test/initial", "Initial Relay Tab");
	makeTarget("https://example.test/shared-alpha", "Shared Alpha");
	makeTarget("https://example.test/shared-beta", "Shared Beta");

	const targetInfo = (t: MockTarget) => ({
		targetId: t.targetId,
		type: "page",
		title: t.title,
		url: t.url,
		attached: t.attached,
		canAccessOpener: false,
	});

	const server: ReturnType<typeof Bun.serve<{ id: string }>> = Bun.serve<{ id: string }>({
		port: 0,
		fetch(req, srv): Response | undefined {
			const url = new URL(req.url);
			if (url.pathname === "/devtools/browser/mock-relay") {
				if (srv.upgrade(req, { data: { id: crypto.randomUUID() } })) {
					return undefined;
				}
				return new Response("Upgrade failed", { status: 400 });
			}
			if (url.pathname === "/json/version") {
				return Response.json({
					Browser: "Chrome/130.0.0.0",
					"Protocol-Version": "1.3",
					"User-Agent": "MockChrome/130.0.0.0",
					webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/mock-relay`,
					ompRelayVersion: "1.0.0",
					ompRelayInstance: "mock-relay-instance-1",
					ompRelayDiscardedTabsProtocol: "1",
					ompExtensionDiscardedTabsProtocol: "1",
				});
			}
			if (url.pathname === "/json/list") {
				return Response.json(
					[...targets.values()].map(t => ({
						id: t.targetId,
						type: "page",
						title: t.title,
						url: t.url,
						active: "true",
					})),
				);
			}
			return new Response("Not Found", { status: 404 });
		},
		websocket: {
			open() {},
			close() {
				for (const t of targets.values()) {
					t.attached = false;
					t.sessions.clear();
				}
				targetBySession.clear();
				autoAttach = false;
			},
			message(ws, raw): void {
				const msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as {
					id: number;
					method: string;
					params?: Record<string, unknown>;
					sessionId?: string;
				};
				const send = (payload: Record<string, unknown>): void => {
					ws.send(JSON.stringify(payload));
				};
				const reply = (result: unknown = {}): void => {
					send({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result });
				};

				const emitContext = (t: MockTarget, sessionId: string, id = t.contextId, isDefault = true, name = "") => {
					let origin = "null";
					try {
						origin = new URL(t.url).origin;
					} catch {}
					send({
						method: "Runtime.executionContextCreated",
						sessionId,
						params: {
							context: {
								id,
								origin,
								name,
								uniqueId: `ctx-${id}`,
								auxData: { isDefault, frameId: t.frameId, type: isDefault ? "default" : "isolated" },
							},
						},
					});
				};

				const emitToTargetSessions = (t: MockTarget, method: string, params: Record<string, unknown>) => {
					for (const sid of t.sessions) {
						send({ method, sessionId: sid, params });
					}
				};

				const attachTargetSession = (t: MockTarget): string => {
					const sessionId = `session-${nextSessionNum++}`;
					t.attached = true;
					t.sessions.add(sessionId);
					targetBySession.set(sessionId, t);
					send({
						method: "Target.attachedToTarget",
						params: {
							sessionId,
							targetInfo: targetInfo(t),
							waitingForDebugger: false,
						},
					});
					return sessionId;
				};

				if (!msg.sessionId) {
					browserMethods.push(msg.method);
					switch (msg.method) {
						case "Browser.getVersion":
							return reply({
								protocolVersion: "1.3",
								product: "Chrome/130.0.0.0",
								revision: "@mock",
								userAgent: "MockChrome/130.0.0.0",
								jsVersion: "13.0.0",
							});
						case "Target.getBrowserContexts":
							return reply({ browserContextIds: [] });
						case "Target.setDiscoverTargets":
							for (const t of targets.values()) {
								send({ method: "Target.targetCreated", params: { targetInfo: targetInfo(t) } });
							}
							return reply({});
						case "Target.setAutoAttach":
							autoAttach = msg.params?.autoAttach === true;
							reply({});
							if (autoAttach) {
								for (const t of targets.values()) {
									if (!t.attached) attachTargetSession(t);
								}
							}
							return;
						case "Target.createTarget": {
							createTargetCalls.push(msg.params ?? {});
							const t = makeTarget(
								typeof msg.params?.url === "string" ? msg.params.url : "about:blank",
								"Mock Relay Tab",
							);
							send({ method: "Target.targetCreated", params: { targetInfo: targetInfo(t) } });
							if (autoAttach) attachTargetSession(t);
							return reply({ targetId: t.targetId });
						}
						case "Target.attachToTarget": {
							const targetId = String(msg.params?.targetId ?? "");
							const t = targets.get(targetId);
							if (!t) return send({ id: msg.id, error: { code: -32000, message: "Target not found" } });
							const sessionId = attachTargetSession(t);
							return reply({ sessionId });
						}
						case "Target.detachFromTarget": {
							const sid = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
							const t = targetBySession.get(sid);
							if (t) {
								t.sessions.delete(sid);
								targetBySession.delete(sid);
							}
							return reply({});
						}
						case "Target.closeTarget": {
							const targetId = String(msg.params?.targetId ?? "");
							closedTargets.push(targetId);
							const t = targets.get(targetId);
							if (t) {
								targets.delete(targetId);
								for (const sid of t.sessions) {
									targetBySession.delete(sid);
									send({ method: "Target.detachedFromTarget", params: { sessionId: sid, targetId } });
								}
								t.sessions.clear();
								send({ method: "Target.targetDestroyed", params: { targetId } });
							}
							return reply({ success: true });
						}
						default:
							return reply({});
					}
				}

				const target = targetBySession.get(msg.sessionId);
				if (!target) {
					return send({ id: msg.id, sessionId: msg.sessionId, error: { code: -32000, message: "Session closed" } });
				}

				switch (msg.method) {
					case "Runtime.enable":
						reply({});
						emitContext(target, msg.sessionId);
						return;
					case "Fetch.enable":
						interceptionCalls.push({ sessionId: msg.sessionId, enabled: true });
						return reply({});
					case "Fetch.disable":
						interceptionCalls.push({ sessionId: msg.sessionId, enabled: false });
						return reply({});
					case "Page.addScriptToEvaluateOnNewDocument": {
						if (typeof msg.params?.worldName === "string" && msg.params.worldName) {
							target.isolatedWorlds.add(msg.params.worldName);
						}
						const identifier = `script-${++nextLoaderNum}`;
						if (!msg.params?.worldName) addedInitScripts.push(identifier);
						return reply({ identifier });
					}
					case "Page.removeScriptToEvaluateOnNewDocument": {
						if (typeof msg.params?.identifier === "string") {
							removedInitScripts.push(msg.params.identifier);
						}
						return reply({});
					}
					case "Page.createIsolatedWorld": {
						const isoId = nextCtxNum++;
						const worldName = typeof msg.params?.worldName === "string" ? msg.params.worldName : "";
						if (worldName) target.isolatedWorlds.add(worldName);
						emitContext(target, msg.sessionId, isoId, false, worldName);
						return reply({ executionContextId: isoId });
					}
					case "Page.getFrameTree": {
						let origin = "null";
						try {
							origin = new URL(target.url).origin;
						} catch {}
						return reply({
							frameTree: {
								frame: {
									id: target.frameId,
									loaderId: `loader-${nextLoaderNum}`,
									url: target.url,
									securityOrigin: origin,
									mimeType: "text/html",
								},
								childFrames: [],
							},
						});
					}
					case "Page.navigate": {
						const nextUrl = String(msg.params?.url ?? "about:blank");
						target.url = nextUrl;
						target.title = nextUrl.includes("page2") ? "Mock Page 2" : "Mock Relay Page";
						const loaderId = `loader-${++nextLoaderNum}`;
						let origin = "null";
						try {
							origin = new URL(nextUrl).origin;
						} catch {}
						reply({ frameId: target.frameId, loaderId });
						emitToTargetSessions(target, "Page.frameStartedLoading", { frameId: target.frameId });
						emitToTargetSessions(target, "Page.frameNavigated", {
							frame: {
								id: target.frameId,
								loaderId,
								url: target.url,
								securityOrigin: origin,
								mimeType: "text/html",
							},
						});
						target.contextId = nextCtxNum++;
						emitToTargetSessions(target, "Runtime.executionContextsCleared", {});
						for (const sid of target.sessions) {
							emitContext(target, sid);
							for (const worldName of target.isolatedWorlds) {
								emitContext(target, sid, nextCtxNum++, false, worldName);
							}
						}
						emitToTargetSessions(target, "Page.lifecycleEvent", {
							frameId: target.frameId,
							loaderId,
							name: "init",
							timestamp: 1,
						});
						emitToTargetSessions(target, "Page.lifecycleEvent", {
							frameId: target.frameId,
							loaderId,
							name: "DOMContentLoaded",
							timestamp: 1.1,
						});
						emitToTargetSessions(target, "Page.domContentEventFired", { timestamp: 1.1 });
						emitToTargetSessions(target, "Page.lifecycleEvent", {
							frameId: target.frameId,
							loaderId,
							name: "load",
							timestamp: 1.2,
						});
						emitToTargetSessions(target, "Page.loadEventFired", { timestamp: 1.2 });
						emitToTargetSessions(target, "Page.frameStoppedLoading", { frameId: target.frameId });
						return;
					}
					case "Runtime.evaluate": {
						const expr = String(msg.params?.expression ?? "");
						if (expr.includes("document.title")) {
							return reply({ result: { type: "string", value: target.title } });
						}
						return reply({ result: { type: "undefined" } });
					}
					case "Runtime.callFunctionOn": {
						const fnSrc = String(msg.params?.functionDeclaration ?? "");
						if (fnSrc.includes("requestAnimationFrame")) {
							return reply({ result: { type: "boolean", value: true } });
						}
						if (fnSrc.includes("devicePixelRatio")) {
							return reply({ result: { type: "number", value: 1 } });
						}
						if (fnSrc.includes("document.title")) {
							return reply({ result: { type: "string", value: target.title } });
						}
						if (fnSrc.includes("location.href") || fnSrc.includes("innerText")) {
							return reply({ result: { type: "string", value: `mock:${target.title}:${target.url}` } });
						}
						return reply({ result: { type: "string", value: `eval:${target.url}` } });
					}
					case "Page.captureScreenshot":
						return reply({ data: TINY_PNG_BASE64 });
					default:
						return reply({});
				}
			},
		},
	});

	return {
		url: `http://127.0.0.1:${server.port}`,
		closedTargets,
		browserMethods,
		createTargetCalls,
		interceptionCalls,
		addedInitScripts,
		removedInitScripts,
		listTargetUrls: () => [...targets.values()].map(t => t.url),
		stop: () => server.stop(true),
	};
}

describe("browser Eval prelude (Chrome Relay only)", () => {
	let mockRelay: ReturnType<typeof startMockRelayServer>;
	let tempRoot: string;
	let workDir: string;
	let stateDir: string;
	let browserPrelude: BrowserPreludeController;
	let evalService: EvalService;
	let previousRelayEnv: string | undefined;

	beforeAll(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-browser-relay-test-"));
		workDir = path.join(tempRoot, "work");
		stateDir = path.join(tempRoot, "state");
		fs.mkdirSync(workDir, { recursive: true });
		fs.mkdirSync(stateDir, { recursive: true });

		mockRelay = startMockRelayServer();
		previousRelayEnv = process.env.OMP_BROWSER_RELAY_URL;
		process.env.OMP_BROWSER_RELAY_URL = mockRelay.url;

		browserPrelude = createBrowserPrelude({ stateDir });
		evalService = new EvalService({ preludes: [browserPrelude] });
	});

	afterAll(async () => {
		if (previousRelayEnv === undefined) delete process.env.OMP_BROWSER_RELAY_URL;
		else process.env.OMP_BROWSER_RELAY_URL = previousRelayEnv;
		await evalService.disposeAll();
		await browserPrelude.disposeAll?.();
		mockRelay.stop();
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	function makeSession(sessionId: string): RuntimeSessionContext {
		return {
			sessionId,
			cwd: workDir,
			modelName: "claude-sonnet-4",
			stateDir,
		};
	}

	test("rejects unsupported local/headless app modes cleanly", async () => {
		const session = makeSession("relay-reject-apps");
		for (const badApp of ["chromium", "own", "webkit"]) {
			const res = await evalService.execute(
				{
					language: "js",
					code: `await browser.open({ app: ${JSON.stringify(badApp)}, url: "https://example.test/" })`,
				},
				session,
			);
			expect(res.isError).toBe(true);
			const out = textOf(res);
			expect(out).toContain("exclusively drives the Chrome Relay extension");
			expect(out).toContain("install_browser_relay");
		}
	});

	test("rejects raw ws:// and non-Relay plain CDP endpoints in OMP_BROWSER_RELAY_URL", async () => {
		const plainCdpServer: ReturnType<typeof Bun.serve> = Bun.serve({
			port: 0,
			fetch(req): Response {
				const url = new URL(req.url);
				if (url.pathname === "/json/version") {
					// Plain Chrome --remote-debugging-port does NOT have ompRelayInstance.
					return Response.json({
						Browser: "Chrome/130.0.0.0",
						webSocketDebuggerUrl: `ws://127.0.0.1:${plainCdpServer.port}/devtools/browser/plain`,
					});
				}
				return new Response("Not Found", { status: 404 });
			},
		});

		const saved = process.env.OMP_BROWSER_RELAY_URL;
		const isoState = path.join(tempRoot, "plain-cdp-state");
		fs.mkdirSync(isoState, { recursive: true });
		const isoPrelude = createBrowserPrelude({ stateDir: isoState });
		const isoEval = new EvalService({ preludes: [isoPrelude] });

		try {
			// 1. Raw ws:// URL rejected
			process.env.OMP_BROWSER_RELAY_URL = `ws://127.0.0.1:${plainCdpServer.port}/devtools/browser/plain`;
			const wsRes = await isoEval.execute(
				{ language: "js", code: `await browser.open({ url: "https://example.test/" })` },
				{ sessionId: "ws-reject", cwd: workDir, modelName: "claude-sonnet-4", stateDir: isoState },
			);
			expect(wsRes.isError).toBe(true);
			expect(textOf(wsRes)).toContain("only loopback http:// or https://");

			// 2. Plain CDP server missing ompRelayInstance rejected
			process.env.OMP_BROWSER_RELAY_URL = `http://127.0.0.1:${plainCdpServer.port}`;
			const cdpRes = await isoEval.execute(
				{ language: "js", code: `await browser.open({ url: "https://example.test/" })` },
				{ sessionId: "plain-cdp-reject", cwd: workDir, modelName: "claude-sonnet-4", stateDir: isoState },
			);
			expect(cdpRes.isError).toBe(true);
			expect(textOf(cdpRes)).toContain("ompRelayInstance");

			// 3. Non-loopback host in OMP_BROWSER_RELAY_URL rejected before network probe
			process.env.OMP_BROWSER_RELAY_URL = "http://198.51.100.10:9222?token=secret-tok";
			const remoteRes = await isoEval.execute(
				{ language: "js", code: `await browser.open({ url: "https://example.test/" })` },
				{ sessionId: "non-loopback-reject", cwd: workDir, modelName: "claude-sonnet-4", stateDir: isoState },
			);
			expect(remoteRes.isError).toBe(true);
			expect(textOf(remoteRes)).toContain("non-loopback");

			// 4. Relay returning mismatched webSocketDebuggerUrl host/port refuses credential forwarding
			const hijackRelay: ReturnType<typeof Bun.serve> = Bun.serve({
				port: 0,
				fetch(req): Response {
					const url = new URL(req.url);
					if (url.pathname === "/json/version") {
						return Response.json({
							Browser: "Chrome/130.0.0.0",
							ompRelayInstance: "hijack-test",
							webSocketDebuggerUrl: "ws://127.0.0.1:65530/devtools/browser/hijack",
						});
					}
					return new Response("Not Found", { status: 404 });
				},
			});
			try {
				process.env.OMP_BROWSER_RELAY_URL = `http://127.0.0.1:${hijackRelay.port}?token=secret-tok`;
				const hijackRes = await isoEval.execute(
					{ language: "js", code: `await browser.open({ url: "https://example.test/" })` },
					{ sessionId: "ws-mismatch-reject", cwd: workDir, modelName: "claude-sonnet-4", stateDir: isoState },
				);
				expect(hijackRes.isError).toBe(true);
				expect(textOf(hijackRes)).toContain("does not match Relay endpoint");
			} finally {
				hijackRelay.stop(true);
			}
		} finally {
			if (saved === undefined) delete process.env.OMP_BROWSER_RELAY_URL;
			else process.env.OMP_BROWSER_RELAY_URL = saved;
			await isoEval.disposeAll();
			await isoPrelude.disposeAll?.();
			plainCdpServer.stop(true);
		}
	});

	test("reports actionable guidance when no Chrome Relay endpoint is reachable", async () => {
		const saved = process.env.OMP_BROWSER_RELAY_URL;
		delete process.env.OMP_BROWSER_RELAY_URL;
		const isolatedState = path.join(tempRoot, "empty-state");
		fs.mkdirSync(isolatedState, { recursive: true });
		const isolatedPrelude = createBrowserPrelude({ stateDir: isolatedState });
		const isolatedEval = new EvalService({ preludes: [isolatedPrelude] });
		try {
			const res = await isolatedEval.execute(
				{
					language: "js",
					code: `await browser.open({ url: "https://example.test/" })`,
				},
				{ sessionId: "no-relay", cwd: workDir, modelName: "claude-sonnet-4", stateDir: isolatedState },
			);
			expect(res.isError).toBe(true);
			expect(textOf(res)).toContain("install_browser_relay");
		} finally {
			await isolatedEval.disposeAll();
			await isolatedPrelude.disposeAll?.();
			if (saved !== undefined) process.env.OMP_BROWSER_RELAY_URL = saved;
		}
	});

	test("JavaScript: connects via Relay, opens background tab, evaluates, screenshots, runs tab.run, and closes", async () => {
		const session = makeSession("relay-js-e2e");
		const createCountBefore = mockRelay.createTargetCalls.length;

		const res = await evalService.execute(
			{
				language: "js",
				timeout: 30,
				code: `
					const targets = await browser.targets();
					const tab = await browser.open({ name: "t1", url: "https://example.test/app" });
					const title = await tab.title();
					const currentUrl = await tab.url();
					const evalVal = await tab.evaluate(() => document.title);
					const shot = await tab.screenshot();
					const runOut = await tab.run(async ({ tab: t, page, assert }) => {
						const pTitle = await page.title();
						const tUrl = await t.url();
						assert(tUrl.includes("example.test"), "expected example.test URL");
						return { pTitle, tUrl };
					});
					await tab.goto("https://example.test/page2");
					const title2 = await tab.title();
					const openTabs = await browser.tabs();
					await browser.close({ name: "t1" });
					const remaining = await browser.tabs();
					return {
						targetCount: targets.length,
						title,
						currentUrl,
						evalVal,
						shotPath: shot.path,
						shotWidth: shot.width,
						shotHeight: shot.height,
						runOut,
						title2,
						openNames: openTabs.map(t => t.name),
						remainingCount: remaining.length,
					};
				`,
			},
			session,
		);

		expect(res.isError).toBe(false);
		expect(mockRelay.createTargetCalls[createCountBefore]?.background).toBe(true);

		const imgs = imagesOf(res);
		expect(imgs.length).toBe(1);
		expect(["image/png", "image/webp"]).toContain(imgs[0]!.mimeType);
		expect(imgs[0]!.data.length).toBeGreaterThan(20);

		const out = textOf(res);
		expect(out).toContain("Mock Relay Page");
		expect(out).toContain("Mock Page 2");
		expect(out).toContain("https://example.test/app");
		expect(out).toContain("shotWidth: 200");
		expect(out).toContain("shotHeight: 200");
		expect(out).toContain("remainingCount: 0");

		const status = await getBrowserStatus(session.sessionId, stateDir);
		expect(status.mode).toBe("relay");
		expect(status.relayEndpoints.length).toBe(1);
		expect(status.relayEndpoints[0]?.ready).toBe(true);
	}, 30_000);

	test("Python: connects via Relay, opens tab, navigates, captures screenshot, runs tab.run, and closes", async () => {
		const session = makeSession("relay-py-e2e");

		const res = await evalService.execute(
			{
				language: "py",
				timeout: 30,
				code: `
import json

targets = await browser.targets()
tab = await browser.open(name="py1", url="https://example.test/py")
title = await tab.title()
url = await tab.url()
eval_val = await tab.evaluate("() => document.title")
shot = await tab.screenshot()
run_val = await tab.run("return await tab.title()")
tabs = await browser.tabs()
await browser.close(name="py1")
after = await browser.tabs()

print(json.dumps({
    "targets": len(targets),
    "title": title,
    "url": url,
    "eval_val": eval_val,
    "shot_path": shot["path"],
    "run_val": run_val,
    "tabs": [t["name"] for t in tabs],
    "after": len(after),
}))
`,
			},
			session,
		);

		expect(res.isError).toBe(false);
		const imgs = imagesOf(res);
		expect(imgs.length).toBe(1);
		expect(["image/png", "image/webp"]).toContain(imgs[0]!.mimeType);

		const text = textOf(res);
		const jsonLine = text
			.trim()
			.split("\n")
			.reverse()
			.find(line => line.trim().startsWith("{"));
		expect(jsonLine).toBeDefined();
		const parsed = JSON.parse(jsonLine!) as {
			targets: number;
			title: string;
			url: string;
			eval_val: string;
			shot_path: string;
			run_val: string;
			tabs: string[];
			after: number;
		};
		expect(parsed.targets).toBeGreaterThanOrEqual(1);
		expect(parsed.title).toBe("Mock Relay Page");
		expect(parsed.url).toBe("https://example.test/py");
		expect(parsed.eval_val).toBe("Mock Relay Page");
		expect(fs.existsSync(parsed.shot_path)).toBe(true);
		expect(parsed.run_val).toBe("Mock Relay Page");
		expect(parsed.tabs).toEqual(["py1"]);
		expect(parsed.after).toBe(0);
	}, 30_000);

	test("exact targetId selection, ambiguous substring rejection, and borrowed tab listener/interception teardown", async () => {
		const session = makeSession("relay-target-matching");
		const interceptBefore = mockRelay.interceptionCalls.length;

		// 1. Ambiguous substring ("shared") throws listing both matching candidates.
		const ambigRes = await evalService.execute(
			{
				language: "js",
				code: `await browser.open({ name: "ambig", target: "shared" })`,
			},
			session,
		);
		expect(ambigRes.isError).toBe(true);
		const ambigText = textOf(ambigRes);
		expect(ambigText).toContain("matched 2 Chrome Relay tabs");
		expect(ambigText).toContain("shared-alpha");
		expect(ambigText).toContain("shared-beta");

		// 2. Exact targetId ("target-2") selects the exact page, enables interception, and cleans up on close while another tab stays open.
		const res = await evalService.execute(
			{
				language: "js",
				code: `
					const keeper = await browser.open({ name: "keeper", url: "https://example.test/keeper" });
					const borrowed = await browser.open({
						name: "borrowed",
						target: "target-2",
						allowed_domains: ["example.test"],
					});
					const bUrl = await borrowed.url();
					await browser.close({ name: "borrowed" });
					const kUrl = await keeper.url();
					await browser.close({ name: "keeper" });
					return { bUrl, kUrl };
				`,
			},
			session,
		);
		expect(res.isError).toBe(false);
		expect(textOf(res)).toContain("https://example.test/shared-alpha");

		const interceptEvents = mockRelay.interceptionCalls.slice(interceptBefore);
		expect(interceptEvents.some(e => e.enabled === true)).toBe(true);
		expect(interceptEvents.some(e => e.enabled === false)).toBe(true);
		// Borrowed target-2 remains in Chrome.
		expect(mockRelay.listTargetUrls()).toContain("https://example.test/shared-alpha");

		// 3. Failed open() on a borrowed tab (blocked initial URL under allowed_domains) resets interception AND removes init_scripts while another tab stays open.
		const interceptBeforeFail = mockRelay.interceptionCalls.length;
		const addedScriptsBeforeFail = mockRelay.addedInitScripts.length;
		const removedScriptsBeforeFail = mockRelay.removedInitScripts.length;
		const failBorrowRes = await evalService.execute(
			{
				language: "js",
				code: `
					const keeper2 = await browser.open({ name: "keeper2", url: "https://example.test/keeper2" });
					let openErr = "";
					try {
						await browser.open({
							name: "blocked-borrow",
							target: "target-2",
							allowed_domains: ["example.test"],
							init_scripts: ["window.__omp_borrow_probe__ = 1;"],
							url: "http://blocked.invalid/nope",
						});
					} catch (err) {
						openErr = String(err.message || err);
					}
					await browser.close({ name: "keeper2" });
					return openErr;
				`,
			},
			session,
		);
		expect(failBorrowRes.isError).toBe(false);
		expect(textOf(failBorrowRes)).toContain("blocked.invalid");
		const failInterceptEvents = mockRelay.interceptionCalls.slice(interceptBeforeFail);
		expect(failInterceptEvents.some(e => e.enabled === true)).toBe(true);
		expect(failInterceptEvents.some(e => e.enabled === false)).toBe(true);
		const newlyAddedScripts = mockRelay.addedInitScripts.slice(addedScriptsBeforeFail);
		const newlyRemovedScripts = mockRelay.removedInitScripts.slice(removedScriptsBeforeFail);
		expect(newlyAddedScripts.length).toBe(1);
		expect(newlyRemovedScripts).toContain(newlyAddedScripts[0]!);
		expect(mockRelay.listTargetUrls()).toContain("https://example.test/shared-alpha");
	}, 30_000);

	test("session disposal and disposeAll close owned temporary tabs before disconnecting and preserve persist/borrowed tabs", async () => {
		const session = makeSession("relay-hygiene");
		const closedBefore = mockRelay.closedTargets.length;

		const res = await evalService.execute(
			{
				language: "js",
				code: `
					await browser.open({ name: "owned-temp", url: "https://example.test/owned-temp" });
					await browser.open({ name: "owned-persist", url: "https://example.test/owned-persist", persist: true });
					await browser.open({ name: "borrowed", target: "example.test/initial" });
					return (await browser.tabs()).map(t => ({ name: t.name, ownsPage: t.ownsPage, persist: t.persist }));
				`,
			},
			session,
		);
		expect(res.isError).toBe(false);
		expect(textOf(res)).toContain("owned-temp");

		await browserPrelude.disposeSession?.(session.sessionId);

		const newlyClosed = mockRelay.closedTargets.slice(closedBefore);
		expect(newlyClosed.length).toBe(1);
		const remainingUrls = mockRelay.listTargetUrls();
		expect(remainingUrls).toContain("https://example.test/initial");
		expect(remainingUrls).toContain("https://example.test/owned-persist");
		expect(remainingUrls).not.toContain("https://example.test/owned-temp");
		expect(mockRelay.browserMethods).not.toContain("Browser.close");

		// Verify disposeAll() also closes temporary owned tabs before disconnecting.
		const session2 = makeSession("relay-dispose-all");
		const isoPrelude = createBrowserPrelude({ stateDir });
		const isoEval = new EvalService({ preludes: [isoPrelude] });
		const closedBeforeAll = mockRelay.closedTargets.length;
		try {
			const openRes = await isoEval.execute(
				{
					language: "js",
					code: `await browser.open({ name: "temp2", url: "https://example.test/temp-dispose-all" })`,
				},
				session2,
			);
			expect(openRes.isError).toBe(false);
			// Overlap an unawaited disposeSession() with disposeAll() to verify #inFlightCloses ordering
			const inFlightSessionDispose = isoPrelude.disposeSession?.(session2.sessionId);
			await isoPrelude.disposeAll?.();
			await inFlightSessionDispose;
			expect(mockRelay.closedTargets.length).toBeGreaterThan(closedBeforeAll);
			expect(mockRelay.listTargetUrls()).not.toContain("https://example.test/temp-dispose-all");
			expect(mockRelay.browserMethods).not.toContain("Browser.close");
		} finally {
			await isoEval.disposeAll();
		}
	}, 30_000);
});
