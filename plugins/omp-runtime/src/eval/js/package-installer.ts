import * as fs from "node:fs";
import * as path from "node:path";
import { type RuntimeSessionContext, ToolError } from "../../contracts";
import { withBridgeTimeoutPause } from "../bridge-timeout";
import { normalizePackageRequirements } from "../package-requirements";
import type { EvalStatusEvent } from "../types";

export interface JsPackageInstallResult {
	packageRoot: string;
	summary?: string;
}

const DEPENDENCY_SUMMARY_LIMIT = 32;
const installQueues = new Map<string, Promise<unknown>>();

async function serializeInstall<T>(key: string, op: () => Promise<T>): Promise<T> {
	const prev = installQueues.get(key) ?? Promise.resolve();
	const next = prev.then(op);
	const cleanup = () => {
		if (installQueues.get(key) === settled) installQueues.delete(key);
	};
	const settled = next.then(cleanup, cleanup);
	installQueues.set(key, settled);
	return await next;
}

export function resolveJsPackageRoot(stateDir: string): string {
	return path.join(stateDir, "js-packages");
}

function resolveBunExecutable(): string {
	return Bun.which("bun") ?? process.execPath;
}

async function ensureManifest(packageRoot: string): Promise<void> {
	const manifestPath = path.join(packageRoot, "package.json");
	if (fs.existsSync(manifestPath)) return;
	await fs.promises.mkdir(packageRoot, { recursive: true });
	await Bun.write(manifestPath, `${JSON.stringify({ dependencies: {} }, null, 2)}\n`);
}

async function currentDependencies(packageRoot: string): Promise<string> {
	try {
		const manifest: unknown = await Bun.file(path.join(packageRoot, "package.json")).json();
		if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return "none recorded";
		const dependencies = Reflect.get(manifest, "dependencies");
		if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) return "none recorded";
		const names = Object.keys(dependencies)
			.filter(name => typeof Reflect.get(dependencies, name) === "string")
			.sort((a, b) => a.localeCompare(b));
		if (names.length === 0) return "none recorded";
		const visible = names.slice(0, DEPENDENCY_SUMMARY_LIMIT).join(", ");
		const omitted = names.length - DEPENDENCY_SUMMARY_LIMIT;
		return omitted > 0 ? `${visible} (+${omitted} more)` : visible;
	} catch {
		return "unavailable (package.json could not be read)";
	}
}

export async function installJsPackages(options: {
	session: RuntimeSessionContext;
	packages: readonly string[];
	signal?: AbortSignal;
	emitStatus?: (event: EvalStatusEvent) => void;
}): Promise<JsPackageInstallResult> {
	const packageRoot = resolveJsPackageRoot(options.session.stateDir);
	const packages = normalizePackageRequirements(options.packages);
	if (packages.length === 0) return { packageRoot };

	return await withBridgeTimeoutPause(options.emitStatus, () =>
		serializeInstall(packageRoot, async () => {
			options.signal?.throwIfAborted();
			await ensureManifest(packageRoot);

			const bunBin = resolveBunExecutable();
			const env: Record<string, string> = {};
			for (const [k, v] of Object.entries(process.env)) {
				if (typeof v === "string") env[k] = v;
			}
			env.BUN_BE_BUN = "1";

			const proc = Bun.spawn([bunBin, "add", "--cwd", packageRoot, "--ignore-scripts", ...packages], {
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});

			const onAbort = () => {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Ignore
				}
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				options.signal?.throwIfAborted();
				if (exitCode !== 0) {
					const detail = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n") || "Bun produced no diagnostic output.";
					throw new ToolError(
						`Bun could not install packages into ${packageRoot} (exit ${exitCode}). ` +
							"Lifecycle scripts are disabled for eval installs.\n" +
							detail,
					);
				}
			} finally {
				options.signal?.removeEventListener("abort", onAbort);
			}

			const deps = await currentDependencies(packageRoot);
			return {
				packageRoot,
				summary: `[installed into ${packageRoot}; deps: ${deps}; lifecycle scripts skipped]`,
			};
		}),
	);
}
