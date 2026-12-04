import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ToolAbortError, ToolError, isRecord } from "../contracts";

export function isEnoent(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function toError(error: unknown): Error {
	if (error instanceof Error) return error;
	return new Error(typeof error === "string" ? error : String(error));
}

export function parseFlag(value: string | undefined, defaultValue: boolean): boolean {
	if (value === undefined) return defaultValue;
	const norm = value.trim().toLowerCase();
	if (norm === "") return defaultValue;
	if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
	if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
	return defaultValue;
}

export function getDefaultStateDir(): string {
	return path.join(os.homedir(), ".gemini", "omp-runtime");
}

export function getPuppeteerDir(stateDir = getDefaultStateDir()): string {
	return path.join(stateDir, "puppeteer");
}

export function resolveToCwd(filePath: string, cwd: string): string {
	return path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(cwd, filePath);
}

export function expandPath(filePath: string): string {
	if (filePath === "~") return os.homedir();
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return path.join(os.homedir(), filePath.slice(2));
	}
	return filePath;
}

export function shortenPath(filePath: string): string {
	const home = os.homedir();
	if (filePath === home) return "~";
	if (filePath.startsWith(`${home}${path.sep}`)) return `~${filePath.slice(home.length)}`;
	return filePath;
}

let snowflakeCounter = 0;
export const Snowflake = {
	next(): string {
		snowflakeCounter = (snowflakeCounter + 1) % 0xffff;
		return `${Date.now().toString(36)}-${process.pid.toString(36)}-${snowflakeCounter.toString(36)}`;
	},
};

export async function untilAborted<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
	if (signal?.aborted) {
		const reason = signal.reason;
		if (reason instanceof Error) throw reason;
		throw new ToolAbortError(typeof reason === "string" && reason.length > 0 ? reason : "Operation aborted");
	}
	if (!signal) return await fn();
	const aborted = Promise.withResolvers<never>();
	const onAbort = (): void => {
		const reason = signal.reason;
		if (reason instanceof Error) aborted.reject(reason);
		else aborted.reject(new ToolAbortError(typeof reason === "string" && reason.length > 0 ? reason : "Operation aborted"));
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const pending = fn();
	void pending.catch(() => undefined);
	try {
		return await Promise.race([pending, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return await promise;
	const { promise: timeoutPromise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
	timer.unref?.();
	void promise.catch(() => undefined);
	try {
		return await Promise.race([promise, timeoutPromise]);
	} finally {
		clearTimeout(timer);
	}
}

export function redactUrlForLog(rawUrl: string, queryMode: "omit" | "redact" = "omit"): string {
	try {
		const url = new URL(rawUrl);
		url.username = "";
		url.password = "";
		url.hash = "";
		if (queryMode === "omit") {
			url.search = "";
		} else if (url.search) {
			const redacted = new URLSearchParams();
			for (const key of url.searchParams.keys()) redacted.append(key, "[redacted]");
			url.search = `?${redacted.toString()}`;
		}
		return url.toString();
	} catch {
		return rawUrl.split(/[?#]/)[0] ?? rawUrl;
	}
}

export function compareVersions(a: string, b: string): number {
	const pa = a.split(".").map(n => Number.parseInt(n, 10) || 0);
	const pb = b.split(".").map(n => Number.parseInt(n, 10) || 0);
	const len = Math.max(pa.length, pb.length);
	for (let i = 0; i < len; i++) {
		const va = pa[i] ?? 0;
		const vb = pb[i] ?? 0;
		if (va !== vb) return va - vb;
	}
	return 0;
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export async function writeFileAtomically(filePath: string, content: string | Uint8Array, mode?: number): Promise<void> {
	const dir = path.dirname(filePath);
	await fsPromises.mkdir(dir, { recursive: true });
	const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		await Bun.write(tmp, content, mode !== undefined ? { mode } : undefined);
		if (mode !== undefined && process.platform !== "win32") {
			await fsPromises.chmod(tmp, mode);
		}
		await fsPromises.rename(tmp, filePath);
	} catch (error) {
		await fsPromises.rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
}

export async function removeWithRetries(targetPath: string): Promise<void> {
	await fsPromises.rm(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function quotePosixArgv(argv: readonly string[]): string {
	return argv
		.map(arg => {
			if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
			return `'${arg.replace(/'/g, "'\\''")}'`;
		})
		.join(" ");
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

export const TOOL_TIMEOUTS = {
	browser: {
		default: 30,
		max: 300,
	},
} as const;

export function clampTimeout(
	_tool: "browser",
	requestedSeconds: number | undefined,
	maxTimeoutSeconds?: number,
): number {
	const max = maxTimeoutSeconds !== undefined && maxTimeoutSeconds > 0 ? maxTimeoutSeconds : TOOL_TIMEOUTS.browser.max;
	if (requestedSeconds === undefined || !Number.isFinite(requestedSeconds) || requestedSeconds <= 0) {
		return Math.min(TOOL_TIMEOUTS.browser.default, max);
	}
	return Math.max(1, Math.min(requestedSeconds, max));
}

const INLINE_CAP_BYTES = 64 * 1024;

function truncateUtf8(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf8");
}

export async function enforceInlineByteCap(
	text: string,
	options: { saveArtifact: (fullText: string) => Promise<string | undefined> },
): Promise<string> {
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= INLINE_CAP_BYTES) return text;
	const artifactPath = await options.saveArtifact(text).catch(() => undefined);
	const notice = artifactPath
		? `\n\n[output truncated at 64 KiB (${totalBytes} bytes total); full output saved to ${artifactPath}]`
		: `\n\n[output truncated at 64 KiB (${totalBytes} bytes total)]`;
	const headBudget = Math.max(0, INLINE_CAP_BYTES - Buffer.byteLength(notice, "utf8"));
	return `${truncateUtf8(text, headBudget)}${notice}`;
}

export async function saveOutputArtifact(stateDir: string, fullText: string): Promise<string> {
	const dir = path.join(stateDir, "artifacts");
	await fsPromises.mkdir(dir, { recursive: true });
	const filePath = path.join(dir, `browser-${Snowflake.next()}.log`);
	await Bun.write(filePath, fullText);
	return filePath;
}

export function lineIndent(line: string): number {
	let count = 0;
	while (count < line.length && (line[count] === " " || line[count] === "\t")) count++;
	return count;
}

export function nestIndentedLines<T extends { children: T[] }>(
	text: string,
	parseLine: (line: string) => T | undefined,
): T[] {
	const roots: T[] = [];
	const stack: Array<{ indent: number; node: T }> = [];
	for (const rawLine of text.split("\n")) {
		if (!rawLine.trim()) continue;
		const indent = lineIndent(rawLine);
		const parsed = parseLine(rawLine);
		if (!parsed) continue;
		while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
		const parent = stack.at(-1)?.node;
		if (parent) parent.children.push(parsed);
		else roots.push(parsed);
		stack.push({ indent, node: parsed });
	}
	return roots;
}

export interface ImageSize {
	width: number;
	height: number;
}

export function fitLongEdge(size: ImageSize, maxEdge: number): ImageSize {
	const longest = Math.max(size.width, size.height);
	if (longest <= maxEdge) return size;
	const scale = maxEdge / longest;
	return {
		width: Math.max(1, Math.round(size.width * scale)),
		height: Math.max(1, Math.round(size.height * scale)),
	};
}

const ANTHROPIC_PATCH_PX = 28;
function roundTiesToEven(value: number): number {
	const floor = Math.floor(value);
	if (value - floor !== 0.5) return Math.round(value);
	return floor % 2 === 0 ? floor : floor + 1;
}

export function anthropicSafeSize(size: ImageSize, maxEdge = 1568, maxTokens = 1600): ImageSize {
	const long = Math.max(size.width, size.height);
	const shortSide = Math.min(size.width, size.height);
	if (long <= 0 || shortSide <= 0) return size;
	const aspect = long / shortSide;
	const patches = (edge: number) => Math.ceil(edge / ANTHROPIC_PATCH_PX);
	const fits = (l: number, s: number) =>
		patches(l) * ANTHROPIC_PATCH_PX <= maxEdge &&
		patches(s) * ANTHROPIC_PATCH_PX <= maxEdge &&
		patches(l) * patches(s) <= maxTokens;
	const short = (l: number) => Math.max(roundTiesToEven(l / aspect), 1);
	if (fits(long, shortSide)) return size;
	let lo = 1;
	let hi = long;
	while (lo + 1 < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (fits(mid, short(mid))) lo = mid;
		else hi = mid;
	}
	return size.width >= size.height ? { width: lo, height: short(lo) } : { width: short(lo), height: lo };
}

export interface WorkerErrorPayload {
	name: string;
	message: string;
	stack?: string;
	isToolError: boolean;
	isAbort: boolean;
}

export function toWorkerErrorPayload(error: unknown): WorkerErrorPayload {
	if (error instanceof ToolAbortError) {
		return {
			name: error.name,
			message: error.message,
			stack: error.stack,
			isToolError: false,
			isAbort: true,
		};
	}
	if (error instanceof ToolError) {
		return {
			name: error.name,
			message: error.message,
			stack: error.stack,
			isToolError: true,
			isAbort: false,
		};
	}
	if (error instanceof Error) {
		return {
			name: error.name || "Error",
			message: error.message,
			stack: error.stack,
			isToolError: false,
			isAbort: error.name === "AbortError",
		};
	}
	return {
		name: "Error",
		message: isRecord(error) && typeof error.message === "string" ? error.message : String(error),
		isToolError: false,
		isAbort: false,
	};
}

export function isExpectedCleanupError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const msg = error instanceof Error ? error.message : String(error);
	return (
		msg.includes("Target closed") ||
		msg.includes("Session closed") ||
		msg.includes("Connection closed") ||
		msg.includes("Protocol error")
	);
}

export const logger = {
	debug(message: string, meta?: Record<string, unknown>): void {
		if (process.env.OMP_DEBUG === "1") {
			console.error(`[browser:debug] ${message}`, meta ?? "");
		}
	},
	warn(message: string, meta?: Record<string, unknown>): void {
		if (process.env.OMP_DEBUG === "1") {
			console.error(`[browser:warn] ${message}`, meta ?? "");
		}
	},
};

export function findExecutable(name: string): string | null {
	return Bun.which(name) ?? null;
}

export function fileExistsSync(filePath: string): boolean {
	try {
		return fs.existsSync(filePath);
	} catch {
		return false;
	}
}
