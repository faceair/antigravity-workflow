/// <reference path="../chrome.d.ts" />
/**
 * The worker's link to the omp relay via native messaging (`com.antigravity.omp_browser_relay`).
 * Manages connection lifecycle, chunk reassembly, hello handshake, RPC dispatch, and badge state.
 * Derived from oh-my-pi (MIT License).
 */
import {
	DISCARDED_TABS_PROTOCOL_VERSION,
	DOWNLOADS_PROTOCOL_VERSION,
	EXTENSION_RELOAD_PROTOCOL_VERSION,
	type ExtToRelayMessage,
	type FromNativeHost,
	NATIVE_HOST,
	type RelayRpcRequest,
	type RelayToExtMessage,
	type TabSnapshot,
	type ToNativeHost,
} from "../../../src/browser/relay/protocol";
import { ownedDebuggerTabs } from "../debugger-ownership";
import { ensureBrowserSession, ensureInstanceId } from "./identity";
import { snapshot } from "./tabs";

declare const OMP_INSTALL_VERSION: string | undefined;
declare const OMP_INSTALL_BUILD: string | undefined;

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;
const LINK_DEADLINE_MS = 15_000;

export interface RelayLink {
	readonly open: boolean;
}

export interface RelayHandlers {
	rpc(request: RelayRpcRequest, origin: RelayLink): Promise<unknown>;
	disconnected(): void;
}

class Link implements RelayLink {
	#open = true;

	get open(): boolean {
		return this.#open;
	}

	close(): void {
		this.#open = false;
	}
}

let handlers: RelayHandlers | null = null;
let hostPort: chrome.runtime.Port | null = null;
let link: Link | null = null;
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

export function post(message: ExtToRelayMessage): boolean {
	if (!link || !hostPort) return false;
	const frame: ToNativeHost = { t: "relay", line: JSON.stringify(message) };
	try {
		hostPort.postMessage(frame);
		return true;
	} catch {
		return false;
	}
}

export function broadcastRelayEvent(message: ExtToRelayMessage): void {
	post(message);
}

async function setBadge(connected: boolean): Promise<void> {
	try {
		await chrome.action.setBadgeText({ text: connected ? "on" : "" });
		await chrome.action.setTitle({
			title: connected ? "omp · Browser relay connected" : "omp · Browser relay disconnected",
		});
		await chrome.action.setBadgeBackgroundColor({
			color: connected ? "#1a7f37" : "#8b8b8b",
		});
	} catch {
		// Badge is cosmetic; never let it break the relay loop.
	}
}

async function buildHello(): Promise<ExtToRelayMessage> {
	const [tabs, targets] = await Promise.all([chrome.tabs.query({}), chrome.debugger.getTargets()]);
	const snapshots: TabSnapshot[] = [];
	for (const tab of tabs) {
		const snap = snapshot(tab);
		if (snap) snapshots.push(snap);
	}
	const attachedTabIds = await ownedDebuggerTabs(targets, tabId =>
		chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo"),
	);
	const versionMatch = /Chrome\/[\d.]+/.exec(navigator.userAgent);
	return {
		t: "hello",
		instanceId: await ensureInstanceId(),
		browserSession: await ensureBrowserSession(),
		userAgent: navigator.userAgent,
		browserVersion: versionMatch?.[0] ?? "Chrome/unknown",
		discardedTabsProtocol: DISCARDED_TABS_PROTOCOL_VERSION,
		ompVersion: typeof OMP_INSTALL_VERSION === "string" ? OMP_INSTALL_VERSION : undefined,
		ompBuild: typeof OMP_INSTALL_BUILD === "string" ? OMP_INSTALL_BUILD : undefined,
		reloadProtocol: EXTENSION_RELOAD_PROTOCOL_VERSION,
		downloadsProtocol: chrome.downloads === undefined ? undefined : DOWNLOADS_PROTOCOL_VERSION,
		tabs: snapshots,
		attachedTabIds,
	};
}

function handleRelayLine(raw: string, origin: Link, sendReply: (message: ExtToRelayMessage) => void): void {
	let msg: RelayToExtMessage;
	try {
		msg = JSON.parse(raw) as RelayToExtMessage;
	} catch {
		return;
	}
	switch (msg.t) {
		case "reload":
			chrome.runtime.reload();
			return;
		case "input":
		case "callResult":
			return;
		case "rpc": {
			const answer = (reply: ExtToRelayMessage): void => {
				if (origin.open) sendReply(reply);
			};
			const { id } = msg;
			const run = handlers ? handlers.rpc(msg, origin) : Promise.reject(new Error("worker not ready"));
			void run
				.then(result => answer({ t: "rpcResult", id, ok: true, result }))
				.catch((err: unknown) => {
					answer({
						t: "rpcResult",
						id,
						ok: false,
						error: err instanceof Error ? err.message : String(err),
					});
				});
			return;
		}
	}
}

function linked(): void {
	if (link) unlinked();
	clearLinkDeadline();
	reconnectDelay = RECONNECT_MIN_MS;
	const epoch = new Link();
	link = epoch;
	void setBadge(true);
	void buildHello().then(hello => {
		if (link !== epoch) return;
		post(hello);
	});
}

function unlinked(): void {
	clearLinkDeadline();
	const epoch = link;
	link = null;
	void setBadge(false);
	if (!epoch) return;
	epoch.close();
	handlers?.disconnected();
}

function scheduleReconnect(): void {
	const delay = reconnectDelay;
	reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
	if (reconnectTimer !== null) clearTimeout(reconnectTimer);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		connectRelay();
	}, delay);
}

function clearLinkDeadline(): void {
	if (deadlineTimer !== null) clearTimeout(deadlineTimer);
	deadlineTimer = null;
}

function enforceLinkDeadline(port: chrome.runtime.Port): void {
	clearLinkDeadline();
	deadlineTimer = setTimeout(() => {
		deadlineTimer = null;
		if (link || hostPort !== port) return;
		hostPort = null;
		port.disconnect();
		scheduleReconnect();
	}, LINK_DEADLINE_MS);
}

export function connectRelay(): void {
	if (hostPort) return;
	const port = chrome.runtime.connectNative(NATIVE_HOST);
	hostPort = port;
	enforceLinkDeadline(port);
	const chunks = new Map<number, string[]>();
	port.onMessage.addListener((message: FromNativeHost) => {
		if (hostPort !== port) return;
		switch (message.t) {
			case "linked":
				linked();
				return;
			case "unlinked":
				unlinked();
				return;
			case "relay":
				if (link) handleRelayLine(message.line, link, post);
				return;
			case "chunk": {
				const parts = chunks.get(message.id) ?? [];
				parts[message.index] = message.data;
				if (!message.last) {
					chunks.set(message.id, parts);
					return;
				}
				chunks.delete(message.id);
				if (link) handleRelayLine(parts.join(""), link, post);
				return;
			}
		}
	});
	port.onDisconnect.addListener(() => {
		void chrome.runtime.lastError;
		if (hostPort !== port) return;
		hostPort = null;
		clearLinkDeadline();
		unlinked();
		scheduleReconnect();
	});
	const request: ToNativeHost = { t: "link", extensionId: chrome.runtime.id };
	port.postMessage(request);
}

export function setRelayHandlers(relayHandlers: RelayHandlers): void {
	handlers = relayHandlers;
}
