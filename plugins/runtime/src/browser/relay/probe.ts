/**
 * Client side of the browser relay: probing `/json/version` and `/json/list`, waiting for it to drive a browser,
 * and asking an outdated one to restart.
 * Derived from oh-my-pi (MIT License).
 */
import { isRecord, throwIfAborted } from "../../contracts";
import { DISCARDED_TABS_PROTOCOL_VERSION, RELAY_RESTART_PATH } from "./protocol";
import { isOlderOmpVersion, RELAY_VERSION } from "./version";

/** How long a relay that is up may go without its browser's hello. */
const HELLO_WINDOW_MS = 10_000;
/** How long a restarted relay may take to come back: extension backoff, Chrome starting the host, bind, hello. */
const RESTART_WINDOW_MS = 20_000;
const PROBE_TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 150;

export interface CdpProbeResponse {
	status: number;
	body: string;
}

export interface RelayTargetEntry {
	id: string;
	type: string;
	title: string;
	url: string;
	active?: string;
	discarded?: string;
	webSocketDebuggerUrl?: string;
}

export interface RelayInstanceProbe {
	status: number;
	ready: boolean;
	version: Record<string, unknown> | null;
}

/**
 * Outcome of {@link waitForRelayExtension}: `unreachable` when no relay serves, `no-extension` when its browser sent no
 * hello in the window, `idle-older-relay` for a ready relay of an older omp without CDP clients.
 */
export type RelayWaitOutcome =
	| "ready"
	| "unreachable"
	| "no-extension"
	| "outdated-relay"
	| "idle-older-relay"
	| "outdated-extension";

type VersionBody = Record<string, unknown>;

/** Extract base HTTP URL and optional `?token=` / `#token=` from a relay URL. */
export function extractRelayAuth(rawUrl: string): { baseUrl: string; token?: string } {
	const trimmed = rawUrl.trim();
	try {
		const parsed = new URL(trimmed);
		let token = parsed.searchParams.get("token")?.trim() || undefined;
		if (!token && parsed.hash) {
			const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
			token = hashParams.get("token")?.trim() || undefined;
		}
		parsed.searchParams.delete("token");
		parsed.hash = "";
		const baseUrl = parsed.toString().replace(/\/+$/, "");
		return { baseUrl, ...(token ? { token } : {}) };
	} catch {
		return { baseUrl: trimmed.replace(/\/+$/, "") };
	}
}

/** Fetch a CDP discovery URL with a tight timeout, returning null when unreachable or timed out. */
export async function probeCdpResponse(
	url: string,
	opts: { timeoutMs?: number; signal?: AbortSignal; token?: string } = {},
): Promise<CdpProbeResponse | null> {
	throwIfAborted(opts.signal);
	const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
	const headers: Record<string, string> = {};
	if (opts.token) {
		headers.Authorization = `Bearer ${opts.token}`;
	}
	try {
		const res = await fetch(url, { signal, headers, redirect: "manual" });
		const body = await res.text();
		return { status: res.status, body };
	} catch {
		throwIfAborted(opts.signal);
		return null;
	}
}

/** CDP clients a parsed `/json/version` body (ready or waiting) reports; null for a relay too old to report them. */
export function relayCdpClientsOf(parsed: object): number | null {
	return "ompRelayCdpClients" in parsed && typeof parsed.ompRelayCdpClients === "number"
		? parsed.ompRelayCdpClients
		: null;
}

function relayVersionOf(parsed: VersionBody): string {
	return typeof parsed.ompRelayVersion === "string" ? parsed.ompRelayVersion : "";
}

/** The `/json/version` status and body (null when not an object) at `cdpUrl`; null when nothing answers. */
async function probeVersion(
	cdpUrl: string,
	signal?: AbortSignal,
	timeoutMs = PROBE_TIMEOUT_MS,
	explicitToken?: string,
): Promise<{ status: number; body: VersionBody | null } | null> {
	const { baseUrl, token } = extractRelayAuth(cdpUrl);
	const response = await probeCdpResponse(`${baseUrl}/json/version`, {
		timeoutMs,
		signal,
		token: explicitToken ?? token,
	});
	if (response === null) return null;
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(response.body);
	} catch {}
	return {
		status: response.status,
		body: isRecord(parsed) ? parsed : null,
	};
}

/** Probe a relay endpoint's `/json/version`, reporting readiness and parsed metadata. */
export async function probeRelayInstance(
	cdpUrl: string,
	options: { timeoutMs?: number; signal?: AbortSignal; token?: string } = {},
): Promise<RelayInstanceProbe | null> {
	const reply = await probeVersion(cdpUrl, options.signal, options.timeoutMs ?? PROBE_TIMEOUT_MS, options.token);
	if (reply === null) return null;
	return {
		status: reply.status,
		ready: reply.status >= 200 && reply.status < 300,
		version: reply.body,
	};
}

/** List targets advertised by a relay endpoint via `/json/list` (or null when unreachable/error). */
export async function listRelayTargets(
	cdpUrl: string,
	options: { timeoutMs?: number; signal?: AbortSignal; token?: string } = {},
): Promise<RelayTargetEntry[] | null> {
	const { baseUrl, token } = extractRelayAuth(cdpUrl);
	const response = await probeCdpResponse(`${baseUrl}/json/list`, {
		timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
		signal: options.signal,
		token: options.token ?? token,
	});
	if (response === null || response.status < 200 || response.status >= 300) return null;
	try {
		const parsed: unknown = JSON.parse(response.body);
		if (!Array.isArray(parsed)) return null;
		return parsed.filter((entry): entry is RelayTargetEntry => isRecord(entry) && typeof entry.id === "string");
	} catch {
		return null;
	}
}

/** The id of the relay server answering at `cdpUrl`, ready or waiting; null when none answers. */
async function relayInstanceAt(cdpUrl: string, signal?: AbortSignal, token?: string): Promise<string | null> {
	const response = await probeVersion(cdpUrl, signal, PROBE_TIMEOUT_MS, token);
	if (response === null) return null;
	const instance = response.body?.ompRelayInstance;
	return typeof instance === "string" ? instance : "";
}

function readyOutcome(parsed: VersionBody | null): RelayWaitOutcome {
	const protocol = String(DISCARDED_TABS_PROTOCOL_VERSION);
	if (parsed?.ompRelayDiscardedTabsProtocol !== protocol) return "outdated-relay";
	if (parsed.ompExtensionDiscardedTabsProtocol !== protocol) {
		return relayVersionOf(parsed) !== RELAY_VERSION ? "outdated-relay" : "outdated-extension";
	}
	if (isOlderOmpVersion(relayVersionOf(parsed), RELAY_VERSION) && relayCdpClientsOf(parsed) === 0) {
		return "idle-older-relay";
	}
	return "ready";
}

/** Poll until the relay's browser said hello; `restarted` waits for the next host instead of giving up when unreachable. */
export async function waitForRelayExtension(
	cdpUrl: string,
	signal?: AbortSignal,
	options?: { restarted?: boolean },
): Promise<RelayWaitOutcome> {
	const reachableBy = Date.now() + (options?.restarted ? RESTART_WINDOW_MS : 0);
	let helloBy: number | null = null;
	for (;;) {
		throwIfAborted(signal);
		const response = await probeVersion(cdpUrl, signal);
		throwIfAborted(signal);
		if (response === null) {
			if (Date.now() >= reachableBy) return "unreachable";
		} else {
			const parsed = response.body;
			if (response.status >= 200 && response.status < 300) return readyOutcome(parsed);
			if (response.status !== 503) return "unreachable";
			helloBy ??= Date.now() + HELLO_WINDOW_MS;
			if (Date.now() >= helloBy) {
				return parsed !== null && relayVersionOf(parsed) !== RELAY_VERSION ? "outdated-relay" : "no-extension";
			}
		}
		await Bun.sleep(POLL_INTERVAL_MS);
	}
}

/** Ask an older relay's native host to exit (`idleOnly`: only without CDP clients); true once the old server is gone. */
export async function requestRelayRestart(
	cdpUrl: string,
	options: { idleOnly: boolean; signal?: AbortSignal; token?: string },
): Promise<boolean> {
	const { signal } = options;
	const parsed = extractRelayAuth(cdpUrl);
	const base = parsed.baseUrl;
	const token = options.token ?? parsed.token;
	const before = await relayInstanceAt(base, signal, token);
	if (before === null) return false;
	const query = `version=${encodeURIComponent(RELAY_VERSION)}${options.idleOnly ? "&idle=1" : ""}`;
	const headers: Record<string, string> = {};
	if (token) headers.Authorization = `Bearer ${token}`;
	try {
		const response = await fetch(`${base}${RELAY_RESTART_PATH}?${query}`, { method: "POST", signal, headers });
		if (response.status !== 202) return false;
	} catch {
		throwIfAborted(signal);
		return false;
	}
	const deadline = Date.now() + RESTART_WINDOW_MS;
	while (Date.now() < deadline) {
		await Bun.sleep(POLL_INTERVAL_MS);
		throwIfAborted(signal);
		if ((await relayInstanceAt(base, signal, token)) !== before) return true;
	}
	return false;
}

/** The steps that replace an out-of-date relay extension. */
export const UPDATE_RELAY_EXTENSION = "Reinstall the omp-runtime Chrome relay extension and reload it in chrome://extensions.";

/** Notice for an open through a ready relay whose extension an older version installed, or null. */
export async function relayExtensionNotice(cdpUrl: string, signal?: AbortSignal): Promise<string | null> {
	const response = await probeVersion(cdpUrl, signal);
	if (response === null || response.status < 200 || response.status >= 300) return null;
	const installedBy = response.body?.ompExtensionVersion;
	if (typeof installedBy !== "string" || !isOlderOmpVersion(installedBy, RELAY_VERSION)) return null;
	const origin = installedBy === "" ? "an older build" : `${installedBy}; this is ${RELAY_VERSION}`;
	return `The omp extension is out of date (installed by ${origin}). ${UPDATE_RELAY_EXTENSION}`;
}
