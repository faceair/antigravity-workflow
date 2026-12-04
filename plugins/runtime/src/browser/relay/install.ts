/**
 * Chrome Relay installer: copies the built MV3 extension bundle into `<stateDir>/browser-relay/extension/`,
 * computes Chrome's path-derived unpacked extension ID, writes the executable native-host launcher,
 * and registers `com.antigravity.omp_browser_relay.json` across Chromium browsers' NativeMessagingHosts dirs.
 *
 * Derived from oh-my-pi (MIT License).
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent, quotePosixArgv, writeFileAtomically } from "../utils";
import { NATIVE_HOST, stampRelayExtensionManifest, stampRelayExtensionScript } from "./protocol";
import { RELAY_VERSION } from "./version";

export interface InstallBrowserRelayOptions {
	stateDir: string;
	pluginRoot?: string;
	/** Optional override of `NativeMessagingHosts` directories (useful for isolated tests). */
	nativeHostsDirs?: string[];
	/** Optional override of the `bun` binary path written into the native-host wrapper. */
	bunPath?: string;
}

export interface InstallBrowserRelayResult {
	extensionDir: string;
	extensionId: string;
	nativeHostScript: string;
	manifestsWritten: string[];
	instructions: string;
}

interface BrowserNativeHostsLocation {
	darwin: string;
	linux: string;
}

const CHROMIUM_BROWSERS: readonly BrowserNativeHostsLocation[] = [
	{ darwin: "Google/Chrome", linux: "google-chrome" },
	{ darwin: "Google/Chrome Beta", linux: "google-chrome-beta" },
	{ darwin: "Google/Chrome Dev", linux: "google-chrome-unstable" },
	{ darwin: "Google/Chrome Canary", linux: "google-chrome-canary" },
	{ darwin: "Chromium", linux: "chromium" },
	{ darwin: "BraveSoftware/Brave-Browser", linux: "BraveSoftware/Brave-Browser" },
	{ darwin: "Microsoft Edge", linux: "microsoft-edge" },
	{ darwin: "Arc/User Data", linux: "arc" },
];

/**
 * Chromium's `crx_file::id_util::GenerateIdForPath`: the first 128 bits of the SHA-256 of the path's native
 * bytes (UTF-16LE on Windows, after upper-casing a drive letter), written as letters a-p.
 */
export function extensionIdForPath(absolutePath: string, platform: NodeJS.Platform = process.platform): string {
	const bytes =
		platform === "win32"
			? Buffer.from(
					absolutePath.replace(/^[a-z]:/, drive => drive.toUpperCase()),
					"utf16le",
				)
			: Buffer.from(absolutePath, "utf8");
	const hex = Bun.SHA256.hash(bytes, "hex").slice(0, 32);
	return hex.replace(/./g, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

/**
 * The id Chrome assigns an unpacked extension loaded from `dir` (resolving symlinks on POSIX).
 */
export async function unpackedExtensionId(dir: string): Promise<string | null> {
	try {
		await fs.access(dir);
		return extensionIdForPath(process.platform === "win32" ? path.resolve(dir) : await fs.realpath(dir));
	} catch {
		return null;
	}
}

/** Returns the `NativeMessagingHosts` directories for Chrome, Chromium, Brave, Edge, and Arc on macOS and Linux. */
export function chromiumNativeMessagingHostsDirs(
	options: { platform?: NodeJS.Platform; home?: string; configHome?: string } = {},
): string[] {
	const platform = options.platform ?? process.platform;
	const home = options.home ?? os.homedir();
	if (platform === "darwin") {
		const base = path.join(home, "Library", "Application Support");
		return CHROMIUM_BROWSERS.map(b => path.join(base, ...b.darwin.split("/"), "NativeMessagingHosts"));
	}
	if (platform === "linux") {
		const configHome =
			options.configHome ?? (options.home === undefined ? process.env.XDG_CONFIG_HOME : undefined) ?? path.join(home, ".config");
		return CHROMIUM_BROWSERS.map(b => path.join(configHome, ...b.linux.split("/"), "NativeMessagingHosts"));
	}
	return [];
}

async function copyDirectoryContents(
	srcDir: string,
	dstDir: string,
	buildHash: string,
	isRoot = true,
): Promise<void> {
	await fs.mkdir(dstDir, { recursive: true });
	const entries = await fs.readdir(srcDir, { withFileTypes: true });
	for (const entry of entries) {
		const srcPath = path.join(srcDir, entry.name);
		const dstPath = path.join(dstDir, entry.name);
		if (entry.isDirectory()) {
			await copyDirectoryContents(srcPath, dstPath, buildHash, false);
			continue;
		}
		if (!entry.isFile()) continue;
		if (isRoot && entry.name === "manifest.json") {
			const raw = await Bun.file(srcPath).text();
			await writeFileAtomically(dstPath, stampRelayExtensionManifest(raw, RELAY_VERSION));
		} else if (isRoot && entry.name === "background.js") {
			const raw = await Bun.file(srcPath).text();
			await writeFileAtomically(dstPath, stampRelayExtensionScript(raw, RELAY_VERSION, buildHash));
		} else {
			const bytes = await Bun.file(srcPath).bytes();
			await writeFileAtomically(dstPath, bytes);
		}
	}
}

async function computeDistDigest(distDir: string): Promise<string> {
	const manifest = await Bun.file(path.join(distDir, "manifest.json")).bytes();
	const background = await Bun.file(path.join(distDir, "background.js")).bytes();
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(manifest);
	hasher.update(background);
	return hasher.digest("hex").slice(0, 16);
}

function resolveBunBinary(override?: string): string {
	if (override) return override;
	if (path.basename(process.execPath).startsWith("bun")) return process.execPath;
	return Bun.which("bun") ?? "bun";
}

function launcherScript(bunBin: string, entryPath: string, stateDir: string): string {
	if (process.platform === "win32") {
		const args = [bunBin, entryPath, "--state-dir", stateDir]
			.map(arg => `"${arg.replace(/%/g, "%%")}"`)
			.join(" ");
		return `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "OMP_RUNTIME_STATE_DIR=${stateDir.replace(/%/g, "%%")}"\r\n${args}\r\nexit /b %errorlevel%\r\n`;
	}
	return [
		"#!/bin/sh",
		'export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
		`export OMP_RUNTIME_STATE_DIR=${quotePosixArgv([stateDir])}`,
		`exec ${quotePosixArgv([bunBin, entryPath, "--state-dir", stateDir])}`,
		"",
	].join("\n");
}

/**
 * Install the standalone Chrome MV3 Relay extension and its Native Messaging Host registration.
 */
export async function installBrowserRelay(options: InstallBrowserRelayOptions): Promise<InstallBrowserRelayResult> {
	const pluginRoot = path.resolve(options.pluginRoot ?? path.resolve(import.meta.dir, "../../.."));
	const stateDir = path.resolve(options.stateDir);
	const relayStateDir = path.join(stateDir, "browser-relay");
	const distDir = path.join(pluginRoot, "browser-relay-extension", "dist");
	const extensionDir = path.join(relayStateDir, "extension");

	const manifestExists = await Bun.file(path.join(distDir, "manifest.json")).exists();
	const bgExists = await Bun.file(path.join(distDir, "background.js")).exists();
	if (!manifestExists || !bgExists) {
		throw new Error(
			`Chrome relay extension bundle not found at ${distDir}. Run \`bun run build:extension\` in ${pluginRoot} first.`,
		);
	}

	const buildHash = await computeDistDigest(distDir);
	await copyDirectoryContents(distDir, extensionDir, buildHash);

	const extensionId = (await unpackedExtensionId(extensionDir)) ?? extensionIdForPath(path.resolve(extensionDir));
	const nativeHostScript = path.join(
		relayStateDir,
		process.platform === "win32" ? "native-host.cmd" : "native-host",
	);
	const entryPath = path.join(pluginRoot, "src", "browser", "relay", "native-host-entry.ts");
	const bunBin = resolveBunBinary(options.bunPath);
	const wrapper = launcherScript(bunBin, entryPath, stateDir);
	const priorWrapper = await Bun.file(nativeHostScript)
		.text()
		.catch((err: unknown) => {
			if (isEnoent(err)) return null;
			throw err;
		});
	if (priorWrapper !== wrapper) {
		await writeFileAtomically(nativeHostScript, wrapper, 0o700);
	} else if (process.platform !== "win32") {
		await fs.chmod(nativeHostScript, 0o700).catch(() => {});
	}

	const hostDirs = options.nativeHostsDirs ?? chromiumNativeMessagingHostsDirs();
	const manifestContent = `${JSON.stringify(
		{
			name: NATIVE_HOST,
			description: "omp browser native messaging host",
			path: nativeHostScript,
			type: "stdio",
			allowed_origins: [`chrome-extension://${extensionId}/`],
		},
		null,
		2,
	)}\n`;

	const manifestsWritten: string[] = [];
	for (const hostDir of hostDirs) {
		const target = path.join(hostDir, `${NATIVE_HOST}.json`);
		await writeFileAtomically(target, manifestContent);
		manifestsWritten.push(target);
	}

	const instructions = [
		`Chrome Relay installed into ${relayStateDir}`,
		`1. Open chrome://extensions (or edge://extensions / brave://extensions / arc://extensions).`,
		`2. Enable "Developer mode" in the top-right corner.`,
		`3. Click "Load unpacked" and select: ${extensionDir}`,
		`4. Verify the extension ID matches ${extensionId} — the toolbar icon badge turns "on" once connected.`,
	].join("\n");

	return {
		extensionDir,
		extensionId,
		nativeHostScript,
		manifestsWritten,
		instructions,
	};
}
