/**
 * Executable entry point for Chrome Native Messaging (`com.antigravity.omp_browser_relay`).
 * Reads 4-byte LE length-prefixed JSON frames on stdin, starts the loopback relay server,
 * publishes the endpoint, and exits cleanly when Chrome closes stdin.
 */
import { getDefaultStateDir } from "../utils";
import { runNativeHost } from "./native-host";

function parseStateDir(argv: readonly string[]): string {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--state-dir" && argv[i + 1]) return argv[i + 1]!;
		if (arg?.startsWith("--state-dir=")) return arg.slice("--state-dir=".length);
	}
	return process.env.OMP_RUNTIME_STATE_DIR || process.env.OMP_STATE_DIR || getDefaultStateDir();
}

const stateDir = parseStateDir(process.argv.slice(2));
await runNativeHost(0, stateDir, { allowExtWebSocket: false });
process.exit(0);
