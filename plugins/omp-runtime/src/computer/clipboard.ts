/**
 * Cross-platform system clipboard text read/write using OS CLI utilities.
 */
import { ToolError } from "../contracts";

const CLIPBOARD_TIMEOUT_MS = 5_000;

async function runCommand(cmd: string[], options?: { input?: string }): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	const proc = Bun.spawn(cmd, {
		stdin: options?.input !== undefined ? new TextEncoder().encode(options.input) : "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const timer = setTimeout(() => {
		try {
			proc.kill();
		} catch {
			// Ignore already-exited processes.
		}
	}, CLIPBOARD_TIMEOUT_MS);
	timer.unref?.();
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		return { ok: exitCode === 0, stdout, stderr: stderr.trim() };
	} finally {
		clearTimeout(timer);
	}
}

function commandExists(name: string): boolean {
	return Bun.which(name) !== null;
}

export async function readTextFromClipboard(): Promise<string> {
	if (process.platform === "darwin") {
		const res = await runCommand(["pbpaste"]);
		if (!res.ok) throw new ToolError(`clipboard.read failed: ${res.stderr || "pbpaste exited non-zero"}`);
		return res.stdout;
	}
	if (process.platform === "win32") {
		const res = await runCommand([
			"powershell.exe",
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($null -ne $t) { [Console]::Out.Write($t) }",
		]);
		if (!res.ok) throw new ToolError(`clipboard.read failed: ${res.stderr || "powershell exited non-zero"}`);
		return res.stdout;
	}
	if (process.env.WAYLAND_DISPLAY && commandExists("wl-paste")) {
		const res = await runCommand(["wl-paste", "--no-newline"]);
		if (res.ok) return res.stdout;
		if (/nothing is copied|no selection/i.test(res.stderr)) return "";
	}
	if (commandExists("xclip")) {
		const res = await runCommand(["xclip", "-selection", "clipboard", "-o"]);
		if (res.ok) return res.stdout;
		if (/target STRING not available|empty/i.test(res.stderr)) return "";
	}
	if (commandExists("xsel")) {
		const res = await runCommand(["xsel", "--clipboard", "--output"]);
		if (res.ok) return res.stdout;
	}
	throw new ToolError("clipboard.read unavailable: no supported clipboard utility (wl-paste/xclip/xsel) found");
}

export async function copyToClipboard(text: string): Promise<void> {
	if (process.platform === "darwin") {
		const res = await runCommand(["pbcopy"], { input: text });
		if (!res.ok) throw new ToolError(`clipboard.write failed: ${res.stderr || "pbcopy exited non-zero"}`);
		return;
	}
	if (process.platform === "win32") {
		const res = await runCommand(
			[
				"powershell.exe",
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t",
			],
			{ input: text },
		);
		if (!res.ok) throw new ToolError(`clipboard.write failed: ${res.stderr || "powershell exited non-zero"}`);
		return;
	}
	if (process.env.WAYLAND_DISPLAY && commandExists("wl-copy")) {
		const res = await runCommand(["wl-copy"], { input: text });
		if (!res.ok) throw new ToolError(`clipboard.write failed: ${res.stderr || "wl-copy exited non-zero"}`);
		return;
	}
	if (commandExists("xclip")) {
		const res = await runCommand(["xclip", "-selection", "clipboard", "-i"], { input: text });
		if (!res.ok) throw new ToolError(`clipboard.write failed: ${res.stderr || "xclip exited non-zero"}`);
		return;
	}
	if (commandExists("xsel")) {
		const res = await runCommand(["xsel", "--clipboard", "--input"], { input: text });
		if (!res.ok) throw new ToolError(`clipboard.write failed: ${res.stderr || "xsel exited non-zero"}`);
		return;
	}
	throw new ToolError("clipboard.write unavailable: no supported clipboard utility (wl-copy/xclip/xsel) found");
}
