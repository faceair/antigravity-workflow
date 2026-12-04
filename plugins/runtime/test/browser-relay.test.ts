import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	browserRelayEndpointsDir,
	discoverRelayEndpointRecords,
	discoverRelayEndpoints,
	encodeNativeFrame,
	extensionIdForPath,
	installBrowserRelay,
	listRelayTargets,
	NATIVE_HOST,
	NativeFrameReader,
	probeRelayInstance,
	publishRelayEndpoint,
	readRelayExtensionStamp,
	relayEndpointFor,
	relayEndpointsToSearch,
	RELAY_RECHECK_PATH,
	serveNativeRelayHost,
	startRelayServer,
} from "../src/browser/relay/index";

const PLUGIN_ROOT = path.resolve(import.meta.dir, "..");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

describe("browser-relay extension dist", () => {
	test("dist/manifest.json, background.js, and icons exist and are valid", async () => {
		const distDir = path.join(PLUGIN_ROOT, "browser-relay-extension", "dist");
		const manifestRaw = await Bun.file(path.join(distDir, "manifest.json")).text();
		const manifest = JSON.parse(manifestRaw) as {
			manifest_version: number;
			permissions: string[];
			host_permissions: string[];
			background: { service_worker: string; type?: string };
			icons: Record<string, string>;
		};

		expect(manifest.manifest_version).toBe(3);
		expect(manifest.permissions).toEqual(
			expect.arrayContaining([
				"debugger",
				"tabs",
				"tabGroups",
				"scripting",
				"nativeMessaging",
				"downloads",
				"storage",
			]),
		);
		expect(manifest.host_permissions).toContain("<all_urls>");
		expect(manifest.background.service_worker).toBe("background.js");
		expect(manifest.background.type).toBe("module");

		const bgCode = await Bun.file(path.join(distDir, "background.js")).text();
		expect(bgCode.length).toBeGreaterThan(1000);
		expect(bgCode).toContain(NATIVE_HOST);

		for (const size of ["16", "32", "48", "128"]) {
			expect(manifest.icons[size]).toBe(`icons/omp-${size}.png`);
			expect(await Bun.file(path.join(distDir, `icons/omp-${size}.png`)).exists()).toBe(true);
		}
	});
});

describe("relay server, probe, and bridge", () => {
	test("enforces loopback token auth, rejects /ext when allowExtWebSocket=false, and serves 503->200 after hello", async () => {
		const server = startRelayServer({ port: 0, group: false });
		const baseUrl = `http://127.0.0.1:${server.port}`;
		let extWs: WebSocket | undefined;

		try {
			expect(server.authToken.length).toBeGreaterThan(10);

			// Unauthenticated requests get 401 across HTTP & WS routes.
			expect((await fetch(`${baseUrl}/json/version`)).status).toBe(401);
			expect((await fetch(`${baseUrl}/json/list`)).status).toBe(401);
			expect((await fetch(`${baseUrl}${RELAY_RECHECK_PATH}`, { method: "POST" })).status).toBe(401);
			expect(
				(
					await fetch(`${baseUrl}/cdp`, {
						headers: { Upgrade: "websocket", Connection: "Upgrade" },
					})
				).status,
			).toBe(401);

			// Before extension connects, /json/version with token returns 503.
			const before = await probeRelayInstance(baseUrl, { token: server.authToken });
			expect(before).not.toBeNull();
			expect(before!.status).toBe(503);
			expect(before!.ready).toBe(false);
			expect(typeof before!.version?.ompRelayInstance).toBe("string");

			// /cdp with token rejects browser-originated WebSocket upgrades (403).
			const forbiddenRes = await fetch(`${baseUrl}/cdp?token=${encodeURIComponent(server.authToken)}`, {
				headers: {
					Origin: "https://evil.example",
					Upgrade: "websocket",
					Connection: "Upgrade",
				},
			});
			expect(forbiddenRes.status).toBe(403);

			// Connect mock extension to /ext?token=... and send hello with mock tabs.
			extWs = new WebSocket(`ws://127.0.0.1:${server.port}/ext?token=${encodeURIComponent(server.authToken)}`);
			await new Promise<void>((resolve, reject) => {
				extWs!.onopen = () => resolve();
				extWs!.onerror = err => reject(err);
			});

			extWs.send(
				JSON.stringify({
					t: "hello",
					instanceId: "test-browser-1",
					browserSession: "session-1",
					userAgent: "Mozilla/5.0 TestChrome/130.0.0.0",
					browserVersion: "Chrome/130.0.0.0",
					discardedTabsProtocol: 1,
					ompVersion: "1.0.0",
					tabs: [
						{
							tabId: 101,
							url: "https://example.com/page",
							title: "Example Page",
							active: true,
							discarded: false,
							windowId: 1,
							pinned: false,
							groupId: -1,
							status: "complete",
						},
						{
							tabId: 102,
							url: "chrome://settings",
							title: "Settings",
							active: false,
							discarded: false,
							windowId: 1,
							pinned: false,
							groupId: -1,
						},
					],
					attachedTabIds: [],
				}),
			);

			// Wait until bridge processes the hello frame.
			let readyProbe = await probeRelayInstance(baseUrl, { token: server.authToken });
			for (let i = 0; i < 20 && (!readyProbe || !readyProbe.ready); i++) {
				await Bun.sleep(20);
				readyProbe = await probeRelayInstance(baseUrl, { token: server.authToken });
			}

			expect(readyProbe).not.toBeNull();
			expect(readyProbe!.status).toBe(200);
			expect(readyProbe!.ready).toBe(true);
			expect(readyProbe!.version?.Browser).toBe("Chrome/130.0.0.0");
			expect(readyProbe!.version?.webSocketDebuggerUrl).toBe(
				`ws://127.0.0.1:${server.port}/cdp?token=${encodeURIComponent(server.authToken)}`,
			);

			const targets = await listRelayTargets(baseUrl, { token: server.authToken });
			expect(targets).not.toBeNull();
			expect(targets!.length).toBe(1);
			expect(targets![0]!.type).toBe("page");
			expect(targets![0]!.url).toBe("https://example.com/page");
			expect(targets![0]!.title).toBe("Example Page");
			expect(targets![0]!.id).toMatch(/^PAGE.+\.101$/);
		} finally {
			extWs?.close();
			server.stop();
		}

		// allowExtWebSocket: false rejects /ext upgrades even with a valid token.
		const lockedServer = startRelayServer({ port: 0, group: false, allowExtWebSocket: false });
		try {
			const extRes = await fetch(
				`http://127.0.0.1:${lockedServer.port}/ext?token=${encodeURIComponent(lockedServer.authToken)}`,
				{
					headers: {
						Origin: `chrome-extension://${"a".repeat(32)}`,
						Upgrade: "websocket",
						Connection: "Upgrade",
					},
				},
			);
			expect(extRes.status).toBe(403);
		} finally {
			lockedServer.stop();
		}
	});
});

describe("relay discovery", () => {
	test("publishes, discovers tokens and legacy empty files, ignores stale pids, and resolves loopback endpoints", async () => {
		const stateDir = await makeTempDir("omp-relay-disc-");
		const endpointsDir = browserRelayEndpointsDir(stateDir);
		await fs.mkdir(endpointsDir, { recursive: true });

		// Write a stale PID entry and a malformed entry, plus a legacy empty file for current pid.
		await Bun.write(path.join(endpointsDir, "99999999-41234"), "");
		await Bun.write(path.join(endpointsDir, "not-an-endpoint"), "");
		await Bun.write(path.join(endpointsDir, `${process.pid}-45677`), "");

		const unpublish = await publishRelayEndpoint(45678, stateDir, "secret-token-123");
		try {
			const records = await discoverRelayEndpointRecords(stateDir);
			const recWithToken = records.find(r => r.url === "http://127.0.0.1:45678");
			const recLegacy = records.find(r => r.url === "http://127.0.0.1:45677");
			expect(recWithToken?.token).toBe("secret-token-123");
			expect(recLegacy).toBeDefined();
			expect(recLegacy?.token).toBeUndefined();

			const discovered = await discoverRelayEndpoints(stateDir);
			expect(discovered).toContain("http://127.0.0.1:45678");
			expect(discovered).not.toContain("http://127.0.0.1:41234");

			const matched = await relayEndpointFor("http://localhost:45678/", stateDir);
			expect(matched).toBe("http://127.0.0.1:45678");

			const searchList = await relayEndpointsToSearch("http://localhost:45678/", stateDir);
			expect(searchList[0]).toBe("http://localhost:45678");
			expect(searchList.filter(u => u.includes("45678")).length).toBe(1);
		} finally {
			await unpublish();
		}

		const afterUnpublish = await discoverRelayEndpoints(stateDir);
		expect(afterUnpublish).not.toContain("http://127.0.0.1:45678");
	});
});

describe("extensionIdForPath and installBrowserRelay", () => {
	test("extensionIdForPath computes Chromium's a-p SHA-256 ID", () => {
		const id = extensionIdForPath("/tmp/test-extension", "darwin");
		expect(id).toMatch(/^[a-p]{32}$/);
		expect(id).toBe(extensionIdForPath("/tmp/test-extension", "darwin"));
		// Windows normalizes drive letter to uppercase and encodes UTF-16LE.
		expect(extensionIdForPath("c:\\ext", "win32")).toBe(extensionIdForPath("C:\\ext", "win32"));
	});

	test("installBrowserRelay writes extension copy, executable wrapper, and NativeMessagingHosts manifest", async () => {
		const stateDir = await makeTempDir("omp-relay-install-");
		const hostDir = await makeTempDir("omp-relay-hosts-");

		const result = await installBrowserRelay({
			stateDir,
			pluginRoot: PLUGIN_ROOT,
			nativeHostsDirs: [hostDir],
		});

		const realExtDir = await fs.realpath(result.extensionDir);
		expect(result.extensionId).toBe(extensionIdForPath(realExtDir));
		expect(result.manifestsWritten).toEqual([path.join(hostDir, `${NATIVE_HOST}.json`)]);
		expect(result.instructions).toContain(result.extensionDir);
		expect(result.instructions).toContain(result.extensionId);

		const installedManifest = await Bun.file(path.join(result.extensionDir, "manifest.json")).json();
		expect(installedManifest.manifest_version).toBe(3);

		const installedBg = await Bun.file(path.join(result.extensionDir, "background.js")).text();
		const stamp = readRelayExtensionStamp(installedBg);
		expect(stamp).not.toBeNull();
		expect(stamp!.ompVersion).toBe("1.0.0");
		expect(await Bun.file(path.join(result.extensionDir, "icons", "omp-16.png")).exists()).toBe(true);

		const wrapperText = await Bun.file(result.nativeHostScript).text();
		expect(wrapperText).toContain("native-host-entry.ts");
		expect(wrapperText).toContain("--state-dir");
		if (process.platform !== "win32") {
			expect(wrapperText).toContain('export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"');
			expect(wrapperText).toContain("export OMP_RUNTIME_STATE_DIR=");
			const stat = await fs.stat(result.nativeHostScript);
			expect((stat.mode & 0o100) !== 0).toBe(true);
		}

		const nmManifest = await Bun.file(result.manifestsWritten[0]!).json();
		expect(nmManifest).toEqual({
			name: NATIVE_HOST,
			description: "omp browser native messaging host",
			path: result.nativeHostScript,
			type: "stdio",
			allowed_origins: [`chrome-extension://${result.extensionId}/`],
		});
	});
});

describe("native messaging host framing and lifecycle", () => {
	test("serveNativeRelayHost links, publishes endpoint, handles hello, and cleans up on EOF", async () => {
		const stateDir = await makeTempDir("omp-relay-native-");
		const reader = new NativeFrameReader();
		const outbound: Array<{ t: string; [key: string]: unknown }> = [];
		const linked = Promise.withResolvers<void>();

		let inputCtrl!: ReadableStreamDefaultController<Uint8Array>;
		const input = new ReadableStream<Uint8Array>({
			start(ctrl) {
				inputCtrl = ctrl;
			},
		});

		const hostDone = serveNativeRelayHost({
			input,
			write: bytes => {
				for (const msg of reader.push(bytes)) {
					const rec = msg as { t: string; [key: string]: unknown };
					outbound.push(rec);
					if (rec.t === "linked") linked.resolve();
				}
			},
			relayPort: 0,
			stateDir,
			log: () => {},
		});

		inputCtrl.enqueue(encodeNativeFrame({ t: "link", extensionId: "a".repeat(32) }));
		await linked.promise;

		const records = await discoverRelayEndpointRecords(stateDir);
		const published = records.find(r => r.url.startsWith("http://127.0.0.1:"));
		expect(published).toBeDefined();
		expect(published!.token).toBeTruthy();

		inputCtrl.enqueue(
			encodeNativeFrame({
				t: "relay",
				line: JSON.stringify({
					t: "hello",
					instanceId: "native-host-test",
					browserSession: "sess-1",
					userAgent: "TestUA",
					browserVersion: "Chrome/130.0.0.0",
					discardedTabsProtocol: 1,
					tabs: [
						{
							tabId: 7,
							url: "https://example.org",
							title: "Native Host Tab",
							active: true,
							discarded: false,
							windowId: 1,
							pinned: false,
							groupId: -1,
						},
					],
					attachedTabIds: [],
				}),
			}),
		);

		let versionProbe = await probeRelayInstance(published!.url, { token: published!.token });
		for (let i = 0; i < 20 && (!versionProbe || !versionProbe.ready); i++) {
			await Bun.sleep(20);
			versionProbe = await probeRelayInstance(published!.url, { token: published!.token });
		}
		expect(versionProbe?.ready).toBe(true);
		const targets = await listRelayTargets(published!.url, { token: published!.token });
		expect(targets?.some(t => t.url === "https://example.org")).toBe(true);

		// Close stdin (EOF) -> native host cleans up endpoint and stops relay server.
		inputCtrl.close();
		await hostDone;

		const afterClose = await probeRelayInstance(published!.url, { token: published!.token });
		expect(afterClose).toBeNull();
		const remaining = await fs.readdir(browserRelayEndpointsDir(stateDir));
		expect(remaining.length).toBe(0);
	});

	test("native-host-entry.ts subprocess links, publishes token endpoint, rejects /ext, and exits cleanly on stdin EOF", async () => {
		const stateDir = await makeTempDir("omp-relay-subproc-");
		const entryPath = path.join(PLUGIN_ROOT, "src", "browser", "relay", "native-host-entry.ts");
		const proc = Bun.spawn([process.execPath, entryPath, "--state-dir", stateDir], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});

		const reader = new NativeFrameReader();
		const stdoutReader = proc.stdout.getReader();
		const readFrame = async (): Promise<{ t: string; [key: string]: unknown }> => {
			for (;;) {
				const { done, value } = await stdoutReader.read();
				if (done) throw new Error("unexpected stdout EOF");
				const msgs = reader.push(value);
				if (msgs.length > 0) return msgs[0] as { t: string; [key: string]: unknown };
			}
		};

		proc.stdin.write(encodeNativeFrame({ t: "link", extensionId: "b".repeat(32) }));
		await proc.stdin.flush();

		const linkedMsg = await readFrame();
		expect(linkedMsg.t).toBe("linked");

		const records = await discoverRelayEndpointRecords(stateDir);
		expect(records.length).toBeGreaterThanOrEqual(1);
		const endpoint = records[0]!;
		expect(endpoint.token).toBeTruthy();
		expect((await fetch(`${endpoint.url}/json/version`)).status).toBe(401);
		const extRes = await fetch(`${endpoint.url}/ext?token=${encodeURIComponent(endpoint.token!)}`, {
			headers: {
				Origin: `chrome-extension://${"b".repeat(32)}`,
				Upgrade: "websocket",
				Connection: "Upgrade",
			},
		});
		expect(extRes.status).toBe(403);
		const probe = await probeRelayInstance(endpoint.url, { token: endpoint.token });
		expect(probe?.status).toBe(503);

		proc.stdin.end();
		const exitCode = await proc.exited;
		expect(exitCode).toBe(0);

		const remaining = await fs.readdir(browserRelayEndpointsDir(stateDir));
		expect(remaining.length).toBe(0);
	});
});
