import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { EvalPrelude, ImageContentBlock, RuntimeSessionContext } from "../src/contracts";
import { EvalService } from "../src/eval";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeSession(sessionId: string, cwd: string, stateDir: string): RuntimeSessionContext {
	return {
		sessionId,
		cwd,
		modelName: "claude-sonnet-4",
		stateDir,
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

// 1x1 transparent PNG in base64
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("EvalService", () => {
	const services: EvalService[] = [];

	function newService(preludes?: EvalPrelude[]): EvalService {
		const svc = new EvalService({ preludes });
		services.push(svc);
		return svc;
	}

	afterEach(async () => {
		while (services.length > 0) {
			await services.pop()!.disposeAll();
		}
	});

	afterAll(() => {
		for (const dir of tempDirs) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("JS: state persistence across cells, top-level await, bare return, echo vs assignment silence, reset, and session isolation", async () => {
		const svc = newService();
		const workDir = createTempDir("eval-js-work-");
		const stateDir = createTempDir("eval-js-state-");
		const sessionA = makeSession("session-a", workDir, stateDir);
		const sessionB = makeSession("session-b", workDir, stateDir);

		// Cell 1: assignment prints nothing (silence), state persists across top-level await
		const r1 = await svc.execute(
			{
				language: "js",
				code: `
					const base = await Promise.resolve(40);
					let bonus = 2;
				`,
			},
			sessionA,
		);
		expect(r1.isError).toBe(false);
		expect(textOf(r1)).toBe("(no output)");

		// Cell 2: trailing expression echoes value using Cell 1's bindings
		const r2 = await svc.execute(
			{
				language: "js",
				code: `base + bonus`,
			},
			sessionA,
		);
		expect(r2.isError).toBe(false);
		expect(textOf(r2).trim()).toBe("42");

		// Trailing assignment stays silent; parenthesized assignment echoes; bare return echoes
		const rAssign = await svc.execute({ language: "js", code: `bonus = 10;` }, sessionA);
		expect(textOf(rAssign)).toBe("(no output)");

		const rParenAssign = await svc.execute({ language: "js", code: `(bonus = 15)` }, sessionA);
		expect(textOf(rParenAssign).trim()).toBe("15");

		const rReturn = await svc.execute({ language: "js", code: `return base + bonus;` }, sessionA);
		expect(textOf(rReturn).trim()).toBe("55");

		// Loop / if-block prints nothing
		const rIf = await svc.execute({ language: "js", code: `if (true) { 999; }` }, sessionA);
		expect(textOf(rIf)).toBe("(no output)");

		// Session B is isolated from Session A
		const rB = await svc.execute({ language: "js", code: `typeof base` }, sessionB);
		expect(rB.isError).toBe(false);
		expect(textOf(rB).trim()).toBe("undefined");

		// Reset clears Session A state
		const rReset = await svc.execute({ language: "js", code: `typeof base`, reset: true }, sessionA);
		expect(rReset.isError).toBe(false);
		expect(textOf(rReset).trim()).toBe("undefined");
	});

	test("JS: local relative import cache-busting and print({ type: 'image' })", async () => {
		const svc = newService();
		const workDir = createTempDir("eval-js-mod-");
		const stateDir = createTempDir("eval-js-mod-state-");
		const session = makeSession("session-mod", workDir, stateDir);

		const modPath = path.join(workDir, "helper.mjs");
		await Bun.write(modPath, `export const value = "v1";\n`);

		const r1 = await svc.execute(
			{
				language: "js",
				code: `import { value } from "./helper.mjs"; value`,
			},
			session,
		);
		expect(r1.isError).toBe(false);
		expect(textOf(r1).trim()).toBe("v1");

		// Ensure mtime advances and update file
		await Bun.sleep(20);
		await Bun.write(modPath, `export const value = "v2";\n`);
		const now = new Date(Date.now() + 2000);
		fs.utimesSync(modPath, now, now);

		const r2 = await svc.execute(
			{
				language: "js",
				code: `import { value } from "./helper.mjs"; value`,
			},
			session,
		);
		expect(r2.isError).toBe(false);
		expect(textOf(r2).trim()).toBe("v2");

		// Image capture from print({ type: "image", data, mimeType })
		const rImg = await svc.execute(
			{
				language: "js",
				code: `print({ type: "image", data: ${JSON.stringify(TINY_PNG_BASE64)}, mimeType: "image/png" });`,
			},
			session,
		);
		expect(rImg.isError).toBe(false);
		const imgs = imagesOf(rImg);
		expect(imgs.length).toBe(1);
		expect(imgs[0].mimeType).toBe("image/png");
		expect(imgs[0].data).toBe(TINY_PNG_BASE64);
	});

	test("Python: state persistence across cells, top-level await, %load temp .py file, and session isolation", async () => {
		const svc = newService();
		const workDir = createTempDir("eval-py-work-");
		const stateDir = createTempDir("eval-py-state-");
		const sessionA = makeSession("py-session-a", workDir, stateDir);
		const sessionB = makeSession("py-session-b", workDir, stateDir);

		// Cell 1: set variable + top-level await asyncio.sleep(0.01)
		const r1 = await svc.execute(
			{
				language: "py",
				code: `
import asyncio
await asyncio.sleep(0.01)
counter = 41
`,
			},
			sessionA,
		);
		expect(r1.isError).toBe(false);
		expect(textOf(r1)).toBe("(no output)");

		// Cell 2: use variable from Cell 1
		const r2 = await svc.execute(
			{
				language: "py",
				code: `counter + 1`,
			},
			sessionA,
		);
		expect(r2.isError).toBe(false);
		expect(textOf(r2).trim()).toBe("42");

		// %load temp .py file relative to session.cwd
		const scriptPath = path.join(workDir, "loaded_script.py");
		await Bun.write(
			scriptPath,
			`import os\nloaded_file = os.path.basename(__file__)\ncounter + 8\n`,
		);
		const rLoad = await svc.execute({ language: "py", code: `%load loaded_script.py` }, sessionA);
		expect(rLoad.isError).toBe(false);
		expect(textOf(rLoad).trim()).toBe("49");

		const rLoadedVar = await svc.execute({ language: "py", code: `loaded_file` }, sessionA);
		expect(rLoadedVar.isError).toBe(false);
		expect(textOf(rLoadedVar).trim()).toBe("'loaded_script.py'");

		// Session B is isolated from Session A
		const rB = await svc.execute({ language: "py", code: `'counter' in globals()` }, sessionB);
		expect(rB.isError).toBe(false);
		expect(textOf(rB).trim()).toBe("False");
	});

	test("EvalPrelude: mock prelude delivers structured details.value and ImageContentBlock in both JS and Python, pausing IdleTimeout", async () => {
		const mockPrelude: EvalPrelude = {
			name: "mock",
			exports: ["mock"],
			javascript: `
				globalThis.mock = {
					async ping(payload) {
						return await globalThis.__omp_prelude__("mock", { action: "ping", ...payload });
					},
					async slow(ms) {
						return await globalThis.__omp_prelude__("mock", { action: "slow", ms });
					},
				};
			`,
			python: `
class _MockPrelude:
    async def ping(self, payload=None):
        params = {"action": "ping"}
        if isinstance(payload, dict):
            params.update(payload)
        return await __omp_prelude__("mock", params)

    async def slow(self, ms):
        return await __omp_prelude__("mock", {"action": "slow", "ms": ms})

mock = _MockPrelude()
`,
			async invoke(parameters) {
				const params = (parameters ?? {}) as Record<string, unknown>;
				if (params.action === "slow") {
					await Bun.sleep(Number(params.ms ?? 0));
					return {
						content: [{ type: "text", text: "slow-ok" }],
						details: { value: { waitedMs: params.ms } },
					};
				}
				const silent = params.silent === true;
				return {
					content: [
						{ type: "text", text: "pong" },
						...(silent
							? []
							: [{ type: "image" as const, data: TINY_PNG_BASE64, mimeType: "image/png" }]),
					],
					details: {
						value: {
							echoed: params.tag ?? "default",
							ok: true,
						},
					},
				};
			},
		};

		const svc = newService([mockPrelude]);
		const workDir = createTempDir("eval-prelude-work-");
		const stateDir = createTempDir("eval-prelude-state-");
		const session = makeSession("prelude-session", workDir, stateDir);

		// JS cell calling mock.ping
		const jsRes = await svc.execute(
			{
				language: "js",
				code: `
					const res = await mock.ping({ tag: "from-js" });
					JSON.stringify(res.details.value);
				`,
			},
			session,
		);
		expect(jsRes.isError).toBe(false);
		expect(textOf(jsRes).trim()).toBe('{"echoed":"from-js","ok":true}');
		const jsImages = imagesOf(jsRes);
		expect(jsImages.length).toBe(1);
		expect(jsImages[0].data).toBe(TINY_PNG_BASE64);
		expect(jsImages[0].mimeType).toBe("image/png");

		// Python cell calling mock.ping
		const pyRes = await svc.execute(
			{
				language: "py",
				code: `
import json
res = await mock.ping({"tag": "from-py"})
json.dumps(res["details"]["value"])
`,
			},
			session,
		);
		expect(pyRes.isError).toBe(false);
		expect(textOf(pyRes).trim()).toBe("'{\"echoed\": \"from-py\", \"ok\": true}'");
		const pyImages = imagesOf(pyRes);
		expect(pyImages.length).toBe(1);
		expect(pyImages[0].data).toBe(TINY_PNG_BASE64);
		expect(pyImages[0].mimeType).toBe("image/png");

		// Silent prelude call returns no image
		const silentRes = await svc.execute(
			{
				language: "js",
				code: `const r = await mock.ping({ silent: true }); r.details.value.ok`,
			},
			session,
		);
		expect(silentRes.isError).toBe(false);
		expect(textOf(silentRes).trim()).toBe("true");
		expect(imagesOf(silentRes).length).toBe(0);

		// IdleTimeout pauses while prelude invoke runs (timeout=0.3s, prelude sleeps 0.5s)
		const slowRes = await svc.execute(
			{
				language: "js",
				timeout: 0.3,
				code: `const r = await mock.slow(500); r.details.value.waitedMs`,
			},
			session,
		);
		expect(slowRes.isError).toBe(false);
		expect(textOf(slowRes).trim()).toBe("500");
	});

	test("Timeout cancellation: hung JS and Python cells cancel cleanly without wedging subsequent cells", async () => {
		const svc = newService();
		const workDir = createTempDir("eval-timeout-work-");
		const stateDir = createTempDir("eval-timeout-state-");
		const session = makeSession("timeout-session", workDir, stateDir);

		// JS infinite loop cancellation
		const jsHung = await svc.execute(
			{
				language: "js",
				timeout: 0.25,
				code: `while (true) {}`,
			},
			session,
		);
		expect(jsHung.isError).toBe(true);
		expect(jsHung.details).toMatchObject({ cancelled: true });
		expect(textOf(jsHung)).toContain("timed out");

		// Subsequent JS cell still works cleanly (announcing the killed worker restart)
		const jsNext = await svc.execute(
			{
				language: "js",
				timeout: 5,
				code: `21 * 2`,
			},
			session,
		);
		expect(jsNext.isError).toBe(false);
		expect(textOf(jsNext)).toContain("[JS worker restarted; earlier state gone]");
		expect(textOf(jsNext).trim().endsWith("42")).toBe(true);

		// Python infinite loop cancellation
		const pyPre = await svc.execute({ language: "py", code: `keep_me = 7` }, session);
		expect(pyPre.isError).toBe(false);

		const pyHung = await svc.execute(
			{
				language: "py",
				timeout: 0.25,
				code: `while True:\n    pass`,
			},
			session,
		);
		expect(pyHung.isError).toBe(true);
		expect(pyHung.details).toMatchObject({ cancelled: true });
		expect(textOf(pyHung)).toContain("timed out");

		// Subsequent Python cell still works cleanly (and even keeps state on SIGINT!)
		const pyNext = await svc.execute(
			{
				language: "py",
				timeout: 5,
				code: `keep_me * 6`,
			},
			session,
		);
		expect(pyNext.isError).toBe(false);
		expect(textOf(pyNext).trim()).toBe("42");
	});

	test("Output formatting: 64 KiB cap spills to artifacts/eval-<id>.log and image-only notice", async () => {
		const svc = newService();
		const workDir = createTempDir("eval-output-work-");
		const stateDir = createTempDir("eval-output-state-");
		const session = makeSession("output-session", workDir, stateDir);

		const bigRes = await svc.execute(
			{
				language: "js",
				code: `console.log("A".repeat(70 * 1024));`,
			},
			session,
		);
		expect(bigRes.isError).toBe(false);
		const bigText = textOf(bigRes);
		expect(Buffer.byteLength(bigText, "utf8")).toBeLessThanOrEqual(64 * 1024);
		expect(bigText).toContain("output truncated at 64 KiB");
		const details = bigRes.details as { truncated: boolean; artifactPath?: string };
		expect(details.truncated).toBe(true);
		expect(details.artifactPath).toBeDefined();
		expect(fs.existsSync(details.artifactPath!)).toBe(true);
		const fullArtifact = await Bun.file(details.artifactPath!).text();
		expect(fullArtifact.trim().length).toBe(70 * 1024);

		// Image-only Python output (matplotlib/PIL-style _repr_png_ object via stdout? Wait: _repr_png_ prints repr,
		// whereas a prelude returning ONLY an image block with empty text produces image-only output!)
		const imgOnlyPrelude: EvalPrelude = {
			name: "imgonly",
			exports: ["emitImg"],
			javascript: `globalThis.emitImg = () => globalThis.__omp_prelude__("imgonly", {});`,
			python: ``,
			async invoke() {
				return {
					content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
				};
			},
		};
		svc.registerPrelude(imgOnlyPrelude);
		const imgOnlyRes = await svc.execute(
			{
				language: "js",
				code: `const _ = await emitImg();`,
			},
			session,
		);
		expect(imgOnlyRes.isError).toBe(false);
		expect(textOf(imgOnlyRes)).toBe("(displayed 1 image(s); no text output)");
		expect(imagesOf(imgOnlyRes).length).toBe(1);
	});

	test("Magic commands (%load JS, %pip --version keeping Python globals) and disposeSession", async () => {
		const svc = newService();
		const workDir = createTempDir("eval-magic-work-");
		const stateDir = createTempDir("eval-magic-state-");
		const session = makeSession("magic-session", workDir, stateDir);

		// JS %load
		const jsFile = path.join(workDir, "sample.js");
		await Bun.write(jsFile, `const loadedVal = 123;\nloadedVal + 7\n`);
		const jsLoad = await svc.execute({ language: "js", code: `%load sample.js` }, session);
		expect(jsLoad.isError).toBe(false);
		expect(textOf(jsLoad).trim()).toBe("130");

		// Python %pip --version keeps globals alive
		await svc.execute({ language: "py", code: `before_pip = "alive"` }, session);
		const pipRes = await svc.execute({ language: "py", code: `%pip --version` }, session);
		expect(pipRes.isError).toBe(false);
		const afterPip = await svc.execute({ language: "py", code: `before_pip` }, session);
		expect(textOf(afterPip).trim()).toBe("'alive'");

		// JS package resolution from <stateDir>/js-packages/
		const pkgDir = path.join(stateDir, "js-packages", "node_modules", "tiny-eval-pkg");
		fs.mkdirSync(pkgDir, { recursive: true });
		await Bun.write(path.join(stateDir, "js-packages", "package.json"), JSON.stringify({ dependencies: { "tiny-eval-pkg": "1.0.0" } }));
		await Bun.write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "tiny-eval-pkg", main: "index.js" }));
		await Bun.write(path.join(pkgDir, "index.js"), `export const greeting = "hello-from-js-packages";\n`);
		const pkgRes = await svc.execute(
			{ language: "js", code: `import { greeting } from "tiny-eval-pkg"; greeting` },
			session,
		);
		expect(pkgRes.isError).toBe(false);
		expect(textOf(pkgRes).trim()).toBe("hello-from-js-packages");

		// disposeSession clears both JS and Python state for that session
		await svc.disposeSession(session.sessionId);
		const jsAfterDispose = await svc.execute({ language: "js", code: `typeof loadedVal` }, session);
		expect(textOf(jsAfterDispose).trim()).toBe("undefined");
		const pyAfterDispose = await svc.execute({ language: "py", code: `'before_pip' in globals()` }, session);
		expect(textOf(pyAfterDispose).trim()).toBe("False");
	});

	test("Builtin helpers (read, write, env, sleep/wait) in JS and Python + __omp_call_tool__ in Python", async () => {
		const echoPrelude: EvalPrelude = {
			name: "echo_tool",
			exports: [],
			javascript: "",
			python: "",
			async invoke(parameters) {
				return {
					content: [{ type: "text", text: "ok" }],
					details: { value: parameters },
				};
			},
		};
		const svc = newService([echoPrelude]);
		const workDir = createTempDir("eval-helpers-work-");
		const stateDir = createTempDir("eval-helpers-state-");
		const session = makeSession("helpers-session", workDir, stateDir);

		const jsHelpers = await svc.execute(
			{
				language: "js",
				code: `
					await write("sub/data.txt", "line1\\nline2\\nline3\\n");
					const slice = await read("sub/data.txt", 2, 1);
					env("OMP_TEST_VAR", "js-val");
					await sleep(5);
					await wait(5);
					JSON.stringify({ slice, envVal: env("OMP_TEST_VAR") });
				`,
			},
			session,
		);
		expect(jsHelpers.isError).toBe(false);
		expect(textOf(jsHelpers).trim()).toBe('{"slice":"line2","envVal":"js-val"}');

		const pyHelpers = await svc.execute(
			{
				language: "py",
				code: `
import json
line = read("sub/data.txt", offset=3, limit=1)
write("sub/py.txt", line.strip())
env("OMP_PY_VAR", "py-val")
res = await __omp_call_tool__("__prelude__", {"name": "echo_tool", "parameters": {"x": 123}})
json.dumps({"line": read("sub/py.txt"), "envVal": env("OMP_PY_VAR"), "bridge": res["details"]["value"]})
				`,
			},
			session,
		);
		expect(pyHelpers.isError).toBe(false);
		expect(textOf(pyHelpers).trim()).toBe('\'{"line": "line3", "envVal": "py-val", "bridge": {"x": 123}}\'');
	});

	test("registerPrelude syncs into existing live JS and Python kernels without resetting state", async () => {
		const svc = newService();
		const workDir = createTempDir("eval-late-prelude-work-");
		const stateDir = createTempDir("eval-late-prelude-state-");
		const session = makeSession("late-prelude-session", workDir, stateDir);

		await svc.execute({ language: "js", code: `const keptJs = 100;` }, session);
		await svc.execute({ language: "py", code: `kept_py = 200` }, session);

		svc.registerPrelude({
			name: "late",
			exports: ["lateAdd"],
			javascript: `globalThis.lateAdd = async (x) => (await globalThis.__omp_prelude__("late", { x })).details.value;`,
			python: `async def lateAdd(x):\n    return (await __omp_prelude__("late", {"x": x}))["details"]["value"]`,
			async invoke(parameters) {
				const x = Number((parameters as { x?: number })?.x ?? 0);
				return {
					content: [{ type: "text", text: String(x + 1) }],
					details: { value: x + 1 },
				};
			},
		});

		const jsLate = await svc.execute({ language: "js", code: `keptJs + await lateAdd(5)` }, session);
		expect(jsLate.isError).toBe(false);
		expect(textOf(jsLate).trim()).toBe("106");

		const pyLate = await svc.execute({ language: "py", code: `kept_py + await lateAdd(5)` }, session);
		expect(pyLate.isError).toBe(false);
		expect(textOf(pyLate).trim()).toBe("206");
	});

	test("Failing %bun add and non-zero %pip exit set isError without unhandled rejections", async () => {
		const svc = newService();
		const workDir = createTempDir("eval-fail-pkg-work-");
		const stateDir = createTempDir("eval-fail-pkg-state-");
		const session = makeSession("fail-pkg-session", workDir, stateDir);

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const bunFail = await svc.execute(
				{
					language: "js",
					timeout: 15,
					code: `%bun add file:/nonexistent-pkg-999999.tgz`,
				},
				session,
			);
			await Bun.sleep(20);
			expect(bunFail.isError).toBe(true);
			expect(textOf(bunFail)).toContain("Bun could not install packages");
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}

		const pipFail = await svc.execute(
			{
				language: "py",
				timeout: 15,
				code: `%pip --definitely-invalid-pip-flag`,
			},
			session,
		);
		expect(pipFail.isError).toBe(true);
		expect(pipFail.details).toMatchObject({ exitCode: 1 });
		const pipOut = textOf(pipFail);
		expect(pipOut).toMatch(/no such option|unrecognized arguments|Usage:/i);
		expect(pipOut).toContain("%pip exited with status");
	});
});
