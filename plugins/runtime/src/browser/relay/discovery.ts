/**
 * Per-user relay endpoint publishing and discovery.
 * Scans `<stateDir>/browser-relay/endpoints` (default `~/.gemini/omp-runtime/browser-relay/endpoints`)
 * and checks `~/.omp/browser-relay/endpoints` as a secondary fallback so existing omp Chrome Relay
 * users work out-of-the-box.
 * Derived from oh-my-pi (MIT License).
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getDefaultStateDir } from "../utils";

export interface RelayEndpointRecord {
	url: string;
	token?: string;
}

export function browserRelayEndpointsDir(stateDir = getDefaultStateDir()): string {
	return path.join(stateDir, "browser-relay", "endpoints");
}

export function ompFallbackEndpointsDir(): string {
	return path.join(os.homedir(), ".omp", "browser-relay", "endpoints");
}

/** Publish an OS-assigned port (and optional loopback auth token) for this host's lifetime. */
export async function publishRelayEndpoint(
	port: number,
	stateDir = getDefaultStateDir(),
	authToken?: string,
): Promise<() => Promise<void>> {
	const dir = browserRelayEndpointsDir(stateDir);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	await fs.chmod(dir, 0o700).catch(() => {});
	const file = path.join(dir, `${process.pid}-${port}`);
	const payload = JSON.stringify(authToken ? { port, token: authToken } : { port });
	await Bun.write(file, payload, { mode: 0o600 });
	await fs.chmod(file, 0o600).catch(() => {});
	return () => fs.unlink(file).catch(() => {});
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

async function readLiveEndpointsInDir(dir: string): Promise<Array<{ port: number; token?: string; started: number }>> {
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch {
		return [];
	}
	const live: Array<{ port: number; token?: string; started: number }> = [];
	for (const name of names) {
		const match = /^(\d+)-(\d+)$/.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		const port = Number(match[2]);
		if (pid < 1 || port < 1 || port > 65535) continue;
		if (!isProcessAlive(pid)) continue;
		const filePath = path.join(dir, name);
		try {
			const stat = await fs.stat(filePath);
			let token: string | undefined;
			try {
				const raw = (await fs.readFile(filePath, "utf8")).trim();
				if (raw.startsWith("{")) {
					const parsed = JSON.parse(raw) as { token?: unknown };
					if (typeof parsed.token === "string" && parsed.token.length > 0) {
						token = parsed.token;
					}
				}
			} catch {
				// Legacy empty endpoint files have no token.
			}
			live.push({ port, token, started: stat.mtimeMs });
		} catch {
			// The host may have exited or retired its record.
		}
	}
	return live.sort((a, b) => b.started - a.started);
}

/** Discover live local relay hosts with optional loopback tokens, preferring `stateDir` over `~/.omp`. */
export async function discoverRelayEndpointRecords(stateDir?: string): Promise<RelayEndpointRecord[]> {
	const primaryDir = path.resolve(browserRelayEndpointsDir(stateDir ?? getDefaultStateDir()));
	const fallbackDir = path.resolve(ompFallbackEndpointsDir());

	const primary = await readLiveEndpointsInDir(primaryDir);
	const secondary = primaryDir === fallbackDir ? [] : await readLiveEndpointsInDir(fallbackDir);

	const seenPorts = new Set<number>();
	const records: RelayEndpointRecord[] = [];
	for (const entry of [...primary, ...secondary]) {
		if (seenPorts.has(entry.port)) continue;
		seenPorts.add(entry.port);
		records.push({
			url: `http://127.0.0.1:${entry.port}`,
			...(entry.token ? { token: entry.token } : {}),
		});
	}
	return records;
}

/** Discover live local relay hosts, preferring the most recently started in `stateDir` and falling back to `~/.omp`. */
export async function discoverRelayEndpoints(stateDir?: string): Promise<string[]> {
	return (await discoverRelayEndpointRecords(stateDir)).map(record => record.url);
}

/** A relay URL without the whitespace and trailing slashes a setting may carry. */
function trimRelayUrl(cdpUrl: string): string {
	return cdpUrl.trim().replace(/\/+$/, "");
}

/** Port of a loopback origin (`127.0.0.1`, `localhost`, `::1`), or null when `cdpUrl` is not one. */
function loopbackRelayPort(cdpUrl: string): number | null {
	try {
		const url = new URL(cdpUrl);
		const host = url.hostname;
		if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") return null;
		if (url.pathname !== "/" && url.pathname !== "") return null;
		const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
		return port >= 1 && port <= 65535 ? port : null;
	} catch {
		return null;
	}
}

/**
 * The relay `cdpUrl` names, spelled as discovery lists it: the configured `configuredUrl`, or a live local host
 * where `localhost` and `127.0.0.1` for the same port are the same relay. Undefined for any other URL.
 */
export async function relayEndpointFor(
	cdpUrl: string,
	stateDir?: string,
	configuredUrl?: string,
): Promise<string | undefined> {
	const url = trimRelayUrl(cdpUrl);
	if (!url) return undefined;
	const configured = configuredUrl?.trim();
	if (configured && trimRelayUrl(configured) === url) return url;
	const port = loopbackRelayPort(url);
	if (port === null) return undefined;
	return (await discoverRelayEndpoints(stateDir)).find(endpoint => loopbackRelayPort(endpoint) === port);
}

/**
 * The relays an open with `target` looks for the page in: `configuredUrl` alone when set,
 * otherwise every live local host with `preferred` first.
 */
export async function relayEndpointsToSearch(
	preferred: string,
	stateDir?: string,
	configuredUrl?: string,
): Promise<string[]> {
	const configured = configuredUrl?.trim();
	if (configured) return [trimRelayUrl(configured)];
	const preferredTrimmed = preferred ? trimRelayUrl(preferred) : "";
	const preferredPort = preferredTrimmed ? loopbackRelayPort(preferredTrimmed) : null;
	const others = (await discoverRelayEndpoints(stateDir)).filter(
		endpoint =>
			endpoint !== preferredTrimmed && (preferredPort === null || loopbackRelayPort(endpoint) !== preferredPort),
	);
	return preferredTrimmed ? [preferredTrimmed, ...others] : others;
}
