import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computerTurnInFlight } from "../src/computer";
import { OmpMcpServer } from "../src/mcp-server";
import { RuntimeSessionRouter } from "../src/session-router";

const PLUGIN_ROOT = path.resolve(import.meta.dir, "..");
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, "hooks", "lifecycle.py");
const MCP_SERVER_ENTRY = path.join(PLUGIN_ROOT, "src", "mcp-server.ts");

async function runHook(payload: Record<string, unknown>, stateDir: string): Promise<Record<string, unknown>> {
	const proc = Bun.spawn(["python3", HOOK_SCRIPT], {
		cwd: PLUGIN_ROOT,
		env: {
			...process.env,
			OMP_RUNTIME_STATE_DIR: stateDir,
		},
		stdin: new TextEncoder().encode(JSON.stringify(payload)),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (exitCode !== 0) {
		throw new Error(`Hook exited ${exitCode}: ${stderr}`);
	}
	return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

describe("OmpMcpServer + lifecycle hooks integration", () => {
	let tempDir = "";
	let workspaceA = "";
	let workspaceB = "";
	let server1: OmpMcpServer;
	let server2: OmpMcpServer;

	beforeAll(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-test-"));
		workspaceA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-wsA-")));
		workspaceB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-wsB-")));
		fs.writeFileSync(path.join(workspaceA, "marker.txt"), "workspace-alpha\n", "utf8");
		fs.writeFileSync(path.join(workspaceB, "marker.txt"), "workspace-beta\n", "utf8");

		server1 = new OmpMcpServer({
			router: new RuntimeSessionRouter({ stateDir: tempDir, pluginRoot: PLUGIN_ROOT }),
			defaultWaitSliceSec: 0.25,
		});
		server1.startControlSocket();

		server2 = new OmpMcpServer({
			router: new RuntimeSessionRouter({ stateDir: tempDir, pluginRoot: PLUGIN_ROOT }),
			defaultWaitSliceSec: 0.25,
		});
		server2.startControlSocket();
	});

	afterAll(async () => {
		await server1.close();
		await server2.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
		fs.rmSync(workspaceA, { recursive: true, force: true });
		fs.rmSync(workspaceB, { recursive: true, force: true });
	});

	test("initialize and tools/list expose eval, eval_wait, and runtime_status", async () => {
		const responses: Array<Record<string, unknown>> = [];
		await server1.handleRpcMessage(
			{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
			msg => responses.push(msg),
		);
		await server1.handleRpcMessage(
			{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
			msg => responses.push(msg),
		);

		expect(responses).toHaveLength(2);
		expect((responses[0]!.result as any).protocolVersion).toBe("2025-03-26");
		const tools = (responses[1]!.result as any).tools as Array<{ name: string }>;
		expect(tools.map(t => t.name)).toEqual(["eval", "eval_wait", "runtime_status"]);
	});

	test("interleaved concurrent conversations never cross-contaminate session kernels or cwd", async () => {
		// Conversation A hook fires first
		const hookA = await runHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-alpha",
				cwd: workspaceA,
				modelName: "claude-sonnet-4-5",
				toolCall: {
					id: "call-a",
					name: "call_mcp_tool",
					args: {
						ServerName: "omp-runtime_host",
						ToolName: "eval",
						Arguments: JSON.stringify({ language: "js", code: "globalThis.tag = 'A'; (await read('marker.txt')).trim()" }),
					},
				},
			},
			tempDir,
		);
		expect(hookA.decision).toBe("allow");
		const argsA = JSON.parse((hookA.overwrite as any).Arguments) as Record<string, unknown>;
		expect(argsA.session_id).toBe("conv-alpha");

		// Conversation B hook fires BEFORE Conversation A's MCP request arrives!
		const hookB = await runHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-beta",
				cwd: workspaceB,
				modelName: "gemini-4-pro",
				toolCall: {
					id: "call-b",
					name: "call_mcp_tool",
					args: {
						ServerName: "omp-runtime_host",
						ToolName: "eval",
						Arguments: { language: "js", code: "globalThis.tag = 'B'; (await read('marker.txt')).trim()" },
					},
				},
			},
			tempDir,
		);
		expect(hookB.decision).toBe("allow");
		const argsB = (hookB.overwrite as any).Arguments as Record<string, unknown>;
		expect(argsB.session_id).toBe("conv-beta");

		// Now execute A and B concurrently using the hook-overwritten args
		const [resA, resB] = await Promise.all([
			server1.handleCallTool("eval", argsA),
			server1.handleCallTool("eval", argsB),
		]);

		expect(resA.isError).not.toBe(true);
		expect((resA.content[0] as any).text.trim()).toBe("workspace-alpha");
		expect(resB.isError).not.toBe(true);
		expect((resB.content[0] as any).text.trim()).toBe("workspace-beta");

		// Verify Python prelude + isolated JS globals per conversation
		const [checkA, checkB] = await Promise.all([
			server1.handleCallTool("eval", { language: "js", code: "globalThis.tag", session_id: "conv-alpha" }),
			server1.handleCallTool("eval", { language: "js", code: "globalThis.tag", session_id: "conv-beta" }),
		]);
		expect((checkA.content[0] as any).text.trim()).toBe("A");
		expect((checkB.content[0] as any).text.trim()).toBe("B");
	});

	test("multiple MCP server instances keep distinct control sockets and survive peer shutdown", async () => {
		const sock1 = server1.controlSocketPath!;
		const sock2 = server2.controlSocketPath!;
		expect(sock1).not.toBe(sock2);
		expect(fs.existsSync(sock1)).toBe(true);
		expect(fs.existsSync(sock2)).toBe(true);

		// Activate a session in server1
		await server1.handleCallTool("eval", {
			language: "js",
			code: "1 + 1",
			session_id: "conv-multi",
			cwd: workspaceA,
		});

		// Shut down server2 — sock1 MUST remain intact and receive Stop events
		await server2.close();
		expect(fs.existsSync(sock2)).toBe(false);
		expect(fs.existsSync(sock1)).toBe(true);

		const stopOut = await runHook(
			{
				hookEventName: "Stop",
				conversationId: "conv-multi",
				fullyIdle: true,
				terminationReason: "NO_TOOL_CALL",
			},
			tempDir,
		);
		expect(stopOut).toEqual({});
	});

	test("long-running eval slices into job_id, completes via eval_wait, and cancels cleanly on notifications/cancelled or USER_CANCELED", async () => {
		// 1. Normal slice + eval_wait completion
		const firstSlice = await server1.handleCallTool("eval", {
			language: "js",
			code: "await sleep(450); 'finished-after-slice'",
			session_id: "conv-slice",
		});
		const payload = JSON.parse((firstSlice.content[0] as any).text) as { status: string; job_id: string };
		expect(payload.status).toBe("running");

		const finalRes = await server1.handleCallTool("eval_wait", {
			job_id: payload.job_id,
			wait_seconds: 5,
		});
		expect(finalRes.isError).not.toBe(true);
		expect((finalRes.content[0] as any).text.trim()).toBe("finished-after-slice");

		// 2. Cancelling eval_wait via notifications/cancelled suppresses response and aborts underlying job
		const markerFile = path.join(workspaceA, "should-not-exist.txt");
		const sliced2 = await server1.handleCallTool("eval", {
			language: "js",
			code: `await sleep(2000); await write(${JSON.stringify(markerFile)}, 'leaked'); 'done'`,
			session_id: "conv-cancel-rpc",
		});
		const job2 = JSON.parse((sliced2.content[0] as any).text) as { status: string; job_id: string };
		expect(job2.status).toBe("running");

		const rpcResponses: Array<Record<string, unknown>> = [];
		const waitRpcPromise = server1.handleRpcMessage(
			{
				jsonrpc: "2.0",
				id: "req-wait-99",
				method: "tools/call",
				params: { name: "eval_wait", arguments: { job_id: job2.job_id, wait_seconds: 5 } },
			},
			msg => rpcResponses.push(msg),
		);
		await Bun.sleep(60);
		await server1.handleRpcMessage(
			{
				jsonrpc: "2.0",
				method: "notifications/cancelled",
				params: { requestId: "req-wait-99" },
			},
			msg => rpcResponses.push(msg),
		);
		await waitRpcPromise;
		expect(rpcResponses).toHaveLength(0);

		// Calling eval_wait again should report unknown/completed job
		await expect(server1.handleCallTool("eval_wait", { job_id: job2.job_id })).rejects.toThrow(/Unknown or already completed/);

		// 3. Stop(USER_CANCELED) hook aborts background sliced jobs of that session
		const sliced3 = await server1.handleCallTool("eval", {
			language: "js",
			code: "await sleep(3000); 'never'",
			session_id: "conv-user-cancel",
		});
		const job3 = JSON.parse((sliced3.content[0] as any).text) as { status: string; job_id: string };
		expect(job3.status).toBe("running");

		await runHook(
			{
				hookEventName: "Stop",
				conversationId: "conv-user-cancel",
				fullyIdle: true,
				terminationReason: "USER_CANCELED",
			},
			tempDir,
		);
		await Bun.sleep(80);
		await expect(server1.handleCallTool("eval_wait", { job_id: job3.job_id })).rejects.toThrow(/Unknown or already completed/);
		expect(fs.existsSync(markerFile)).toBe(false);
	});

	test("PreToolUse overwrites spoofed session_id, eval rejects unbound calls, and first-turn PreInvocation hydrates turnInFlight", async () => {
		// 1. Spoofed session_id is unconditionally overwritten with conversationId
		const spoofedHook = await runHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-authentic",
				cwd: workspaceA,
				modelName: "claude-sonnet-4-5",
				toolCall: {
					id: "call-spoof",
					name: "call_mcp_tool",
					args: {
						ServerName: "omp-runtime_host",
						ToolName: "eval",
						Arguments: { language: "js", code: "1 + 1", session_id: "conv-victim" },
					},
				},
			},
			tempDir,
		);
		expect(spoofedHook.decision).toBe("allow");
		expect(((spoofedHook.overwrite as any).Arguments as Record<string, unknown>).session_id).toBe("conv-authentic");

		// 2. Direct eval call missing session_id rejects cleanly
		await expect(server1.handleCallTool("eval", { language: "js", code: "1 + 1" })).rejects.toThrow(/session_id/);

		// 3. First-turn PreInvocation written before session activation hydrates turnInFlight on first eval
		await runHook(
			{
				hookEventName: "PreInvocation",
				conversationId: "conv-first-turn",
				cwd: workspaceA,
				modelName: "claude-sonnet-4-5",
				lastUserInput: "Check desktop",
			},
			tempDir,
		);
		const freshRouter = new RuntimeSessionRouter({ stateDir: tempDir, pluginRoot: PLUGIN_ROOT });
		try {
			const firstRes = await freshRouter.executeEval({
				language: "js",
				code: "1 + 2",
				sessionId: "conv-first-turn",
			});
			expect(firstRes.isError).not.toBe(true);
			expect(computerTurnInFlight("conv-first-turn")).toBeGreaterThan(0);

			await freshRouter.handleTurnEnd("conv-first-turn");
			expect(computerTurnInFlight("conv-first-turn")).toBeUndefined();
		} finally {
			await freshRouter.disposeAll();
		}

		// 4. Zero-based invocationNum + transcript USER_INPUT step index governs Esc acknowledgement fail-closed
		const escStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-esc-"));
		const transcriptFile = path.join(escStateDir, "transcript.jsonl");
		fs.writeFileSync(
			transcriptFile,
			JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Open app" }) + "\n",
			"utf8",
		);
		const escRouter = new RuntimeSessionRouter({ stateDir: escStateDir, pluginRoot: PLUGIN_ROOT });
		const ackLog: boolean[] = [];
		const origOnTurnStart = escRouter.computerPrelude.onTurnStart?.bind(escRouter.computerPrelude);
		escRouter.computerPrelude.onTurnStart = (sid, opts) => {
			ackLog.push(opts?.acknowledgeEscape !== false);
			return origOnTurnStart?.(sid, opts);
		};
		const escServer = new OmpMcpServer({ router: escRouter, defaultWaitSliceSec: 0.25 });
		escServer.startControlSocket();
		try {
			// Invocation 0 of Turn 1 (zero-based)
			await runHook(
				{
					hookEventName: "PreInvocation",
					conversationId: "conv-esc",
					cwd: workspaceA,
					modelName: "claude-sonnet-4-5",
					lastUserInput: "Open app",
					transcriptPath: transcriptFile,
					invocationNum: 0,
				},
				escStateDir,
			);
			await Bun.sleep(40);
			// First eval activates session (hydrates display turn ONLY, acknowledgeEscape === false)
			await escServer.handleCallTool("eval", {
				language: "js",
				code: "1 + 1",
				session_id: "conv-esc",
			});
			expect(ackLog).toEqual([false]);

			// Invocation 1 of the SAME Turn 1 (after user pressed Esc during tool execution)
			await runHook(
				{
					hookEventName: "PreInvocation",
					conversationId: "conv-esc",
					cwd: workspaceA,
					modelName: "claude-sonnet-4-5",
					lastUserInput: "Open app",
					transcriptPath: transcriptFile,
					invocationNum: 1,
				},
				escStateDir,
			);
			await Bun.sleep(40);
			expect(ackLog).toEqual([false]);

			// Turn 1 ends; background wakeup WITHOUT transcriptPath (same old prompt) preserves Esc lock (false)
			await runHook(
				{
					hookEventName: "Stop",
					conversationId: "conv-esc",
					fullyIdle: true,
					terminationReason: "NO_TOOL_CALL",
				},
				escStateDir,
			);
			await Bun.sleep(40);
			await runHook(
				{
					hookEventName: "PreInvocation",
					conversationId: "conv-esc",
					cwd: workspaceA,
					modelName: "claude-sonnet-4-5",
					lastUserInput: "Open app",
					invocationNum: 0,
				},
				escStateDir,
			);
			await Bun.sleep(40);
			expect(ackLog).toEqual([false, false]);

			// Background wakeup ends; user sends a new message (step_index: 4) at invocationNum: 0 -> acknowledges Esc!
			await runHook(
				{
					hookEventName: "Stop",
					conversationId: "conv-esc",
					fullyIdle: true,
					terminationReason: "NO_TOOL_CALL",
				},
				escStateDir,
			);
			await Bun.sleep(40);
			fs.appendFileSync(
				transcriptFile,
				JSON.stringify({ step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Open app" }) + "\n",
				"utf8",
			);
			await runHook(
				{
					hookEventName: "PreInvocation",
					conversationId: "conv-esc",
					cwd: workspaceA,
					modelName: "claude-sonnet-4-5",
					lastUserInput: "Open app",
					transcriptPath: transcriptFile,
					invocationNum: 0,
				},
				escStateDir,
			);
			await Bun.sleep(40);
			expect(ackLog).toEqual([false, false, true]);

			// Subsequent invocationNum: 1 of Turn 2 sees marker 4 already recorded -> does NOT re-acknowledge Esc
			await runHook(
				{
					hookEventName: "PreInvocation",
					conversationId: "conv-esc",
					cwd: workspaceA,
					modelName: "claude-sonnet-4-5",
					lastUserInput: "Open app",
					transcriptPath: transcriptFile,
					invocationNum: 1,
				},
				escStateDir,
			);
			await Bun.sleep(40);
			expect(ackLog).toEqual([false, false, true]);
		} finally {
			await escServer.close();
			fs.rmSync(escStateDir, { recursive: true, force: true });
		}
	});

	test("first-call prelude guide attaches once per session on first browser/computer use and resets on closeSession", async () => {
		const sid = "conv-guide-once";
		// Ordinary eval without browser/computer emits no prelude guide
		const plain = await server1.handleCallTool("eval", {
			language: "js",
			code: "2 + 2",
			session_id: sid,
		});
		const plainText = plain.content.map(c => ("text" in c ? c.text : "")).join("\n");
		expect(plainText).not.toContain("<prelude-guide");

		// First cell referencing `computer` appends the computer guide once
		const firstComp = await server1.handleCallTool("eval", {
			language: "js",
			code: "typeof computer.capabilities",
			session_id: sid,
		});
		const firstCompText = firstComp.content.map(c => ("text" in c ? c.text : "")).join("\n");
		expect(firstCompText).toContain("<prelude-guide");
		expect(firstCompText).toContain("computer (native desktop AX");
		expect(firstCompText).not.toContain("browser (Chrome Relay only");

		// Second cell referencing `computer` does NOT repeat the guide
		const secondComp = await server1.handleCallTool("eval", {
			language: "js",
			code: "typeof computer.windows",
			session_id: sid,
		});
		const secondCompText = secondComp.content.map(c => ("text" in c ? c.text : "")).join("\n");
		expect(secondCompText).not.toContain("<prelude-guide");

		// First cell referencing `browser` appends only the browser guide
		const firstBrowser = await server1.handleCallTool("eval", {
			language: "js",
			code: "typeof browser.open",
			session_id: sid,
		});
		const firstBrowserText = firstBrowser.content.map(c => ("text" in c ? c.text : "")).join("\n");
		expect(firstBrowserText).toContain("<prelude-guide");
		expect(firstBrowserText).toContain("browser (Chrome Relay only");
		expect(firstBrowserText).not.toContain("computer (native desktop AX");

		// Closing the session resets sent-guide state
		await server1.router.closeSession(sid);
		const afterReset = await server1.handleCallTool("eval", {
			language: "js",
			code: "typeof browser.tabs",
			session_id: sid,
		});
		const afterResetText = afterReset.content.map(c => ("text" in c ? c.text : "")).join("\n");
		expect(afterResetText).toContain("<prelude-guide");
		expect(afterResetText).toContain("browser (Chrome Relay only");
	});

	test("stdio subprocess aborts running jobs immediately on stdin EOF and cleans up its socket", async () => {
		const eofStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-eof-"));
		try {
			const proc = Bun.spawn(["bun", MCP_SERVER_ENTRY], {
				cwd: PLUGIN_ROOT,
				env: {
					...process.env,
					OMP_RUNTIME_STATE_DIR: eofStateDir,
					OMP_RUNTIME_NO_DIALOG: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});

			const reqLine =
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "eval",
						arguments: { language: "js", code: "await sleep(10000); 'late'", session_id: "eof-session" },
					},
				}) + "\n";
			proc.stdin.write(reqLine);
			await proc.stdin.flush();
			await Bun.sleep(250);

			// Close stdin while the 10s eval cell is still running — server must abort immediately instead of waiting 10s!
			const closeStart = Date.now();
			proc.stdin.end();
			const exitCode = await proc.exited;
			const elapsedMs = Date.now() - closeStart;

			expect(exitCode).toBe(0);
			expect(elapsedMs).toBeLessThan(3000);
			const remainingSockets = fs.existsSync(path.join(eofStateDir, "sockets"))
				? fs.readdirSync(path.join(eofStateDir, "sockets"))
				: [];
			expect(remainingSockets).toEqual([]);
		} finally {
			fs.rmSync(eofStateDir, { recursive: true, force: true });
		}
	});
});
