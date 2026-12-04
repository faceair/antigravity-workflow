import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	closeDesktopEventTaps,
	createDesktopSession,
	desktopEscapeStops,
	desktopWindowRoster,
	forgetDesktopEscapeStops,
	macOSFrontApp,
} from "../native/desktop.js";
import * as nativeIndex from "../native/index.js";

describe("omp-desktop-natives addon", () => {
	afterAll(() => {
		closeDesktopEventTaps();
	});

	it("exports all desktop helpers from native/desktop.js and native/index.js", () => {
		expect(typeof createDesktopSession).toBe("function");
		expect(typeof desktopEscapeStops).toBe("function");
		expect(typeof forgetDesktopEscapeStops).toBe("function");
		expect(typeof closeDesktopEventTaps).toBe("function");
		expect(typeof desktopWindowRoster).toBe("function");
		expect(typeof macOSFrontApp).toBe("function");

		expect(typeof nativeIndex.DesktopSession).toBe("function");
		expect(typeof nativeIndex.MacOSFrontApp).toBe("function");
		expect(typeof nativeIndex.PowerAssertion).toBe("function");
		expect(typeof nativeIndex.desktopEscapeStops).toBe("function");
		expect(typeof nativeIndex.forgetDesktopEscapeStops).toBe("function");
		expect(typeof nativeIndex.closeDesktopEventTaps).toBe("function");
		expect(typeof nativeIndex.desktopWindowRoster).toBe("function");
		expect(typeof nativeIndex.macOSFrontApp).toBe("function");
		expect<string>(nativeIndex.DesktopKeyboardReturn.HandedBack).toBe("handedBack");
	});

	it("creates a DesktopSession, reads capabilities, checks escape stops, and retires cleanly", async () => {
		const session = createDesktopSession({ escapeStopKey: "test-key" });
		try {
			const caps = session.capabilities;
			expect(typeof caps).toBe("object");
			expect(caps).not.toBeNull();
			expect(typeof caps.backend).toBe("string");
			expect(caps.backend.length).toBeGreaterThan(0);
			expect(typeof caps.capture).toBe("boolean");
			expect(typeof caps.ax).toBe("boolean");
			expect(typeof caps.input).toBe("boolean");
			expect(typeof caps.backgroundWindowInput).toBe("boolean");
			expect(typeof caps.takeover).toBe("boolean");
			expect(typeof caps.applications).toBe("boolean");
			expect(typeof caps.menus).toBe("boolean");
			expect(typeof caps.heldInput).toBe("boolean");
			expect(typeof caps.spaces).toBe("boolean");
			expect(typeof caps.globalEscape).toBe("boolean");
			expect(typeof caps.secureInput).toBe("boolean");
			expect(typeof caps.capturePermission).toBe("string");
			expect(typeof caps.inputPermission).toBe("string");
			expect(typeof caps.axPermission).toBe("string");
			expect(typeof caps.displayCount).toBe("number");
			expect(typeof caps.screenLocked).toBe("boolean");
			expect(typeof caps.displayAsleep).toBe("boolean");

			const screenState = session.screenState;
			expect(typeof screenState.screenLocked).toBe("boolean");
			expect(typeof screenState.displayAsleep).toBe("boolean");

			expect(session.escapeStops).toBe(0);
			expect(desktopEscapeStops("test-key")).toBe(0);
			expect(session.controlState().active).toBe(false);

			const frontApp = macOSFrontApp();
			if (process.platform === "darwin") {
				if (frontApp !== null) {
					expect(typeof frontApp.keepInFront).toBe("function");
				}
			} else {
				expect(frontApp).toBeNull();
			}

			const roster = desktopWindowRoster();
			expect(Array.isArray(roster)).toBe(true);
		} finally {
			session.retire();
			await session.close();
			forgetDesktopEscapeStops("test-key");
			closeDesktopEventTaps();
		}
	});

	it("loads read-only pre-copied omp_desktop_natives.node without native/target/", async () => {
		const nativeDir = path.resolve(import.meta.dir, "../native");
		const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-ro-"));
		try {
			for (const file of [
				"loader.js",
				"desktop-adapter.js",
				"desktop.js",
				"index.js",
				"omp_desktop_natives.node",
			]) {
				fs.copyFileSync(path.join(nativeDir, file), path.join(stagingDir, file));
			}
			fs.chmodSync(path.join(stagingDir, "omp_desktop_natives.node"), 0o444);

			const desktopMod = await import(pathToFileURL(path.join(stagingDir, "desktop.js")).href);
			const indexMod = await import(pathToFileURL(path.join(stagingDir, "index.js")).href);

			expect(desktopMod.desktopEscapeStops("ro-key")).toBe(0);
			desktopMod.forgetDesktopEscapeStops("ro-key");
			expect(typeof indexMod.DesktopSession).toBe("function");
			const session = desktopMod.createDesktopSession({ escapeStopKey: "ro-key" });
			try {
				expect(typeof session.capabilities.backend).toBe("string");
			} finally {
				session.retire();
				await session.close();
				desktopMod.forgetDesktopEscapeStops("ro-key");
			}
		} finally {
			fs.rmSync(stagingDir, { recursive: true, force: true });
		}
	});

	it("works inside a Bun Worker thread via both native/desktop.js and native/index.js", async () => {
		const desktopUrl = new URL("../native/desktop.js", import.meta.url).href;
		const indexUrl = new URL("../native/index.js", import.meta.url).href;
		const workerSource = `
			import {
				createDesktopSession,
				desktopEscapeStops,
				forgetDesktopEscapeStops,
				closeDesktopEventTaps,
				desktopWindowRoster,
				macOSFrontApp,
			} from ${JSON.stringify(desktopUrl)};
			import * as nativeIndex from ${JSON.stringify(indexUrl)};

			const session = createDesktopSession({ escapeStopKey: "worker-key" });
			try {
				const caps = session.capabilities;
				const stops = desktopEscapeStops("worker-key");
				const roster = desktopWindowRoster();
				const front = macOSFrontApp();
				self.postMessage({
					ok: true,
					backend: caps.backend,
					capture: caps.capture,
					ax: caps.ax,
					input: caps.input,
					stops,
					rosterIsArray: Array.isArray(roster),
					frontOk: front === null || typeof front.keepInFront === "function",
					hasSessionClass: typeof nativeIndex.DesktopSession === "function",
					hasPowerAssertion: typeof nativeIndex.PowerAssertion === "function",
				});
			} finally {
				session.retire();
				await session.close();
				forgetDesktopEscapeStops("worker-key");
				closeDesktopEventTaps();
			}
		`;
		const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: "application/javascript" }));
		try {
			const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
				const worker = new Worker(workerUrl, { type: "module" });
				worker.onmessage = event => {
					worker.terminate();
					resolve(event.data as Record<string, unknown>);
				};
				worker.onerror = event => {
					worker.terminate();
					reject(event.error ?? new Error(event.message));
				};
			});
			expect(result.ok).toBe(true);
			expect(typeof result.backend).toBe("string");
			expect(typeof result.capture).toBe("boolean");
			expect(typeof result.ax).toBe("boolean");
			expect(typeof result.input).toBe("boolean");
			expect(result.stops).toBe(0);
			expect(result.rosterIsArray).toBe(true);
			expect(result.frontOk).toBe(true);
			expect(result.hasSessionClass).toBe(true);
			expect(result.hasPowerAssertion).toBe(true);
		} finally {
			URL.revokeObjectURL(workerUrl);
		}
	});
});
