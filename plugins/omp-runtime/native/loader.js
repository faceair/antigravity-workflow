import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const NATIVE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ADDON_PATH = path.join(NATIVE_DIR, "omp_desktop_natives.node");

function cdylibPathForPlatform() {
	const releaseDir = path.join(NATIVE_DIR, "target", "release");
	switch (process.platform) {
		case "darwin":
			return path.join(releaseDir, "libomp_desktop_natives.dylib");
		case "linux":
			return path.join(releaseDir, "libomp_desktop_natives.so");
		case "win32":
			return path.join(releaseDir, "omp_desktop_natives.dll");
		default:
			return null;
	}
}

function syncAddonFromBuild(cdylibPath) {
	if (!cdylibPath || !fs.existsSync(cdylibPath)) {
		return;
	}
	let shouldCopy = !fs.existsSync(ADDON_PATH);
	if (!shouldCopy) {
		try {
			const srcStat = fs.statSync(cdylibPath);
			const dstStat = fs.statSync(ADDON_PATH);
			shouldCopy = srcStat.mtimeMs > dstStat.mtimeMs || srcStat.size !== dstStat.size;
		} catch {
			shouldCopy = true;
		}
	}
	if (!shouldCopy) {
		return;
	}
	const tempPath = `${ADDON_PATH}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
	try {
		fs.copyFileSync(cdylibPath, tempPath);
		fs.renameSync(tempPath, ADDON_PATH);
	} catch (error) {
		try {
			fs.rmSync(tempPath, { force: true });
		} catch {
			// Best-effort cleanup of temp file.
		}
		if (!fs.existsSync(ADDON_PATH)) {
			throw error;
		}
	}
}

function ensureAddonFile() {
	syncAddonFromBuild(cdylibPathForPlatform());
	if (!fs.existsSync(ADDON_PATH)) {
		throw new Error(
			`Desktop native addon not found at ${ADDON_PATH}. Run "bun run build:native" in plugins/omp-runtime.`,
		);
	}
	return ADDON_PATH;
}

let cachedBindings = null;

export function loadNative() {
	if (cachedBindings) {
		return cachedBindings;
	}
	const require = createRequire(import.meta.url);
	cachedBindings = require(ensureAddonFile());
	return cachedBindings;
}

export function missingNativeExport(name) {
	return () => {
		throw new Error(
			`Native desktop addon export "${name}" is missing. Run "bun run build:native" in plugins/omp-runtime.`,
		);
	};
}

export function missingNativeClass(name) {
	return class MissingNativeClass {
		constructor() {
			throw new Error(
				`Native desktop addon class "${name}" is missing. Run "bun run build:native" in plugins/omp-runtime.`,
			);
		}
	};
}
