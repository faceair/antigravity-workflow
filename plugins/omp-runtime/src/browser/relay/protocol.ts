/**
 * Wire protocol between the relay server and the Chrome extension.
 * Derived from oh-my-pi (MIT License).
 */

export interface TabSnapshot {
	tabId: number;
	url: string;
	title: string;
	active: boolean;
	discarded: boolean;
	windowId: number;
	pinned: boolean;
	groupId: number;
	openerTabId?: number;
	status?: string;
}

export interface RelayDownloadItem {
	id: number;
	url: string;
	finalUrl: string;
	referrer: string;
	filename: string;
	suggestedFilename?: string;
	mime: string;
	totalBytes: number;
	fileSize: number;
	bytesReceived: number;
	state: "in_progress" | "interrupted" | "complete";
	error?: string;
	danger: string;
	startTime: string;
	endTime?: string;
}

export interface AutomaticDownloadsSetting {
	origin: string;
	setting: "allow" | "block" | "ask" | null;
	changed: boolean;
}

interface CdpMessage {
	tabId: number;
	sessionId?: string;
	method: string;
	params?: Record<string, unknown>;
}

export type TabNavigation = "goto" | "back" | "forward" | "reload";

export type RelayRpcRequest =
	| { op: "attach"; tabId: number; clearForeignFrames?: boolean }
	| { op: "detach"; tabId: number }
	| ({ op: "send"; clearForeignFrames?: boolean } & CdpMessage)
	| { op: "createTab"; url: string; active?: boolean }
	| { op: "removeTab"; tabId: number }
	| { op: "activateTab"; tabId: number }
	| { op: "navigateTab"; tabId: number; action: TabNavigation; url?: string; timeoutMs: number }
	| { op: "group"; tabIds: number[]; title: string; color: string }
	| { op: "ungroup"; tabIds: number[] }
	| { op: "allowDownloads"; url: string }
	| { op: "nameDownloads"; active: boolean }
	| { op: "nameDownload"; downloadId: number; filename?: string }
	| { op: "download"; tabId: number; url: string }
	| { op: "overlay"; tabId: number; action: OverlayAction };

export const CANCELLED_RELEASE_POINT = -7919;
export type OverlayAction = "mount" | "unmount" | "hide" | "show";

export type OverlayInput =
	| { kind: "move" | "release" | "wheel"; x: number; y: number }
	| {
			kind: "press";
			x: number;
			y: number;
			button: "left" | "middle" | "right" | "back" | "forward" | "none";
			clickCount: number;
	  }
	| { kind: "key" };

export const OVERLAY_PROTOCOL_VERSION = 1;
export const OVERLAY_HOST_TAG = "omp-overlay";
export const DISCARDED_TABS_PROTOCOL_VERSION = 1;
export const EXTENSION_RELOAD_PROTOCOL_VERSION = 1;
export const DOWNLOADS_PROTOCOL_VERSION = 2;
export const FOREIGN_FRAME_REFUSAL = /chrome-extension:\/\/ URL of different extension/i;

export interface HiddenFrame {
	extensionId: string;
	path: string;
	title?: string;
}

export function isHiddenFrame(value: unknown): value is HiddenFrame {
	return (
		typeof value === "object" &&
		value !== null &&
		"extensionId" in value &&
		typeof value.extensionId === "string" &&
		"path" in value &&
		typeof value.path === "string" &&
		(!("title" in value) || value.title === undefined || typeof value.title === "string")
	);
}

interface RequestResult {
	id: number;
	ok: boolean;
	result?: unknown;
	error?: string;
}

export type RelayToExtMessage =
	| ({ t: "rpc"; id: number } & RelayRpcRequest)
	| { t: "reload" }
	| { t: "input"; tabId: number; input: OverlayInput }
	| ({ t: "callResult" } & RequestResult);

export const RELAY_RECHECK_PATH = "/omp/extensions/recheck";
export const RELAY_RESTART_PATH = "/omp/relay/restart";

export interface RelayExtensionStamp {
	ompVersion: string;
	ompBuild: string | null;
}

export function readRelayExtensionStamp(script: string): RelayExtensionStamp | null {
	const [, version, build] =
		/^const OMP_INSTALL_VERSION = ("(?:[^"\\]|\\.)*");\n(?:const OMP_INSTALL_BUILD = ("(?:[^"\\]|\\.)*");\n)?/.exec(
			script,
		) ?? [];
	if (version === undefined) return null;
	const ompVersion: unknown = JSON.parse(version);
	const ompBuild: unknown = build === undefined ? null : JSON.parse(build);
	if (typeof ompVersion !== "string" || (ompBuild !== null && typeof ompBuild !== "string")) return null;
	return { ompVersion, ompBuild };
}

export function stampRelayExtensionScript(script: string, ompVersion: string, build: string): string {
	return `const OMP_INSTALL_VERSION = ${JSON.stringify(ompVersion)};\nconst OMP_INSTALL_BUILD = ${JSON.stringify(build)};\n${script}`;
}

export function stampRelayExtensionManifest(manifestJson: string, ompVersion: string): string {
	return `${JSON.stringify({ ...JSON.parse(manifestJson), version_name: ompVersion }, null, "\t")}\n`;
}

export type ExtToRelayMessage =
	| {
			t: "hello";
			userAgent: string;
			browserVersion: string;
			tabs: TabSnapshot[];
			attachedTabIds: number[];
			discardedTabsProtocol?: number;
			instanceId?: string;
			browserSession?: string;
			ompVersion?: string;
			ompBuild?: string;
			reloadProtocol?: number;
			downloadsProtocol?: number;
			overlayProtocol?: number;
			panelProtocol?: number;
	  }
	| { t: "busy"; busy: boolean }
	| ({ t: "cdpEvent" } & CdpMessage)
	| { t: "detached"; tabId: number; reason: string; relayInitiated?: boolean; url?: string }
	| { t: "framesHidden"; tabId: number; frames: HiddenFrame[] }
	| { t: "tabCreated"; tab: TabSnapshot }
	| { t: "tabUpdated"; tab: TabSnapshot }
	| { t: "tabRemoved"; tabId: number }
	| { t: "download"; download: RelayDownloadItem; tabId?: number }
	| ({ t: "rpcResult" } & RequestResult);

export const NATIVE_HOST = "com.antigravity.omp_browser_relay";

export type ToNativeHost =
	| { t: "link"; extensionId: string }
	| { t: "relay"; line: string };

export type FromNativeHost =
	| { t: "linked" }
	| { t: "unlinked"; reason: string }
	| { t: "relay"; line: string }
	| { t: "chunk"; relay?: true; id: number; index: number; last: boolean; data: string };
