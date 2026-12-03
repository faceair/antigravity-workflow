/**
 * HTTP + WebSocket server for the browser relay, bound to loopback only (whatever reaches it drives the user's browser).
 * Impersonates Chrome's CDP discovery so clients connect with a plain `browserURL`:
 * - `GET /json/version` → 200 with `webSocketDebuggerUrl` once an extension said hello, else 503; both name
 *   `ompRelayInstance`. `GET /json` / `/json/list` → page targets.
 * - `WS /cdp` → CDP clients (`?claim=<targetId>` from a tab worker); `WS /ext` → extension sockets.
 * - `POST /omp/extensions/recheck`, `POST /omp/relay/restart` → extension reload and restart hooks.
 *
 * Derived from oh-my-pi (MIT License).
 */
import { timingSafeEqual } from "node:crypto";
import { macOSFrontApp } from "../../../native/desktop.js";
import { parseFlag } from "../utils";
import {
	RelayBridge,
	type RelayBridgeExtensionUpdater,
	type RelayBridgeInstalledStamp,
} from "./bridge";
import { RELAY_RECHECK_PATH, RELAY_RESTART_PATH } from "./protocol";
import { RELAY_VERSION } from "./version";

/** Options for {@link startRelayServer}. */
export interface RelayServerOptions {
	port: number;
	/** Accept the browser only over its in-process native messaging port. */
	chatOnly?: boolean;
	/** Whether to allow WebSocket upgrades on `/ext` (default `true`; native host sets `false`). */
	allowExtWebSocket?: boolean;
	/** Optional shared loopback auth token; generated automatically unless `""` is passed explicitly. */
	authToken?: string;
	/** A `POST /omp/relay/restart`; returns whether the server is going away. Absent, every restart is refused. */
	onRestart?(request: { version: string; idleOnly: boolean }): boolean;
	/** Group tabs the agent actively drives under one per-window Chrome tab group (default on); `false` disables. */
	group?: boolean | { title: string; color: string };
	/** Optional extension install stamp checker for auto-reload. */
	installedStamp?: RelayBridgeInstalledStamp;
	/** Optional extension updater hook for auto-reload. */
	updateExtension?: RelayBridgeExtensionUpdater;
	log?: (message: string, data?: Record<string, unknown>) => void;
}

/** `chrome-extension://<id>` → `<id>`. */
const EXTENSION_ORIGIN = /^chrome-extension:\/\/([a-p]{32})$/;

/** A running relay server. */
export interface RelayServer {
	bridge: RelayBridge;
	port: number;
	authToken: string;
	stop(): void;
}

interface SocketData {
	role: "cdp" | "ext";
	connId?: number;
	extensionId?: string;
	claim?: string;
}

type RelayWebSocket = Bun.ServerWebSocket<SocketData>;

const WS_KEEPALIVE_MS = 30_000;
/** Screenshots travel base64-encoded through both websocket legs. */
const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;
const DEFAULT_GROUP = { title: "omp", color: "cyan" } as const;

/** True when `raw` is a URL-parseable `ws://` authority without whitespace, slashes, userinfo, fragments or controls. */
function isWsAuthority(raw: string): boolean {
	if (/[\s/\\@#?]|[\x00-\x1f]/.test(raw)) return false;
	try {
		return new URL(`ws://${raw}`).host.length > 0;
	} catch {
		return false;
	}
}

function safeTokenEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.byteLength !== bufB.byteLength) return false;
	return timingSafeEqual(bufA, bufB);
}

function isAuthorizedRequest(req: Request, url: URL, authToken: string): boolean {
	if (!authToken) return true;
	const authHeader = req.headers.get("authorization");
	if (authHeader?.startsWith("Bearer ")) {
		const candidate = authHeader.slice("Bearer ".length).trim();
		if (safeTokenEquals(candidate, authToken)) return true;
	}
	const queryToken = url.searchParams.get("token");
	if (queryToken !== null && safeTokenEquals(queryToken, authToken)) return true;
	return false;
}

/** Start the relay server on 127.0.0.1. Throws if the port is taken. */
export function startRelayServer(opts: RelayServerOptions): RelayServer {
	const log = opts.log ?? (() => {});
	const authToken = opts.authToken !== undefined ? opts.authToken : crypto.randomUUID().replace(/-/g, "");
	const allowExtWebSocket = opts.allowExtWebSocket !== false && !opts.chatOnly;
	const bridge = new RelayBridge({
		log,
		group: opts.group === false ? null : typeof opts.group === "object" ? opts.group : DEFAULT_GROUP,
		installedStamp: opts.installedStamp,
		updateExtension: opts.updateExtension,
	});
	const sockets = new Set<RelayWebSocket>();
	const instance = crypto.randomUUID();
	// Only macOS can hand the front app back; elsewhere the relay never reads it.
	if (process.platform === "darwin" && parseFlag(process.env.PI_BROWSER_RELAY_KEEP_FRONT, true)) {
		bridge.keepFrontAppWith(macOSFrontApp);
	}

	const server = Bun.serve<SocketData>({
		hostname: "127.0.0.1",
		port: opts.port,
		fetch(req, srv): Response | undefined {
			const assignedPort = srv.port ?? opts.port;
			const fallback = `127.0.0.1:${assignedPort}`;
			const rawHost = req.headers.get("host")?.trim();
			const host = rawHost && isWsAuthority(rawHost) ? rawHost : fallback;
			const requestUrl =
				rawHost && rawHost !== host && req.url.startsWith(`http://${rawHost}`)
					? req.url.slice(`http://${rawHost}`.length)
					: req.url;
			const url = new URL(requestUrl, `http://${fallback}`);
			const path = url.pathname.replace(/\/+$/, "") || "/";
			const origin = req.headers.get("origin");
			if (path === "/ext" && !allowExtWebSocket) {
				return new Response("Forbidden", { status: 403 });
			}
			if (!isAuthorizedRequest(req, url, authToken)) {
				return new Response("Unauthorized", { status: 401 });
			}
			if (path === "/cdp" || path === "/ext") {
				const ext = path === "/ext";
				// Browsers set Origin on websocket upgrades; native CDP clients don't. `/cdp` rejects any Origin so a web
				// page can't drive the relay; `/ext` accepts only extensions.
				if (origin && (!ext || !origin.startsWith("chrome-extension://")))
					return new Response("Forbidden", { status: 403 });
				const data: SocketData = ext
					? { role: "ext", extensionId: origin?.match(EXTENSION_ORIGIN)?.[1] }
					: { role: "cdp", claim: url.searchParams.get("claim") ?? undefined };
				if (srv.upgrade(req, { data })) return undefined;
				return new Response("websocket upgrade required", { status: 426 });
			}
			if (path === RELAY_RECHECK_PATH || path === RELAY_RESTART_PATH) {
				if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
				if (origin) return new Response("Forbidden", { status: 403 });
				if (path === RELAY_RECHECK_PATH) {
					bridge.recheckExtensions();
					return new Response(null, { status: 204 });
				}
				const restarting = opts.onRestart?.({
					version: url.searchParams.get("version") ?? "",
					idleOnly: url.searchParams.get("idle") === "1",
				});
				return new Response(null, { status: restarting ? 202 : 409 });
			}
			if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
			if (path === "/json/version") {
				if (bridge.ready) {
					const wsUrl = authToken ? `ws://${host}/cdp?token=${encodeURIComponent(authToken)}` : `ws://${host}/cdp`;
					return Response.json({ ...bridge.versionInfo(wsUrl), ompRelayInstance: instance });
				}
				const unavailable = {
					ompRelayVersion: RELAY_VERSION,
					ompRelayInstance: instance,
					error: "relay extension is not connected",
					ompRelayCdpClients: bridge.cdpClientCount,
				};
				return Response.json(unavailable, { status: 503 });
			}
			if (path === "/json" || path === "/json/list") return Response.json(bridge.listTargets());
			return new Response("Not found", { status: 404 });
		},
		websocket: {
			maxPayloadLength: MAX_PAYLOAD_BYTES,
			idleTimeout: 0,
			open(ws: RelayWebSocket): void {
				sockets.add(ws);
				if (ws.data.role === "ext") bridge.extConnected(ws, ws.data.extensionId);
				else ws.data.connId = bridge.cdpConnected(ws, ws.data.claim);
			},
			message(ws: RelayWebSocket, message: string | Buffer): void {
				const text = typeof message === "string" ? message : new TextDecoder().decode(message);
				if (ws.data.role === "ext") bridge.extMessage(ws, text);
				else if (ws.data.connId !== undefined) bridge.cdpMessage(ws.data.connId, text);
			},
			close(ws: RelayWebSocket): void {
				sockets.delete(ws);
				if (ws.data.role === "ext") bridge.extClosed(ws);
				else if (ws.data.connId !== undefined) bridge.cdpClosed(ws.data.connId);
			},
		},
	});

	const keepalive = setInterval(() => {
		for (const ws of sockets) ws.ping();
	}, WS_KEEPALIVE_MS);
	keepalive.unref();

	log("relay listening", { port: server.port ?? opts.port });
	return {
		bridge,
		port: server.port!,
		authToken,
		stop() {
			clearInterval(keepalive);
			server.stop(true);
		},
	};
}
