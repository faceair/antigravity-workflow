import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DesktopCapabilities, DesktopCapture, DesktopDisplay } from "../native/index.js";
import {
	type ImageContentBlock,
	type RuntimeSessionContext,
	ToolError,
	usesCoordinateSafeImageSizing,
} from "../src/contracts";
import {
	activeComputerOwnerCount,
	type ComputerController,
	type ComputerPreludeController,
	ComputerSupervisor,
	ComputerWorkerCore,
	computerTurnInFlight,
	createComputerPrelude,
	getComputerStatus,
	isReadOnlyComputerCall,
	type NativeDesktopSession,
	renderComputerCall,
	smokeTestComputerWorker,
} from "../src/computer";
import type {
	ComputerWorkerInbound,
	ComputerWorkerOutbound,
	ComputerWorkerTransport,
} from "../src/computer/protocol";
import { EvalService } from "../src/eval";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeSession(
	sessionId: string,
	cwd: string,
	stateDir: string,
	overrides: Partial<RuntimeSessionContext> = {},
): RuntimeSessionContext {
	return {
		sessionId,
		cwd,
		modelName: "claude-sonnet-4",
		stateDir,
		...overrides,
	};
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
		.map(c => c.text)
		.join("");
}

function imagesOf(result: { content: Array<{ type: string }> }): ImageContentBlock[] {
	return result.content.filter((c): c is ImageContentBlock => c.type === "image");
}

const TINY_PNG_BYTES = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

function makeInMemoryWorkerPair(createSession: () => NativeDesktopSession) {
	const hostHandlers = new Set<(msg: ComputerWorkerOutbound) => void>();
	const workerHandlers = new Set<(msg: ComputerWorkerInbound) => void>();
	let core: ComputerWorkerCore | undefined;

	const workerTransport: ComputerWorkerTransport = {
		send(message) {
			queueMicrotask(() => {
				for (const handler of hostHandlers) handler(message);
			});
		},
		onMessage(handler) {
			workerHandlers.add(handler);
			return () => workerHandlers.delete(handler);
		},
		close() {
			workerHandlers.clear();
		},
	};

	const handle = {
		send(message: ComputerWorkerInbound) {
			queueMicrotask(() => {
				for (const handler of workerHandlers) handler(message);
			});
		},
		onMessage(handler: (msg: ComputerWorkerOutbound) => void) {
			hostHandlers.add(handler);
			return () => hostHandlers.delete(handler);
		},
		onError() {
			return () => {};
		},
		async terminate() {
			hostHandlers.clear();
			workerHandlers.clear();
		},
	};

	core = new ComputerWorkerCore(workerTransport, createSession);
	return { handle, core };
}

function makeMockNativeSession(overrides: Partial<NativeDesktopSession> = {}): {
	session: NativeDesktopSession;
	calls: string[];
	setEscapeStops(n: number): void;
} {
	const calls: string[] = [];
	let controlActive = false;
	let escapeStops = 0;
	const defaultCaps: DesktopCapabilities = {
		backend: "mock",
		displayServer: "MockServer",
		capture: true,
		input: true,
		ax: true,
		backgroundWindowInput: true,
		takeover: true,
		applications: true,
		menus: true,
		heldInput: true,
		spaces: false,
		globalEscape: true,
		secureInput: false,
		capturePermission: "granted",
		inputPermission: "granted",
		axPermission: "granted",
		displayCount: 1,
		screenLocked: false,
		displayAsleep: false,
	};
	const defaultDisplay: DesktopDisplay = {
		id: "mock-display-1",
		name: "Mock Display",
		x: 0,
		y: 0,
		width: 1920,
		height: 1080,
		scale: 2,
		pixelX: 0,
		pixelY: 0,
		pixelWidth: 3840,
		pixelHeight: 2160,
		isPrimary: true,
	};

	const session: NativeDesktopSession = {
		get capabilities() {
			return defaultCaps;
		},
		get screenState() {
			return { screenLocked: false, displayAsleep: false };
		},
		get escapeStops() {
			return escapeStops;
		},
		async listDisplays() {
			calls.push("listDisplays");
			return [defaultDisplay];
		},
		async listWindows() {
			calls.push("listWindows");
			return [];
		},
		async capture(target, caps): Promise<DesktopCapture> {
			calls.push(`capture:${target}:${caps?.maxWidth}x${caps?.maxHeight}`);
			return {
				data: new Uint8Array(TINY_PNG_BYTES),
				width: 1280,
				height: 720,
				sourceWidth: 3840,
				sourceHeight: 2160,
				coordinateWidth: 1280,
				coordinateHeight: 720,
				target,
				displays: [defaultDisplay],
				backend: "mock",
				displayServer: "MockServer",
				screenLocked: false,
				covered: false,
			};
		},
		async captureRegion(target, region, caps): Promise<DesktopCapture> {
			calls.push(`captureRegion:${target}:${caps?.maxWidth}x${caps?.maxHeight}`);
			return {
				data: new Uint8Array(TINY_PNG_BYTES),
				width: Math.round(region.width),
				height: Math.round(region.height),
				sourceWidth: Math.round(region.width),
				sourceHeight: Math.round(region.height),
				coordinateWidth: 1280,
				coordinateHeight: 720,
				region,
				target,
				displays: [defaultDisplay],
				backend: "mock",
				displayServer: "MockServer",
				screenLocked: false,
				covered: false,
			};
		},
		cancel() {
			calls.push("cancel");
			controlActive = false;
		},
		retire() {
			calls.push("retire");
		},
		holdDisplayUntilReleased() {
			calls.push("holdDisplayUntilReleased");
		},
		releaseDisplayAwake() {
			calls.push("releaseDisplayAwake");
		},
		setRunDeadline() {
			calls.push("setRunDeadline");
		},
		async listApplications() {
			calls.push("listApplications");
			return [{ id: "com.example.mock", name: "MockApp", path: "/Applications/MockApp.app", running: true, pid: 100 }];
		},
		async openApplication(id) {
			calls.push(`openApplication:${id}`);
			return { id, name: "MockApp", path: "/Applications/MockApp.app", running: true, pid: 100 };
		},
		async menuItems() {
			return [];
		},
		async menuSelect() {},
		async observe(target) {
			calls.push(`observe:${target}`);
			return {
				capture: await session.capture(target, null),
				accessibility: { text: "- window [ref=e1]", nodeCount: 1, truncated: false, covered: false },
			};
		},
		async holdKeys() {
			calls.push("holdKeys");
			return null;
		},
		async holdMouse() {
			calls.push("holdMouse");
			return null;
		},
		async acquireControl() {
			calls.push("acquireControl");
			controlActive = true;
			return { active: true };
		},
		releaseControl() {
			calls.push("releaseControl");
			controlActive = false;
		},
		controlState() {
			return { active: controlActive };
		},
		async bringToCurrentSpace() {},
		async click() {
			calls.push("click");
			return null;
		},
		async moveMouse() {
			calls.push("moveMouse");
			return null;
		},
		async drag() {
			calls.push("drag");
			return { focusReturn: undefined };
		},
		async scroll() {
			calls.push("scroll");
			return null;
		},
		async typeText() {
			calls.push("typeText");
			return {};
		},
		async keyChord() {
			calls.push("keyChord");
			return null;
		},
		async raiseWindow() {
			calls.push("raiseWindow");
		},
		async axSnapshot() {
			return { text: "- window [ref=e1]", nodeCount: 1, truncated: false, covered: false };
		},
		async axQuery() {
			return [];
		},
		async axElementAt() {
			return null;
		},
		async axFocused() {
			return null;
		},
		async axNode(ref) {
			return {
				ref,
				role: "button",
				nativeRole: "AXButton",
				title: "OK",
				enabled: true,
				focused: false,
				childCount: 0,
			};
		},
		async axAttributes() {
			return [];
		},
		async axChildren() {
			return [];
		},
		async axParent() {
			return null;
		},
		async axPerform() {},
		async axSetValue() {},
		async axSelectText() {
			return { start: 0, length: 0, text: "", focused: false };
		},
		async axFocus() {},
		async axClick() {
			return null;
		},
		async axType() {
			return {};
		},
		async axKeyChord() {
			return null;
		},
		async close() {
			calls.push("close");
		},
		...overrides,
	};

	return {
		session,
		calls,
		setEscapeStops(n: number) {
			escapeStops = n;
		},
	};
}

describe("Computer Eval Prelude", () => {
	const services: EvalService[] = [];
	const preludes: ComputerPreludeController[] = [];

	function newEvalWithComputer(): { svc: EvalService; computerPrelude: ComputerPreludeController } {
		const computerPrelude = createComputerPrelude();
		const svc = new EvalService({ preludes: [computerPrelude] });
		preludes.push(computerPrelude);
		services.push(svc);
		return { svc, computerPrelude };
	}

	afterEach(async () => {
		delete process.env.OMP_COMPUTER_CONTROL_ALLOW;
		delete process.env.OMP_COMPUTER_TAKEOVER;
		while (services.length > 0) {
			await services.pop()!.disposeAll();
		}
		while (preludes.length > 0) {
			await preludes.pop()!.disposeAll?.();
		}
	});

	afterAll(() => {
		for (const dir of tempDirs) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("worker smoke test passes via real Bun Worker", async () => {
		await smokeTestComputerWorker();
	});

	test("call validation and read-only approval classification strip act/expect", () => {
		expect(isReadOnlyComputerCall([{ method: "capabilities", args: [] }])).toBe(true);
		expect(isReadOnlyComputerCall([{ method: "displays", args: [] }])).toBe(true);
		expect(isReadOnlyComputerCall([{ method: "window", args: ["1"] }, { method: "ax", args: [] }])).toBe(true);
		expect(isReadOnlyComputerCall([{ method: "window", args: ["1"] }, { method: "menu.items", args: [] }])).toBe(
			false,
		);
		expect(isReadOnlyComputerCall([{ method: "ref", args: ["e1"] }, { method: "press", args: [] }])).toBe(false);
		expect(renderComputerCall([{ method: "window", args: ["42"] }, { method: "ax", args: [{ maxDepth: 4 }] }])).toBe(
			'return await desktop.windowAccess("42").ax({"maxDepth":4});',
		);

		expect(() => isReadOnlyComputerCall([])).toThrow(/non-empty/);
		expect(() => isReadOnlyComputerCall([{ method: "unknownMethod", args: [] }])).toThrow(/Unknown desktop method/);
		expect(() =>
			isReadOnlyComputerCall([{ method: "window", args: ["1"] }, { method: "act", args: ["Save"] }]),
		).toThrow(/Unknown window method "act"/);
		expect(() =>
			isReadOnlyComputerCall([{ method: "window", args: ["1"] }, { method: "expect", args: ["Done"] }]),
		).toThrow(/Unknown window method "expect"/);
	});

	test("standalone prelude validates schemas, describes calls, and reports status", async () => {
		const computerPrelude = createComputerPrelude();
		preludes.push(computerPrelude);
		const workDir = createTempDir("comp-standalone-work-");
		const stateDir = createTempDir("comp-standalone-state-");
		const session = makeSession("comp-standalone", workDir, stateDir);

		expect(computerPrelude.name).toBe("computer");
		expect(computerPrelude.exports).toEqual(["computer"]);
		expect(computerPrelude.javascript).not.toContain("win.act");
		expect(computerPrelude.python).not.toContain("def act(");

		expect(computerPrelude.describeCall?.({ action: "capabilities" }, undefined).call).toBe("capabilities");
		expect(
			computerPrelude.describeCall?.(
				{ action: "call", chain: [{ method: "type", args: ["secret"] }] },
				undefined,
			).call,
		).toBe("desktop.type(<hidden>)");

		await expect(computerPrelude.invoke({ action: "bogus" }, { session, toolCallId: "t1" })).rejects.toThrow(
			/invalid arguments/,
		);
		await expect(
			computerPrelude.invoke({ action: "capabilities", extra: 1 }, { session, toolCallId: "t2" }),
		).rejects.toThrow(/unknown property "extra"/);

		const capResult = await computerPrelude.invoke({ action: "capabilities" }, { session, toolCallId: "t3" });
		expect(capResult.isError).toBeUndefined();
		const caps = capResult.details as DesktopCapabilities;
		expect(typeof caps.backend).toBe("string");
		expect(typeof caps.capturePermission).toBe("string");
		expect(typeof caps.inputPermission).toBe("string");
		expect(typeof caps.axPermission).toBe("string");

		const status = await getComputerStatus(session.sessionId);
		expect(status.activeSessionCount).toBeGreaterThanOrEqual(1);
		expect(status.capabilities?.backend).toBe(caps.backend);

		await computerPrelude.disposeSession?.(session.sessionId);
	});

	test("JS Eval integration: capabilities, displays, apps.list, read_only guards, option validation, close", async () => {
		const { svc } = newEvalWithComputer();
		const workDir = createTempDir("comp-js-work-");
		const stateDir = createTempDir("comp-js-state-");
		const session = makeSession("comp-js", workDir, stateDir);

		const capsRes = await svc.execute(
			{
				language: "js",
				code: `
					const caps = await computer.capabilities();
					let displaysOk = false;
					if (caps.capturePermission === "granted") {
						const displays = await computer.displays();
						displaysOk = Array.isArray(displays);
					} else {
						try {
							await computer.displays();
						} catch (err) {
							displaysOk = err.message.includes("PermissionDenied:");
						}
					}
					const apps = await computer.apps.list({ runningOnly: true });
					JSON.stringify({
						hasBackend: typeof caps?.backend === "string",
						hasPerms: typeof caps?.capturePermission === "string" && typeof caps?.axPermission === "string",
						displaysOk,
						appsIsArray: Array.isArray(apps) && apps.length > 0,
					});
				`,
			},
			session,
		);
		expect(capsRes.isError).toBe(false);
		expect(textOf(capsRes)).toContain('"hasBackend":true');
		expect(textOf(capsRes)).toContain('"hasPerms":true');
		expect(textOf(capsRes)).toContain('"displaysOk":true');
		expect(textOf(capsRes)).toContain('"appsIsArray":true');

		// computer.run with read_only: true succeeds for read calls and blocks mutations before touching OS
		const roRes = await svc.execute(
			{
				language: "js",
				code: `
					const caps = await computer.run(async ({ desktop }) => desktop.capabilities(), { read_only: true });
					let clipErr = "";
					try {
						await computer.run(async ({ desktop }) => { await desktop.clipboard.write("blocked"); }, { read_only: true });
					} catch (err) {
						clipErr = err.message;
					}
					let clickErr = "";
					try {
						await computer.run(async ({ desktop }) => { await desktop.click(10, 10); }, { read_only: true });
					} catch (err) {
						clickErr = err.message;
					}
					JSON.stringify({ backend: caps.backend, clipErr, clickErr });
				`,
			},
			session,
		);
		expect(roRes.isError).toBe(false);
		expect(textOf(roRes)).toContain("read-only run: 'clipboard.write' requires read_only: false");
		expect(textOf(roRes)).toContain("read-only run: 'click' requires read_only: false");

		// Unknown option validation error
		const optErrRes = await svc.execute(
			{
				language: "js",
				code: `
					let errMsg = "";
					try {
						await computer.windows({ unknownOption: 1 });
					} catch (err) {
						errMsg = err.message;
					}
					errMsg;
				`,
			},
			session,
		);
		expect(optErrRes.isError).toBe(false);
		expect(textOf(optErrRes)).toContain("unknown option(s): unknownOption");

		// Close and reopen session cleanly
		const closeRes = await svc.execute(
			{
				language: "js",
				code: `
					await computer.close();
					const reopened = await computer.capabilities();
					typeof reopened.backend;
				`,
			},
			session,
		);
		expect(closeRes.isError).toBe(false);
		expect(textOf(closeRes)).toContain("string");
	});

	test("Python Eval integration: capabilities, displays, apps.list, and read_only guards", async () => {
		const { svc } = newEvalWithComputer();
		const workDir = createTempDir("comp-py-work-");
		const stateDir = createTempDir("comp-py-state-");
		const session = makeSession("comp-py", workDir, stateDir);

		const pyRes = await svc.execute(
			{
				language: "py",
				code: `
import json
caps = await computer.capabilities()
displays_ok = False
if caps.get("capturePermission") == "granted":
    displays = await computer.displays()
    displays_ok = isinstance(displays, list)
else:
    try:
        await computer.displays()
    except Exception as exc:
        displays_ok = "PermissionDenied:" in str(exc)
apps = await computer.apps.list(runningOnly=True)
ro_caps = await computer.run("return desktop.capabilities()", read_only=True)

clip_err = ""
try:
    await computer.run("await desktop.clipboard.write('nope')", read_only=True)
except Exception as exc:
    clip_err = str(exc)

click_err = ""
try:
    await computer.run("await desktop.click(1, 1)", read_only=True)
except Exception as exc:
    click_err = str(exc)

print(json.dumps({
    "backend": caps["backend"],
    "roBackend": ro_caps["backend"],
    "displaysOk": displays_ok,
    "appsOk": isinstance(apps, list) and len(apps) > 0,
    "clipErr": clip_err,
    "clickErr": click_err,
}))
`,
			},
			session,
		);
		expect(pyRes.isError).toBe(false);
		const out = textOf(pyRes);
		expect(out).toContain('"displaysOk": true');
		expect(out).toContain('"appsOk": true');
		expect(out).toContain("read-only run: 'clipboard.write' requires read_only: false");
		expect(out).toContain("read-only run: 'click' requires read_only: false");
	});

	test("Coordinate-safe capture caps, screenshot emission, control confirmation, escape-stop, and turn lifecycle", async () => {
		const calls: string[] = [];
		const mocks = new Map<string, ReturnType<typeof makeMockNativeSession>>();
		const escapeCounts = new Map<string, number>();
		const confirmations: Array<{ reason: string; timeoutMs: number }> = [];
		const workDir = createTempDir("comp-mock-work-");
		const stateDir = createTempDir("comp-mock-state-");

		const prelude = createComputerPrelude(session => {
			const sessionMock = makeMockNativeSession();
			const origCapture = sessionMock.session.capture.bind(sessionMock.session);
			sessionMock.session.capture = async (target, caps) => {
				calls.push(`capture:${target}:${caps?.maxWidth}x${caps?.maxHeight}`);
				return origCapture(target, caps);
			};
			mocks.set(session.sessionId, sessionMock);
			const { handle } = makeInMemoryWorkerPair(() => sessionMock.session);
			return new ComputerSupervisor(
				() => handle,
				undefined,
				undefined,
				{
					read: key => escapeCounts.get(key) ?? 0,
					forget: key => escapeCounts.delete(key),
				},
			);
		});
		preludes.push(prelude);
		const svc = new EvalService({ preludes: [prelude] });
		services.push(svc);

		// 1. Claude-family model gets 1280x896 coordinate-safe capture caps
		const claudeSession = makeSession("comp-claude", workDir, stateDir, {
			modelName: "claude-opus-4-6",
			confirmControl: async (reason, timeoutMs) => {
				confirmations.push({ reason, timeoutMs });
				return "granted";
			},
		});

		prelude.onTurnStart?.(claudeSession.sessionId);
		expect(computerTurnInFlight(claudeSession.sessionId)).toBe(1);

		const shotRes = await svc.execute(
			{
				language: "js",
				code: `
					const shot = await computer.screenshot();
					const acq = await computer.control.acquire({ reason: "Test control confirmation" });
					JSON.stringify({ shot, acq });
				`,
			},
			claudeSession,
		);
		expect(shotRes.isError).toBe(false);
		const claudeMock = mocks.get(claudeSession.sessionId)!;
		expect(calls).toContain("capture:desktop:1280x896");
		expect(claudeMock.calls).toContain("acquireControl");
		expect(confirmations.length).toBe(1);
		expect(confirmations[0]!.reason).toBe("Test control confirmation");
		const imgs = imagesOf(shotRes);
		expect(imgs.length).toBe(1);
		expect(imgs[0]!.detail).toBe("original");

		// Clean up temp screenshot PNG produced by emitScreenshot
		const match = textOf(shotRes).match(/→ ([^\s\n]+\.png)/);
		if (match?.[1] && fs.existsSync(match[1])) {
			fs.rmSync(match[1], { force: true });
		}

		// Turn end revokes control and clears display turn
		await prelude.onTurnEnd?.(claudeSession.sessionId);
		expect(computerTurnInFlight(claudeSession.sessionId)).toBeUndefined();
		expect(claudeMock.calls).toContain("cancel");
		expect(claudeMock.calls).toContain("releaseDisplayAwake");

		// 2. Gemini-family model retains 3840x2400 capture caps and no-ui control fallback when confirmControl absent
		const geminiSession = makeSession("comp-gemini", workDir, stateDir, {
			modelName: "gemini-2.5-pro",
		});
		const geminiRes = await svc.execute(
			{
				language: "js",
				code: `
					const shot = await computer.screenshot({ silent: true });
					const acq = await computer.control.acquire({ reason: "No UI check" });
					JSON.stringify({ shot, acq });
				`,
			},
			geminiSession,
		);
		expect(geminiRes.isError).toBe(false);
		expect(calls).toContain("capture:desktop:3840x2400");
		expect(textOf(geminiRes)).toContain('"active":false,"reason":"no-ui"');
		expect(imagesOf(geminiRes).length).toBe(0);

		const silentMatch = textOf(geminiRes).match(/"path":"([^"]+\.png)"/);
		if (silentMatch?.[1] && fs.existsSync(silentMatch[1])) {
			fs.rmSync(silentMatch[1], { force: true });
		}

		// 3. Escape stop blocks subsequent calls until onTurnStart acknowledges
		const claudeEscapeRead = { count: 0 };
		const escapedSession = makeSession("comp-escaped", workDir, stateDir, { modelName: "claude-sonnet-4" });
		const sm = makeMockNativeSession();
		const escapePrelude = createComputerPrelude(() => {
			return new ComputerSupervisor(
				() => makeInMemoryWorkerPair(() => sm.session).handle,
				undefined,
				undefined,
				{
					read: () => claudeEscapeRead.count,
					forget: () => {},
				},
			);
		});
		preludes.push(escapePrelude);
		const escapeSvc = new EvalService({ preludes: [escapePrelude] });
		services.push(escapeSvc);

		// Simulate Escape pressed during/before native call
		claudeEscapeRead.count = 1;
		sm.setEscapeStops(1);
		const firstAttempt = await escapeSvc.execute(
			{ language: "js", code: `await computer.displays();` },
			escapedSession,
		);
		expect(firstAttempt.isError).toBe(true);
		expect(textOf(firstAttempt)).toContain("pressed Escape to stop computer use");

		// Subsequent call is refused before touching worker
		const refusedAttempt = await escapeSvc.execute(
			{ language: "js", code: `await computer.displays();` },
			escapedSession,
		);
		expect(refusedAttempt.isError).toBe(true);
		expect(textOf(refusedAttempt)).toContain("Computer use is stopped for this turn");

		// Next turn acknowledges Escape stop
		escapePrelude.onTurnStart?.(escapedSession.sessionId);
		const recoveredRes = await escapeSvc.execute(
			{
				language: "js",
				code: `const d = await computer.displays(); d.length;`,
			},
			escapedSession,
		);
		expect(recoveredRes.isError).toBe(false);
		expect(textOf(recoveredRes).trim()).toBe("1");

		// 4. disposeSession cleans up controller registration
		const beforeCount = activeComputerOwnerCount();
		expect(beforeCount).toBeGreaterThanOrEqual(3);
		await prelude.disposeSession?.(claudeSession.sessionId);
		await prelude.disposeSession?.(geminiSession.sessionId);
		await escapePrelude.disposeSession?.(escapedSession.sessionId);
		expect(activeComputerOwnerCount()).toBe(0);
	});

	test("Mandatory takeover confirmation gates fallback takeover and auto model applies 1280x896 capture caps", async () => {
		expect(usesCoordinateSafeImageSizing("auto")).toBe(true);

		const workDir = createTempDir("comp-takeover-work-");
		const stateDir = createTempDir("comp-takeover-state-");
		const sessionMocks = new Map<string, ReturnType<typeof makeMockNativeSession>>();
		const mockWindow = {
			id: "42",
			app: "MockApp",
			title: "Mock Window",
			x: 0,
			y: 0,
			width: 800,
			height: 600,
			focused: false,
			pid: 100,
		};

		const prelude = createComputerPrelude(session => {
			const sm = makeMockNativeSession({
				async listWindows() {
					sm.calls.push("listWindows");
					return [mockWindow];
				},
				async click(_target, _x, _y, opts) {
					if (!opts?.takeover) {
						sm.calls.push("click:background");
						throw new ToolError("BackgroundUnavailable: target window cannot accept background clicks");
					}
					sm.calls.push("click:takeover");
					return null;
				},
			});
			sessionMocks.set(session.sessionId, sm);
			const { handle } = makeInMemoryWorkerPair(() => sm.session);
			return new ComputerSupervisor(() => handle);
		});
		preludes.push(prelude);
		const svc = new EvalService({ preludes: [prelude] });
		services.push(svc);

		// 1. "auto" model applies 1280x896 capture caps
		const deniedSignals: AbortSignal[] = [];
		const deniedReasons: string[] = [];
		const deniedSession = makeSession("comp-auto-denied", workDir, stateDir, {
			modelName: "auto",
			confirmControl: async (reason, _timeoutMs, signal) => {
				deniedReasons.push(reason);
				if (signal) deniedSignals.push(signal);
				return "denied";
			},
		});

		const autoShot = await svc.execute(
			{
				language: "js",
				code: `await computer.screenshot({ silent: true });`,
			},
			deniedSession,
		);
		expect(autoShot.isError).toBe(false);
		expect(sessionMocks.get(deniedSession.sessionId)!.calls).toContain("capture:desktop:1280x896");
		const shotMatch = textOf(autoShot).match(/"path":"([^"]+\.png)"/);
		if (shotMatch?.[1] && fs.existsSync(shotMatch[1])) {
			fs.rmSync(shotMatch[1], { force: true });
		}

		// 2. BackgroundUnavailable fallback triggers confirmControl; "denied" blocks foreground click with PermissionDenied
		const deniedRes = await svc.execute(
			{
				language: "js",
				code: `
					const win = await computer.window("42");
					await win.click(10, 20);
				`,
			},
			deniedSession,
		);
		expect(deniedRes.isError).toBe(true);
		expect(textOf(deniedRes)).toContain("PermissionDenied");
		expect(deniedReasons.length).toBe(1);
		expect(deniedReasons[0]).toContain("Foreground desktop takeover");
		expect(deniedSignals.length).toBe(1);
		expect(deniedSignals[0]!.aborted).toBe(false);
		const deniedCalls = sessionMocks.get(deniedSession.sessionId)!.calls;
		expect(deniedCalls).toContain("click:background");
		expect(deniedCalls).not.toContain("acquireControl");
		expect(deniedCalls).not.toContain("click:takeover");

		// 3. When confirmControl returns "granted", fallback takeover acquires control and executes click
		const grantedSignals: AbortSignal[] = [];
		const grantedReasons: string[] = [];
		const grantedSession = makeSession("comp-auto-granted", workDir, stateDir, {
			modelName: "auto",
			confirmControl: async (reason, _timeoutMs, signal) => {
				grantedReasons.push(reason);
				if (signal) grantedSignals.push(signal);
				return "granted";
			},
		});

		const grantedRes = await svc.execute(
			{
				language: "js",
				code: `
					const win = await computer.window("42");
					await win.click(10, 20);
					const second = await win.click(15, 25);
					"ok";
				`,
			},
			grantedSession,
		);
		expect(grantedRes.isError).toBe(false);
		expect(textOf(grantedRes)).toContain("ok");
		expect(grantedReasons.length).toBe(1);
		expect(grantedSignals.length).toBe(1);
		expect(grantedSignals[0]!.aborted).toBe(false);
		const grantedCalls = sessionMocks.get(grantedSession.sessionId)!.calls;
		expect(grantedCalls).toContain("click:background");
		expect(grantedCalls).toContain("acquireControl");
		expect(grantedCalls.filter(c => c === "click:takeover").length).toBe(2);

		// 4. Aborting a run while confirmControl is pending aborts the threaded signal
		let pendingControlSignal: AbortSignal | undefined;
		const controlAsked = Promise.withResolvers<void>();
		const abortAc = new AbortController();
		const abortedSession = makeSession("comp-auto-aborted", workDir, stateDir, {
			modelName: "auto",
			confirmControl: async (_reason, _timeoutMs, signal) => {
				pendingControlSignal = signal;
				controlAsked.resolve();
				return await new Promise<"denied">(resolve => {
					signal?.addEventListener("abort", () => resolve("denied"), { once: true });
				});
			},
		});
		const runPromise = svc.execute(
			{
				language: "js",
				code: `
					const win = await computer.window("42");
					await win.click(10, 20);
				`,
			},
			abortedSession,
			abortAc.signal,
		);
		await controlAsked.promise;
		expect(pendingControlSignal).toBeDefined();
		expect(pendingControlSignal!.aborted).toBe(false);
		abortAc.abort();
		const abortedRes = await runPromise;
		expect(abortedRes.isError).toBe(true);
		expect(pendingControlSignal!.aborted).toBe(true);
	});

	test("macOS quartz menu-opening actions require foreground takeover confirmation before opening menus", async () => {
		const workDir = createTempDir("comp-quartz-menu-work-");
		const stateDir = createTempDir("comp-quartz-menu-state-");
		const sessionMocks = new Map<string, ReturnType<typeof makeMockNativeSession>>();
		const mockWindow = {
			id: "77",
			app: "MockQuartzApp",
			title: "Quartz Window",
			x: 0,
			y: 0,
			width: 800,
			height: 600,
			focused: false,
			pid: 200,
		};

		const prelude = createComputerPrelude(session => {
			const baseMock = makeMockNativeSession({
				get capabilities(): DesktopCapabilities {
					return {
						backend: "quartz",
						displayServer: "Quartz",
						capture: true,
						input: true,
						ax: true,
						backgroundWindowInput: true,
						takeover: true,
						applications: true,
						menus: true,
						heldInput: true,
						spaces: true,
						globalEscape: true,
						secureInput: false,
						capturePermission: "granted",
						inputPermission: "granted",
						axPermission: "granted",
						displayCount: 1,
						screenLocked: false,
						displayAsleep: false,
					};
				},
				async listWindows() {
					baseMock.calls.push("listWindows");
					return [mockWindow];
				},
				async axNode(ref) {
					if (ref === "e-pop") {
						return {
							ref,
							role: "popUpButton",
							nativeRole: "AXPopUpButton",
							title: "Format",
							enabled: true,
							focused: false,
							childCount: 0,
						};
					}
					return {
						ref,
						role: "button",
						nativeRole: "AXButton",
						title: "ContextTarget",
						enabled: true,
						focused: false,
						childCount: 0,
					};
				},
				async axPerform(ref, action, menu) {
					baseMock.calls.push(`axPerform:${ref}:${action}:${menu ? menu.join("/") : ""}`);
				},
				async menuItems(_target, path) {
					baseMock.calls.push(`menuItems:${path ? path.join("/") : ""}`);
					return [];
				},
				async menuSelect(_target, path) {
					baseMock.calls.push(`menuSelect:${path.join("/")}`);
				},
				async axKeyChord(ref, keys, opts) {
					if (opts?.refuseMenu) {
						baseMock.calls.push(`axKeyChord:probed-refuseMenu:${ref}:${keys.join("+")}`);
						throw new ToolError(
							"BackgroundUnavailable: the key press on window 77 (MockQuartzApp), which lands on a menu button or popup button, would open its menu; nothing was sent",
						);
					}
					baseMock.calls.push(`axKeyChord:sent:${ref}:${keys.join("+")}`);
					return null;
				},
				async keyChord(_target, keys, opts) {
					if (opts?.refuseMenu) {
						baseMock.calls.push(`keyChord:probed-refuseMenu:${keys.join("+")}`);
						throw new ToolError(
							"BackgroundUnavailable: the key press on window 77 (MockQuartzApp), which lands on a menu button or popup button, would open its menu; nothing was sent",
						);
					}
					baseMock.calls.push(`keyChord:sent:${keys.join("+")}`);
					return null;
				},
				async holdKeys(_target, keys, opts) {
					if (opts?.refuseMenu) {
						baseMock.calls.push(`holdKeys:probed-refuseMenu:${keys.join("+")}`);
						throw new ToolError(
							"BackgroundUnavailable: the key hold on window 77 (MockQuartzApp), which starts on a menu button or popup button, would open its menu; nothing was sent",
						);
					}
					baseMock.calls.push(`holdKeys:sent:${keys.join("+")}`);
					return null;
				},
				async click(_target, _x, _y, opts) {
					if (opts?.refuseMenu) {
						baseMock.calls.push("click:probed-refuseMenu");
						throw new ToolError(
							"BackgroundUnavailable: the click, which lands on a menu button or popup button, would open its menu; nothing was sent",
						);
					}
					baseMock.calls.push("click:opened-menu");
					return null;
				},
			});
			sessionMocks.set(session.sessionId, baseMock);
			const { handle } = makeInMemoryWorkerPair(() => baseMock.session);
			return new ComputerSupervisor(() => handle);
		});
		preludes.push(prelude);
		const svc = new EvalService({ preludes: [prelude] });
		services.push(svc);

		// 1. Denied confirmation blocks AXShowMenu, AXPopUpButton press()/press("space"), win.menu.items/select, win.press("down"), and coordinate click hitting a menu button
		const deniedPrompts: string[] = [];
		const deniedSession = makeSession("quartz-menu-denied", workDir, stateDir, {
			confirmControl: async reason => {
				deniedPrompts.push(reason);
				return "denied";
			},
		});

		for (const snippet of [
			`const w = await computer.window("77"); await w.ref("e-btn").perform("AXShowMenu");`,
			`const w = await computer.window("77"); await w.ref("e-pop").press();`,
			`const w = await computer.window("77"); await w.ref("e-pop").press("space");`,
			`const w = await computer.window("77"); await w.ref("e-pop").press(["option+down"]);`,
			`const w = await computer.window("77"); await w.menu.items();`,
			`const w = await computer.window("77"); await w.menu.select("File", "Save");`,
			`const w = await computer.window("77"); await w.press("down");`,
			`const w = await computer.window("77"); await w.press(["option+down"]);`,
			`const w = await computer.window("77"); await w.holdKeys(["space"], { duration: 0.1 });`,
			`const w = await computer.window("77"); await w.click(40, 40);`,
		]) {
			const res = await svc.execute({ language: "js", code: snippet }, deniedSession);
			expect(res.isError).toBe(true);
			expect(textOf(res)).toContain("PermissionDenied");
		}

		expect(deniedPrompts.length).toBe(10);
		const deniedCalls = sessionMocks.get(deniedSession.sessionId)!.calls;
		expect(deniedCalls).toContain("click:probed-refuseMenu");
		expect(deniedCalls).toContain("keyChord:probed-refuseMenu:down");
		expect(deniedCalls).toContain("keyChord:probed-refuseMenu:option+down");
		expect(deniedCalls).toContain("holdKeys:probed-refuseMenu:space");
		expect(deniedCalls).not.toContain("acquireControl");
		expect(deniedCalls).not.toContain("click:opened-menu");
		expect(deniedCalls.some(c => c.startsWith("keyChord:sent:"))).toBe(false);
		expect(deniedCalls.some(c => c.startsWith("holdKeys:sent:"))).toBe(false);
		expect(deniedCalls.some(c => c.startsWith("axKeyChord:"))).toBe(false);
		expect(deniedCalls.some(c => c.startsWith("menuItems:"))).toBe(false);
		expect(deniedCalls.some(c => c.startsWith("menuSelect:"))).toBe(false);
		expect(deniedCalls.some(c => c.startsWith("axPerform:"))).toBe(false);

		// 2. Keyboard chord (["option+down"]) alone triggers refuseMenu -> confirmControl -> acquireControl -> rerun without refuseMenu
		const keyGrantedPrompts: string[] = [];
		const keyGrantedSession = makeSession("quartz-key-first-granted", workDir, stateDir, {
			confirmControl: async reason => {
				keyGrantedPrompts.push(reason);
				return "granted";
			},
		});
		const keyOkRes = await svc.execute(
			{
				language: "js",
				code: `
					const w = await computer.window("77");
					await w.press(["option+down"]);
					"key-menu-ok";
				`,
			},
			keyGrantedSession,
		);
		expect(keyOkRes.isError).toBe(false);
		expect(textOf(keyOkRes)).toContain("key-menu-ok");
		expect(keyGrantedPrompts.length).toBe(1);
		const keyGrantedCalls = sessionMocks.get(keyGrantedSession.sessionId)!.calls;
		expect(keyGrantedCalls).toContain("keyChord:probed-refuseMenu:option+down");
		expect(keyGrantedCalls).toContain("acquireControl");
		expect(keyGrantedCalls).toContain("keyChord:sent:option+down");

		// 3. Granted confirmation acquires control once and allows menu-opening click, keyboard chords, win.menu, and AX actions
		const grantedPrompts: string[] = [];
		const grantedSession = makeSession("quartz-menu-granted", workDir, stateDir, {
			confirmControl: async reason => {
				grantedPrompts.push(reason);
				return "granted";
			},
		});

		const okRes = await svc.execute(
			{
				language: "js",
				code: `
					const w = await computer.window("77");
					await w.click(40, 40);
					await w.press("down");
					await w.ref("e-pop").press("space");
					await w.menu.items();
					await w.menu.select("File", "Save");
					await w.ref("e-pop").press();
					await w.ref("e-btn").perform("AXShowMenu");
					"menus-ok";
				`,
			},
			grantedSession,
		);
		expect(okRes.isError).toBe(false);
		expect(textOf(okRes)).toContain("menus-ok");
		expect(grantedPrompts.length).toBe(1);
		const grantedCalls = sessionMocks.get(grantedSession.sessionId)!.calls;
		expect(grantedCalls).toContain("click:probed-refuseMenu");
		expect(grantedCalls).toContain("acquireControl");
		expect(grantedCalls).toContain("click:opened-menu");
		expect(grantedCalls).toContain("keyChord:sent:down");
		expect(grantedCalls).toContain("axKeyChord:sent:e-pop:space");
		expect(grantedCalls).toContain("menuItems:");
		expect(grantedCalls).toContain("menuSelect:File/Save");
		expect(grantedCalls).toContain("axPerform:e-pop:press:");
		expect(grantedCalls).toContain("axPerform:e-btn:axshowmenu:");
	});
});
