/**
 * CDP façade over `chrome.debugger`.
 *
 * Puppeteer clients (the browser tool: one supervisor connection plus one
 * per tab worker) connect to this bridge as if it were Chrome's browser
 * debugging endpoint. Chrome only allows a single debugger attachment per tab,
 * so the bridge owns ONE `chrome.debugger` attachment per tab (via the
 * extension) and multiplexes every downstream connection over it with minted
 * per-connection session ids.
 *
 * Emulated surface (everything else is forwarded to `chrome.debugger`):
 * - the browser target (`/json/version` handshake, `Browser.getVersion`)
 * - the `Target.*` domain, including puppeteer's tab → page auto-attach
 *   hierarchy (see puppeteer-core `cdp/ExtensionTransport.ts`, the reference
 *   implementation for this emulation)
 *
 * Session id namespaces seen by a downstream connection:
 * - minted tab pseudo-sessions (`ST<tab>.<conn>.<n>`) — Target emulation only
 * - minted page pseudo-sessions (`SP<tab>.<conn>.<n>`) — forwarded to the
 *   tab's root debugger session
 * - real child session ids (OOPIFs, workers) — created by Chrome under the
 *   shared root session and passed through verbatim
 *
 * Derived from oh-my-pi (MIT License).
 */
import { createHash } from "node:crypto";
import { isRecord } from "../../contracts";
import { redactUrlForLog, TOOL_TIMEOUTS } from "../utils";
import { DOWNLOAD_ARM_GRACE_MS, DownloadAttributor, type DownloadOwner } from "./download-attribution";
import type {
	ExtToRelayMessage,
	HiddenFrame,
	OverlayAction,
	OverlayInput,
	RelayDownloadItem,
	RelayExtensionStamp,
	RelayRpcRequest,
	RelayToExtMessage,
	TabSnapshot,
} from "./protocol";
import {
	CANCELLED_RELEASE_POINT,
	DISCARDED_TABS_PROTOCOL_VERSION,
	DOWNLOADS_PROTOCOL_VERSION,
	EXTENSION_RELOAD_PROTOCOL_VERSION,
	FOREIGN_FRAME_REFUSAL,
	isHiddenFrame,
	OVERLAY_PROTOCOL_VERSION,
} from "./protocol";
import { isOlderOmpVersion, isOmpVersion, RELAY_VERSION } from "./version";

const BROWSER_PAGE_PROTOCOL_TIMEOUT_MS = TOOL_TIMEOUTS.browser.max * 1000 + 1_000;

/** Transport-agnostic websocket surface the bridge writes to. */
export interface RelaySocket {
	send(text: string): void;
	close(): void;
}

interface CdpCommand {
	id: number;
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
}

/**
 * Per-pseudo-session Runtime domain state.
 * - `default`: never toggled Runtime — still receives the relay's legacy
 *   root-event fan-out, so omp's own patched-puppeteer client (which
 *   pull-acquires contexts and never sends `Runtime.enable`) keeps getting
 *   `Runtime.executionContextCreated`.
 * - `enabled`: ran `Runtime.enable`; gets the existing-context replay.
 * - `disabled`: explicitly ran `Runtime.disable`; silenced until it re-enables.
 */
type RuntimeState = "default" | "enabled" | "disabled";

/**
 * CDP `{ enabled }` switches Chrome keeps per debugger session. Every relay session of a tab shares one attachment,
 * which outlives them, so the bridge keeps a switch on while any session asks for it and turns it off once none does.
 */
const TAB_WIDE_SWITCHES = ["Page.setInterceptFileChooserDialog", "Emulation.setFocusEmulationEnabled"] as const;
type TabWideSwitch = (typeof TAB_WIDE_SWITCHES)[number];

function isTabWideSwitch(method: string): method is TabWideSwitch {
	return (TAB_WIDE_SWITCHES as readonly string[]).includes(method);
}

interface SessionRef {
	kind: "tab" | "page";
	/** Registry key of the owning tab (`<instance code>:<chrome tabId>`). */
	tabKey: string;
	tabId: number;
	runtimeState: RuntimeState;
	/** Context ids already announced to this pseudo-session. */
	readonly runtimeContexts: Set<number>;
	/** In-flight `Runtime.enable` for this session; duplicates await it. */
	runtimeEnabling: Promise<void> | null;
	/** Monotonic ownership token for enable rollback and replay. */
	runtimeEpoch: number;
	/** Sent `Target.setAutoAttach`; only such a session is told about real child targets. */
	autoAttach: boolean;
	/** Tab-wide switches ({@link TAB_WIDE_SWITCHES}) this session turned on. */
	readonly switches: Set<TabWideSwitch>;
}

interface TargetInfo {
	targetId: string;
	type: "tab" | "page" | "browser";
	title: string;
	url: string;
	attached: boolean;
	canAccessOpener: boolean;
}

class CdpConnection {
	discover = false;
	autoAttach = false;
	/** Minted pseudo-sessions owned by this connection. */
	readonly sessions = new Map<string, SessionRef>();
	/** Tabs this connection claimed as drive targets (`/cdp?claim=` / `Target.createTarget`). */
	readonly claims = new Set<string>();
	/** Real child session id → the session it was announced on; its events and detach go there. */
	readonly childParents = new Map<string, string>();
	readonly explicitChildren = new Set<string>();

	constructor(
		readonly id: number,
		readonly socket: RelaySocket,
	) {}

	sessionsForTab(tabKey: string, kind?: "tab" | "page"): string[] {
		const out: string[] = [];
		for (const [sessionId, ref] of this.sessions) {
			if (ref.tabKey === tabKey && (!kind || ref.kind === kind)) out.push(sessionId);
		}
		return out;
	}

	/** This tab's first page session that armed auto-attach; one per connection so no child is announced twice. */
	childTargetSessionForTab(tabKey: string): string | undefined {
		for (const [sessionId, ref] of this.sessions) {
			if (ref.tabKey === tabKey && ref.kind === "page" && ref.autoAttach) return sessionId;
		}
		return undefined;
	}
}

/** Transport replacement is retryable and must not permanently ban a tab. */
class ExtensionReplacedError extends Error {}

/**
 * Rewrites the files of the extension Chrome knows as `extensionId` to this omp's, when that is the copy this relay
 * may update; resolves whether the files on disk are now this omp's (then the bridge asks the extension to reload).
 */
export type RelayBridgeExtensionUpdater = (extensionId: string) => Promise<boolean>;

/**
 * The stamp of the files in the folder Chrome loads as `extensionId`, or null when that folder is not one omp manages.
 * A connected extension running another stamp is reloaded into these files once it is idle.
 */
export type RelayBridgeInstalledStamp = (extensionId: string) => Promise<RelayExtensionStamp | null>;

/** A connected extension browser instance; one per browser/profile. */
interface ExtInstance {
	instanceId: string;
	/** Short code derived from the instance id and browser run; names target ids (`TAB<code>.<tabId>`). */
	code: string;
	socket: RelaySocket | null;
	info: {
		userAgent: string;
		browserVersion: string;
		discardedTabsProtocol?: number;
		ompVersion?: string;
		ompBuild?: string;
		reloadProtocol?: number;
		downloadsProtocol?: number;
		overlayProtocol?: number;
		panelProtocol?: number;
	} | null;
	/** Chrome extension id from the socket's `Origin`; null when the upgrade carried none. */
	extensionId: string | null;
	/** The relay is rewriting this extension's files to reload it: not ready meanwhile (its socket closes after). */
	updating: boolean;
	/** The extension reported work a reload would destroy; false until it says so. */
	busy: boolean;
	/** `Date.now()` when its socket closed; null while connected. */
	goneSince: number | null;
	/** Settles at its next hello; created by the first caller that waits for one. */
	reconnected: PromiseWithResolvers<void> | null;
}

/**
 * Deterministic per-instance code for target ids: stable across relay restarts and service-worker restarts, new
 * after a browser restart (when Chrome reuses tab ids). Older extensions send no browser session.
 */
function instanceCode(instanceId: string, browserSession: string): string {
	const identity = browserSession ? `${instanceId}/${browserSession}` : instanceId;
	return createHash("sha256").update(identity).digest("base64url").slice(0, 8);
}

function tabKeyOf(extCode: string, tabId: number): string {
	return `${extCode}:${tabId}`;
}

function tabTargetIdFromKey(key: string): string {
	return `TAB${key.replace(":", ".")}`;
}

function pageTargetIdFromKey(key: string): string {
	return `PAGE${key.replace(":", ".")}`;
}

function parseTargetId(targetId: string): { key: string; kind: "tab" | "page" } | null {
	const match = /^(TAB|PAGE)([^.]+)\.(\d+)$/.exec(targetId);
	if (!match) return null;
	const kind: "tab" | "page" = match[1] === "TAB" ? "tab" : "page";
	return { key: `${match[2]}:${match[3]}`, kind };
}

class TabState {
	/** Assigned in the constructor body from the owning instance. */
	readonly tabKey: string;
	url: string;
	title: string;
	active: boolean;
	/** Discarded tabs cannot answer debugger calls. */
	discarded: boolean;
	windowId: number;
	pinned: boolean;
	/** Chrome tab group id from the last snapshot; -1 when ungrouped. */
	groupId: number;
	/** Whether `chrome.debugger` is currently attached to this tab. */
	attached = false;
	/**
	 * Why Chrome refused omp this tab (its attach error, or the user cancelling the debugger bar); while set the
	 * tab is not adoptable. Cleared on navigation; a refusal over what the page holds also when its load state
	 * changes or a client claims the tab ({@link refusalByPage}).
	 */
	refusal: string | undefined;
	/**
	 * The refusal is over what the page holds (another extension's frame, Chrome's PDF viewer): the tab may be
	 * attachable again without navigating, so it is retried more eagerly than one the user or another debugger made.
	 */
	refusalByPage = false;
	/** Chrome's load state from the last snapshot; undefined from extensions that do not report it. */
	status: string | undefined;
	/** Whether targets for this tab were announced to discovering connections. */
	announced = false;
	attaching: Promise<boolean> | null = null;
	/** Discard cancels the waiter but keeps the extension RPC alive for late cleanup. */
	attachCancelled = false;
	attachGeneration = 0;
	cancelAttach: (() => void) | null = null;
	/** Retry when a revived tab's canceled attach request finally settles. */
	retryAttachAfterDiscard = false;
	/** Relay-initiated detach in flight; reattach serializes behind it. */
	detaching: Promise<void> | null = null;
	/** A successful attach completed after the most recently requested relay detach. */
	reattachedAfterDetach = false;
	/** The relay asked the extension to close this tab (`Target.closeTarget`); its coming detach is not Chrome's own. */
	closing = false;
	/** Tab-wide switches whose last change never reached the extension (its socket was down or the send failed). */
	readonly unsettledSwitches = new Set<TabWideSwitch>();
	/** True after the relay put this tab in the omp group; `ompGroupId` holds that group. */
	grouped = false;
	/** Group RPC in flight — suppresses duplicate requests from load-time tabUpdated bursts. */
	grouping = false;
	ompGroupId: number | undefined;
	/** User pulled the tab out of the omp group — never re-group it. */
	groupOptOut = false;
	/** The app in front of the user when omp's input last reached this tab, and when; a window the tab opens uses it once. */
	frontAtInput: { app: FrontApp; at: number } | null = null;
	/**
	 * Real Chrome sessions (OOPIF/worker children) under this tab's attachment: the child session
	 * that reported each (none for the root) and its `Target.attachedToTarget` params.
	 */
	readonly realSessions = new Map<string, { parent: string | undefined; event: Record<string, unknown> }>();
	/** Live execution contexts from the shared root debugger session. */
	readonly runtimeContexts = new Map<number, Record<string, unknown>>();
	/** Whether the shared root Runtime domain has been enabled by the bridge. */
	rootRuntimeEnabled = false;
	rootRuntimeEnabling: Promise<void> | null = null;
	/** Invalidates an in-flight Runtime enable when the debugger detaches. */
	runtimeGeneration = 0;
	/** Settled by the next detach Chrome reports on its own (not one the relay requested). */
	chromeDetach = Promise.withResolvers<void>();
	/**
	 * Other extensions' frames the extension hid in this tab, held until a worker driving it takes them
	 * (`OMP.takeHiddenFrames`).
	 */
	hiddenFrames: HiddenFrame[] = [];
	/**
	 * The relay asked the extension to mount the page overlay in this tab's document and has not unmounted it since.
	 */
	overlayMounted = false;
	/** This tab's overlay RPCs, run one at a time in the order sent. */
	overlayQueue: Promise<void> = Promise.resolve();
	/** `Page.captureScreenshot` commands in flight while the overlay is mounted. */
	overlayCaptures = 0;
	/** Sessions (`<conn id> <session id>`) whose screencast runs on this tab. */
	readonly screencasts = new Set<string>();
	/** Settles once the overlay's latest `hide` took effect or failed. */
	overlayHidden: Promise<void> = Promise.resolve();

	constructor(
		readonly instanceId: string,
		readonly extCode: string,
		readonly tabId: number,
		snap: TabSnapshot,
	) {
		this.tabKey = tabKeyOf(extCode, tabId);
		this.url = snap.url;
		this.title = snap.title;
		this.active = snap.active;
		this.discarded = snap.discarded;
		this.windowId = snap.windowId;
		this.pinned = snap.pinned;
		this.groupId = snap.groupId;
		this.status = snap.status;
	}

	/** Bar the tab from adoption for `refusal`; `byPage` when what the page holds is the cause. */
	refuse(refusal: string, byPage: boolean): void {
		this.refusal = refusal;
		this.refusalByPage = byPage;
	}

	update(snap: TabSnapshot): void {
		this.status = snap.status;
		this.url = snap.url;
		this.title = snap.title;
		this.active = snap.active;
		this.discarded = snap.discarded;
		this.windowId = snap.windowId;
		this.pinned = snap.pinned;
		this.groupId = snap.groupId;
	}
}

/** The refusal a user's Cancel on Chrome's debugging bar sets; nothing but a navigation lifts it. */
const USER_CANCEL_REFUSAL = "the user cancelled Chrome's debugging bar";

/** URLs `chrome.debugger` cannot attach to; hidden from downstream discovery entirely. */
const INELIGIBLE_URL = /^(chrome|devtools|edge|view-source|chrome-extension|chrome-untrusted|chrome-search):/i;

const RPC_TIMEOUT_MS = 20_000;
/** How long after its timeout a late RPC result is still undone; a wedged extension must not grow the map forever. */
const LATE_RPC_KEEP_MS = 60_000;
const CDP_ERROR_METHOD_NOT_FOUND = -32601;
const CDP_ERROR_SERVER = -32000;
/**
 * How long a new tab waits for the browser it belongs in (that of `nearTargetId` or of a tab the client drives) to
 * reconnect after its socket closed: the extension's longest reconnect backoff (10 s) plus its hello.
 */
const AFFINE_RECONNECT_WAIT_MS = 12_000;
/** Chrome's answer to a command in flight when it ends the debugger attachment. */
const DETACHED_COMMAND_ERROR = /Detached while handling command/;
/** How long such a failure waits for the extension to report the detach itself. */
const CHROME_DETACH_REPORT_MS = 1_000;
/** {@link RelayBridge.#rpc}'s failure when the extension sent no answer within the deadline. */
class RpcTimeoutError extends Error {}
const PAGE_BOUND_RPC_TIMEOUT_MS = BROWSER_PAGE_PROTOCOL_TIMEOUT_MS + 5_000;
/** A window a tab opens this long after omp's input reached it is still taken to be that input's doing. */
const POPUP_AFTER_INPUT_MS = 1_000;
/** How long the user's app is held in front after omp's input opened a window; Chrome activates within milliseconds. */
const KEEP_FRONT_MS = 500;
const WINDOW_OPENING_INPUT: Record<string, Record<string, true> | true> = {
	"Input.dispatchMouseEvent": { mousePressed: true, mouseReleased: true },
	"Input.emulateTouchFromMouseEvent": {
		mousePressed: true,
		mouseReleased: true,
	},
	"Input.dispatchKeyEvent": { keyDown: true, rawKeyDown: true },
	"Input.dispatchTouchEvent": { touchStart: true, touchEnd: true },
	"Input.synthesizeTapGesture": true,
};

function canOpenWindow(method: string, params: Record<string, unknown> | undefined): boolean {
	if (!Object.hasOwn(WINDOW_OPENING_INPUT, method)) return false;
	const types = WINDOW_OPENING_INPUT[method];
	const type = params?.type;
	return types === true || (typeof type === "string" && Object.hasOwn(types, type));
}

const OVERLAY_RPC_TIMEOUT_MS = 5_000;
const OVERLAY_HIDE_WAIT_MS = 300;
const OVERLAY_MOUSE_KINDS: Record<string, "move" | "press" | "release" | "wheel"> = {
	mouseMoved: "move",
	mousePressed: "press",
	mouseReleased: "release",
	mouseWheel: "wheel",
};
type OverlayButton = Extract<OverlayInput, { kind: "press" }>["button"];
const OVERLAY_BUTTONS: ReadonlySet<string> = new Set<OverlayButton>([
	"left",
	"middle",
	"right",
	"back",
	"forward",
	"none",
]);

function isOverlayButton(value: unknown): value is OverlayButton {
	return typeof value === "string" && OVERLAY_BUTTONS.has(value);
}

function overlayInputOf(method: string, params: Record<string, unknown> | undefined): OverlayInput | null {
	if (method === "Input.dispatchKeyEvent" || method === "Input.insertText") return { kind: "key" };
	if (method !== "Input.dispatchMouseEvent") return null;
	const type = params?.type;
	const kind = typeof type === "string" && Object.hasOwn(OVERLAY_MOUSE_KINDS, type) ? OVERLAY_MOUSE_KINDS[type] : null;
	const x = params?.x;
	const y = params?.y;
	if (!kind || typeof x !== "number" || typeof y !== "number") return null;
	if (x === CANCELLED_RELEASE_POINT && y === CANCELLED_RELEASE_POINT) return null;
	if (kind !== "press") return { kind, x, y };
	const button = isOverlayButton(params?.button) ? params.button : "none";
	const clickCount = typeof params?.clickCount === "number" ? params.clickCount : 1;
	return { kind, x, y, button, clickCount };
}

const PDF_DOWNLOAD_GRACE_MS = 1_500;
const HELD_TAB_EVENT_MS = 5 * 60_000;
const HELD_TAB_EVENTS = 50;

const DOWNLOADS_OUTDATED =
	"the omp relay extension in this browser predates download tracking; reinstall the relay extension and reload it in chrome://extensions";

function downloadElsewhereReason(owner: DownloadOwner, tabKey: string): string {
	switch (owner.kind) {
		case "tab":
			return "it started in another tab omp drives";
		case "ambiguous":
			return owner.tabKeys.includes(tabKey)
				? `it fits ${owner.tabKeys.length} tabs omp drives (this one included), so omp gave it to none`
				: `it fits ${owner.tabKeys.length} other tabs omp drives, so omp gave it to none`;
		case "none":
			return owner.reason;
	}
}

function isChildFrame(frame: unknown): boolean {
	return typeof frame === "object" && frame !== null && "parentId" in frame && typeof frame.parentId === "string";
}

async function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
	const elapsed = Promise.withResolvers<void>();
	const timer = setTimeout(elapsed.resolve, ms);
	try {
		await Promise.race([promise, elapsed.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** The app in front of the user, as `macOSFrontApp` reads it. */
export interface FrontApp {
	/** Puts the app back in front each time the app that took the front takes it again within `durationMs`. */
	keepInFront(durationMs: number): Promise<number>;
}

/**
 * Multiplexing CDP bridge between downstream puppeteer connections and the
 * relay extension. One instance per relay server; all state lives here so an
 * extension service-worker restart only has to re-handshake.
 */
export class RelayBridge {
	/** Tab registries keyed by `<instance code>:<chrome tabId>`; one namespace per browser instance. */
	#tabs = new Map<string, TabState>();
	#conns = new Map<number, CdpConnection>();
	#connSeq = 0;
	#sessionSeq = 0;
	#rpcSeq = 0;
	/** Connected extension browser instances, keyed by stable instance id. */
	#instances = new Map<string, ExtInstance>();
	#socketInstance = new Map<RelaySocket, string>();
	/** Chrome extension id each extension socket's upgrade named in its `Origin`. */
	#socketExtensionId = new Map<RelaySocket, string>();
	#updateExtension: RelayBridgeExtensionUpdater | null;
	#installedStamp: RelayBridgeInstalledStamp | null;
	#stampChecks = new Set<string>();
	#updateTried = new Map<string, Set<string>>();
	/** Instance whose hello ran last: answers browser-wide requests and owns created tabs. */
	#lastHelloInstance: string | null = null;
	#closeOnHello = new Map<string, string>();
	#pendingRpc = new Map<
		string,
		{
			resolve: (value: unknown) => void;
			reject: (err: Error) => void;
			timer: NodeJS.Timeout;
		}
	>();
	#lateRpc = new Map<string, { onResult: (result: unknown) => void; timer: NodeJS.Timeout }>();
	/** Real child session id → owning tab key, learned from `Target.attachedToTarget` events. */
	#realSessionTabs = new Map<string, string>();
	readonly #downloadOwners = new DownloadAttributor();
	readonly #downloadNames = new Map<string, string>();
	readonly #namingInstances = new Set<string>();
	readonly #tabsLetGo = new Map<string, number>();
	readonly #heldTabEvents = new Map<string, Array<{ method: string; params: Record<string, unknown>; at: number }>>();
	readonly #documentRequests = new Map<string, string>();
	readonly #tabPdfs = new Map<string, { url: string; shown: boolean }>();
	#log: (message: string, data?: Record<string, unknown>) => void;
	#group: { title: string; color: string } | null;
	#groupQueue: TabState[] = [];
	#groupDraining = false;
	#switchTransitions = new Map<string, Promise<void>>();
	#readFrontApp: (() => FrontApp | null) | undefined;
	#keepingFrontUntil = 0;

	constructor(
		opts: {
			log?: (message: string, data?: Record<string, unknown>) => void;
			/** Group tabs the agent actively drives under one per-window Chrome tab group. */
			group?: { title: string; color: string } | null;
			/** Enables extension self-update; absent, the relay never rewrites or reloads an extension. */
			updateExtension?: RelayBridgeExtensionUpdater;
			/** Enables reloading an extension into newer files written to its folder. */
			installedStamp?: RelayBridgeInstalledStamp;
		} = {},
	) {
		this.#log = opts.log ?? (() => {});
		this.#group = opts.group ?? null;
		this.#updateExtension = opts.updateExtension ?? null;
		this.#installedStamp = opts.installedStamp ?? null;
	}

	/** True once an extension has completed its hello handshake, and the relay is not rewriting its files. */
	get ready(): boolean {
		for (const inst of this.#instances.values()) {
			if (inst.socket && inst.info && !inst.updating) return true;
		}
		return false;
	}

	#lastHello(): ExtInstance | undefined {
		if (this.#lastHelloInstance) {
			const inst = this.#instances.get(this.#lastHelloInstance);
			if (inst?.socket) return inst;
		}
		for (const inst of this.#instances.values()) {
			if (inst.socket) return inst;
		}
		return undefined;
	}

	#affineInstance(conn: CdpConnection, nearTargetId: unknown): ExtInstance | undefined {
		const near = typeof nearTargetId === "string" ? parseTargetId(nearTargetId) : null;
		if (near) {
			const code = near.key.slice(0, near.key.indexOf(":"));
			const inst = [...this.#instances.values()].find(inst => inst.code === code);
			if (inst) return inst;
		}
		const own = [...conn.claims].map(key => this.#tabs.get(key)).find(tab => tab !== undefined);
		return own && this.#instances.get(own.instanceId);
	}

	async #awaitReconnect(inst: ExtInstance): Promise<void> {
		if (inst.socket || inst.goneSince === null) return;
		const left = inst.goneSince + AFFINE_RECONNECT_WAIT_MS - Date.now();
		if (left <= 0) return;
		inst.reconnected ??= Promise.withResolvers<void>();
		const timeout = Promise.withResolvers<void>();
		const timer = setTimeout(timeout.resolve, left);
		try {
			await Promise.race([inst.reconnected.promise, timeout.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	#instanceForNewTab(affine: ExtInstance | undefined): ExtInstance | undefined {
		if (affine?.socket) return affine;
		for (const tab of this.#tabs.values()) {
			if (!tab.active || tab.discarded || !this.#eligible(tab)) continue;
			const inst = this.#instances.get(tab.instanceId);
			if (inst?.socket) return inst;
		}
		return this.#lastHello();
	}

	/** Downstream CDP clients (browser sessions, puppeteer) connected right now. */
	get cdpClientCount(): number {
		return this.#conns.size;
	}

	/** Payload for `GET /json/version`. */
	versionInfo(wsUrl: string): Record<string, string | number> {
		const info = this.#lastHello()?.info;
		let hasCompatibleExtension = false;
		let oldestExtensionOmp: string | undefined;
		for (const instance of this.#instances.values()) {
			if (!instance.socket || instance.info?.discardedTabsProtocol !== DISCARDED_TABS_PROTOCOL_VERSION) continue;
			if (instance.updating) continue;
			hasCompatibleExtension = true;
			const ompVersion = instance.info.ompVersion ?? "";
			if (
				oldestExtensionOmp === undefined ||
				isOlderOmpVersion(ompVersion, oldestExtensionOmp) ||
				(oldestExtensionOmp !== "" && !isOmpVersion(oldestExtensionOmp))
			) {
				oldestExtensionOmp = ompVersion;
			}
		}
		const ua = info?.userAgent ?? "";
		return {
			Browser: info?.browserVersion ?? "Chrome/unknown",
			"Protocol-Version": "1.3",
			"User-Agent": ua,
			"V8-Version": "",
			"WebKit-Version": "",
			webSocketDebuggerUrl: wsUrl,
			ompRelayVersion: RELAY_VERSION,
			ompRelayDiscardedTabsProtocol: String(DISCARDED_TABS_PROTOCOL_VERSION),
			ompExtensionDiscardedTabsProtocol: String(hasCompatibleExtension ? DISCARDED_TABS_PROTOCOL_VERSION : 0),
			ompRelayCdpClients: this.#conns.size,
			ompExtensionVersion: oldestExtensionOmp ?? "",
		};
	}

	/** Payload for `GET /json/list` (debugging aid; per-target endpoints are not served). */
	listTargets(): Array<Record<string, string>> {
		const out: Array<Record<string, string>> = [];
		for (const tab of this.#tabs.values()) {
			if (!this.#eligible(tab)) continue;
			out.push({
				id: pageTargetIdFromKey(tab.tabKey),
				type: "page",
				title: tab.title,
				url: tab.url,
				active: String(tab.active),
				discarded: String(tab.discarded),
			});
		}
		return out;
	}

	// ---- extension lifecycle -------------------------------------------------

	#rejectPendingExtensionRpcs(instanceId: string, error: Error): void {
		const prefix = `${instanceId}:`;
		for (const [key, pending] of this.#pendingRpc) {
			if (!key.startsWith(prefix)) continue;
			clearTimeout(pending.timer);
			pending.reject(error);
			this.#pendingRpc.delete(key);
		}
	}

	extConnected(socket: RelaySocket, extensionId?: string): void {
		if (extensionId) this.#socketExtensionId.set(socket, extensionId);
		this.#log("extension socket connected");
	}

	extClosed(socket: RelaySocket): void {
		this.#socketExtensionId.delete(socket);
		const instanceId = this.#socketInstance.get(socket);
		if (instanceId === undefined) return;
		this.#socketInstance.delete(socket);
		const inst = this.#instances.get(instanceId);
		if (!inst || inst.socket !== socket) return;
		inst.socket = null;
		inst.goneSince = Date.now();
		inst.updating = false;
		inst.busy = false;
		this.#rejectPendingExtensionRpcs(instanceId, new Error("relay extension disconnected"));
		for (const tab of this.#tabs.values()) {
			if (tab.instanceId !== instanceId) continue;
			tab.attached = false;
			tab.attaching = null;
			this.#resetRuntime(tab);
			tab.grouped = false;
			tab.grouping = false;
			tab.ompGroupId = undefined;
			tab.overlayMounted = false;
			tab.screencasts.clear();
		}
		this.#groupQueue = this.#groupQueue.filter(tab => tab.instanceId !== instanceId);
	}

	extMessage(socket: RelaySocket, raw: string): void {
		let msg: ExtToRelayMessage;
		try {
			msg = JSON.parse(raw) as ExtToRelayMessage;
		} catch {
			this.#log("dropping malformed extension message");
			return;
		}
		if (msg.t === "hello") {
			this.#onHello(socket, msg);
			return;
		}
		const instanceId = this.#socketInstance.get(socket);
		if (instanceId === undefined) return;
		const inst = this.#instances.get(instanceId);
		if (!inst || inst.socket !== socket) return;
		switch (msg.t) {
			case "rpcResult": {
				const key = `${instanceId}:${msg.id}`;
				const pending = this.#pendingRpc.get(key);
				if (!pending) {
					const late = this.#lateRpc.get(key);
					if (!late) return;
					this.#lateRpc.delete(key);
					clearTimeout(late.timer);
					if (msg.ok) late.onResult(msg.result);
					if (this.#conns.size === 0) void this.#updateIdleExtensions();
					return;
				}
				this.#pendingRpc.delete(key);
				clearTimeout(pending.timer);
				if (msg.ok) pending.resolve(msg.result);
				else pending.reject(new Error(msg.error ?? "extension rpc failed"));
				return;
			}
			case "cdpEvent":
				this.#onCdpEvent(tabKeyOf(inst.code, msg.tabId), msg.sessionId, msg.method, msg.params);
				return;
			case "detached":
				this.#onTabDetached(
					tabKeyOf(inst.code, msg.tabId),
					msg.reason,
					msg.relayInitiated === true,
					typeof msg.url === "string" ? msg.url : undefined,
				);
				return;
			case "framesHidden":
				this.#onFramesHidden(tabKeyOf(inst.code, msg.tabId), msg.frames);
				return;
			case "tabCreated":
				this.#onTabUpsert(msg.tab, instanceId);
				return;
			case "tabUpdated":
				this.#onTabUpsert(msg.tab, instanceId);
				return;
			case "tabRemoved":
				this.#onTabRemoved(tabKeyOf(inst.code, msg.tabId));
				return;
			case "download":
				this.#onDownload(inst, msg.download, msg.tabId);
				return;
			case "busy": {
				const wasBusy = inst.busy;
				inst.busy = msg.busy === true;
				if (wasBusy && !inst.busy && this.#conns.size === 0) void this.#updateIdleExtensions();
				return;
			}
		}
	}

	#onHello(socket: RelaySocket, msg: Extract<ExtToRelayMessage, { t: "hello" }>): void {
		const instanceId = typeof msg.instanceId === "string" && msg.instanceId.length > 0 ? msg.instanceId : "anon";
		const code = instanceCode(instanceId, typeof msg.browserSession === "string" ? msg.browserSession : "");
		let inst = this.#instances.get(instanceId);
		if (!inst) {
			inst = {
				instanceId,
				code,
				socket: null,
				info: null,
				goneSince: null,
				reconnected: null,
				extensionId: null,
				updating: false,
				busy: false,
			};
			this.#instances.set(instanceId, inst);
		} else if (inst.socket && inst.socket !== socket) {
			for (const tab of this.#tabs.values()) {
				if (tab.instanceId === instanceId) this.#resetRuntime(tab);
			}
			this.#rejectPendingExtensionRpcs(instanceId, new ExtensionReplacedError());
			this.#socketInstance.delete(inst.socket);
			inst.socket.close();
		}
		if (inst.code !== code) {
			for (const [key, tab] of this.#tabs) {
				if (tab.instanceId === instanceId) this.#onTabRemoved(key);
			}
			for (const key of this.#closeOnHello.keys()) {
				if (key.startsWith(`${inst.code}:`)) this.#closeOnHello.delete(key);
			}
			inst.code = code;
		}
		inst.socket = socket;
		inst.goneSince = null;
		inst.reconnected?.resolve();
		inst.reconnected = null;
		this.#socketInstance.set(socket, instanceId);
		inst.extensionId = this.#socketExtensionId.get(socket) ?? null;
		inst.updating = false;
		inst.busy = false;
		inst.info = {
			userAgent: msg.userAgent,
			browserVersion: msg.browserVersion,
			discardedTabsProtocol: msg.discardedTabsProtocol,
			ompVersion: typeof msg.ompVersion === "string" ? msg.ompVersion : undefined,
			ompBuild: typeof msg.ompBuild === "string" ? msg.ompBuild : undefined,
			reloadProtocol: msg.reloadProtocol,
			downloadsProtocol: msg.downloadsProtocol,
			overlayProtocol: msg.overlayProtocol,
			panelProtocol: msg.panelProtocol,
		};
		this.#lastHelloInstance = instanceId;
		const seen = new Set<number>();
		const attachedNow = new Set(msg.attachedTabIds);
		const known = new Set<string>();
		for (const tab of this.#tabs.values()) if (tab.instanceId === instanceId) known.add(tab.tabKey);
		for (const snap of msg.tabs) {
			seen.add(snap.tabId);
			this.#onTabUpsert(snap, instanceId, { silent: true });
		}
		for (const [key, tab] of this.#tabs) {
			if (tab.instanceId !== instanceId || seen.has(tab.tabId)) continue;
			this.#onTabRemoved(key);
		}
		for (const [key, url] of this.#closeOnHello) {
			if (!key.startsWith(`${inst.code}:`)) continue;
			this.#closeOnHello.delete(key);
			const closed = this.#tabs.get(key);
			if (closed?.url === url) void this.#closeTab(key, closed.tabId, inst).catch(() => undefined);
		}
		for (const tab of this.#tabs.values()) {
			if (tab.instanceId !== instanceId) continue;
			const wasAttached = tab.attached;
			tab.attached = attachedNow.has(tab.tabId);
			tab.attaching = null;
			tab.cancelAttach = null;
			tab.attachCancelled = false;
			tab.overlayMounted = false;
			if (!tab.attached) this.#forgetChildren(tab);
			if (tab.discarded) {
				this.#retractTab(tab);
				this.#detachIfUnheld(tab.tabKey);
				continue;
			}
			if (!known.has(tab.tabKey)) for (const method of TAB_WIDE_SWITCHES) tab.unsettledSwitches.add(method);
			const unsettled = [...tab.unsettledSwitches];
			tab.unsettledSwitches.clear();
			if (tab.attached) {
				for (const method of unsettled)
					this.#sendSwitch(tab.tabKey, method, this.#switchWanted(tab.tabKey, method));
			}
			if (wasAttached && !tab.attached && this.#sessionHolders(tab.tabKey).length > 0) {
				void this.#ensureAttached(tab).then(ok => {
					if (!ok) this.#onTabDetached(tab.tabKey, "reattach_failed", false);
					else {
						for (const method of TAB_WIDE_SWITCHES) {
							if (this.#switchWanted(tab.tabKey, method)) this.#sendSwitch(tab.tabKey, method, true);
						}
					}
				});
			}
			if (!tab.announced && this.#eligible(tab)) this.#announceTab(tab);
			if (this.#claimed(tab.tabKey)) this.#mountOverlay(tab);
		}
		this.#syncGrouping();
		this.#log("extension connected", {
			instanceId,
			tabs: msg.tabs.length,
			version: msg.browserVersion,
			omp: inst.info.ompVersion,
		});
		this.#maybeUpdateExtension(inst);
	}

	// ---- extension self-update ------------------------------------------------

	#outdatedReloadable(inst: ExtInstance): string | null {
		const ompVersion = inst.info?.ompVersion ?? "";
		if (inst.info?.reloadProtocol !== EXTENSION_RELOAD_PROTOCOL_VERSION || !inst.extensionId) return null;
		if (!isOmpVersion(ompVersion) || !isOlderOmpVersion(ompVersion, RELAY_VERSION)) return null;
		return this.#updateTried.get(inst.instanceId)?.has(ompVersion) ? null : ompVersion;
	}

	#reloadBlocker(inst: ExtInstance): string | null {
		if (!inst.socket) return "disconnected";
		if (inst.busy) return "extension busy";
		if (this.#conns.size > 0) return "CDP clients connected";
		for (const tab of this.#tabs.values()) {
			if (tab.instanceId === inst.instanceId && (tab.attached || tab.attaching || tab.detaching)) {
				return "tabs attached";
			}
		}
		for (const key of [...this.#pendingRpc.keys(), ...this.#lateRpc.keys()]) {
			if (key.startsWith(`${inst.instanceId}:`)) return "extension calls pending";
		}
		for (const key of this.#closeOnHello.keys()) {
			if (key.startsWith(`${inst.code}:`)) return "tab closes queued";
		}
		return null;
	}

	recheckExtensions(): void {
		for (const inst of this.#instances.values()) this.#maybeUpdateExtension(inst);
	}

	#maybeUpdateExtension(inst: ExtInstance): void {
		const updateExtension = this.#updateExtension;
		if (inst.updating) return;
		const from = updateExtension ? this.#outdatedReloadable(inst) : null;
		if (!updateExtension || from === null) {
			this.#maybeReloadIntoInstalled(inst);
			return;
		}
		const busy = this.#reloadBlocker(inst);
		if (busy !== null) {
			this.#log("extension update deferred", { instanceId: inst.instanceId, from, reason: busy });
			return;
		}
		const socket = inst.socket!;
		inst.updating = true;
		void updateExtension(inst.extensionId!)
			.catch(err => {
				this.#log("extension update failed", { error: err instanceof Error ? err.message : String(err) });
				return false;
			})
			.then(updated => {
				if (inst.socket !== socket || !inst.updating) return;
				const busy = updated ? this.#reloadBlocker(inst) : "files not rewritten";
				if (busy !== null) {
					inst.updating = false;
					this.#log("extension update stopped", { instanceId: inst.instanceId, from, reason: busy });
					return;
				}
				this.#reload(inst, socket, from, RELAY_VERSION);
			});
	}

	#maybeReloadIntoInstalled(inst: ExtInstance): void {
		const lookup = this.#installedStamp;
		const { info, socket, extensionId, instanceId } = inst;
		if (!lookup || !info || !socket || !extensionId || this.#stampChecks.has(instanceId)) return;
		if (info.reloadProtocol !== EXTENSION_RELOAD_PROTOCOL_VERSION) return;
		const running = `${info.ompVersion ?? "unstamped"}+${info.ompBuild ?? "unbuilt"}`;
		if (this.#updateTried.get(instanceId)?.has(running) || this.#reloadBlocker(inst) !== null) return;
		this.#stampChecks.add(instanceId);
		void lookup(extensionId)
			.catch(err => {
				this.#log("installed extension lookup failed", {
					error: err instanceof Error ? err.message : String(err),
				});
				return null;
			})
			.then(installed => {
				this.#stampChecks.delete(instanceId);
				if (!installed || inst.socket !== socket || inst.updating) return;
				if (installed.ompVersion === info.ompVersion && installed.ompBuild === (info.ompBuild ?? null)) return;
				const busy = this.#reloadBlocker(inst);
				if (busy !== null) {
					this.#log("extension reload deferred", { instanceId, from: running, reason: busy });
					return;
				}
				this.#reload(inst, socket, running, `${installed.ompVersion}+${installed.ompBuild ?? "unbuilt"}`);
			});
	}

	#reload(inst: ExtInstance, socket: RelaySocket, from: string, to: string): void {
		const tried = this.#updateTried.get(inst.instanceId) ?? new Set<string>();
		tried.add(from);
		this.#updateTried.set(inst.instanceId, tried);
		socket.send(JSON.stringify({ t: "reload" } satisfies RelayToExtMessage));
		this.#log("extension reloading into update", { instanceId: inst.instanceId, from, to });
		socket.close();
		this.extClosed(socket);
	}

	async #updateIdleExtensions(): Promise<void> {
		const awaited = new Set<Promise<unknown>>();
		for (;;) {
			const busy = Array.from(this.#tabs.values(), tab => tab.attaching ?? tab.detaching).filter(
				(p): p is Promise<boolean> | Promise<void> => p !== null && !awaited.has(p),
			);
			if (busy.length === 0) break;
			for (const p of busy) awaited.add(p);
			await Promise.all(busy);
		}
		if (this.#conns.size > 0) return;
		for (const inst of this.#instances.values()) this.#maybeUpdateExtension(inst);
	}

	// ---- downstream (puppeteer) lifecycle -------------------------------------

	cdpConnected(socket: RelaySocket, claim?: string): number {
		const conn = new CdpConnection(++this.#connSeq, socket);
		this.#conns.set(conn.id, conn);
		this.#log("cdp client connected", { conn: conn.id });
		const parsed = claim ? parseTargetId(claim) : null;
		const tab = parsed ? this.#tabs.get(parsed.key) : undefined;
		if (tab) {
			const pageRefusal = tab.refusal !== undefined && tab.refusalByPage;
			if (pageRefusal) tab.refusal = undefined;
			this.#claimTab(conn, tab.tabKey);
			if (pageRefusal && !tab.announced && this.#eligible(tab) && !tab.discarded) this.#announceTab(tab);
		}
		return conn.id;
	}

	cdpClosed(connId: number): void {
		const conn = this.#conns.get(connId);
		if (!conn) return;
		this.#conns.delete(connId);
		this.#downloadOwners.release(connId);
		const letGoAt = Date.now();
		for (const tabKey of new Set([...conn.claims, ...[...conn.sessions.values()].map(ref => ref.tabKey)])) {
			if (this.#tabDrivers(tabKey).length === 0) this.#tabsLetGo.set(tabKey, letGoAt);
		}
		const touched = new Set<string>();
		for (const ref of conn.sessions.values()) touched.add(ref.tabKey);
		const departed = [...conn.sessions.values()];
		conn.sessions.clear();
		const armedTabs = new Set<string>();
		for (const ref of departed) {
			this.#releaseSwitches(ref);
			if (ref.autoAttach) armedTabs.add(ref.tabKey);
		}
		for (const tabKey of armedTabs) this.#releaseAutoAttach(tabKey);
		for (const tabId of conn.claims) {
			const tab = this.#tabs.get(tabId);
			if (tab) this.#syncTabGrouping(tab);
			if (tab && !this.#claimed(tab.tabKey)) this.#unmountOverlay(tab);
		}
		conn.claims.clear();
		for (const tab of this.#tabs.values()) this.#endScreencasts(tab, key => key.startsWith(`${conn.id} `));
		for (const tabKey of touched) this.#detachIfUnheld(tabKey);
		this.#log("cdp client closed", { conn: connId });
		if (this.#conns.size === 0) void this.#updateIdleExtensions();
	}

	cdpMessage(connId: number, raw: string): void {
		const conn = this.#conns.get(connId);
		if (!conn) return;
		let msg: CdpCommand;
		try {
			msg = JSON.parse(raw) as CdpCommand;
		} catch {
			return;
		}
		if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
		void this.#handleCdpCommand(conn, msg).catch(err => {
			this.#replyError(conn, msg, err instanceof Error ? err.message : String(err));
		});
	}

	// ---- command routing -------------------------------------------------------

	async #handleCdpCommand(conn: CdpConnection, msg: CdpCommand): Promise<void> {
		const sessionId = msg.sessionId;
		if (!sessionId) {
			await this.#handleBrowserCommand(conn, msg);
			return;
		}
		const ref = conn.sessions.get(sessionId);
		if (ref?.kind === "tab") {
			this.#handleTabSessionCommand(conn, msg, ref);
			return;
		}
		if (ref?.kind === "page") {
			await this.#handlePageSessionCommand(conn, msg, sessionId, ref);
			return;
		}
		const realTabKey = this.#realSessionTabs.get(sessionId);
		if (realTabKey !== undefined && conn.childParents.has(sessionId)) {
			const announce =
				msg.method === "Target.setAutoAttach" && msg.params?.autoAttach === true
					? () => this.#announceChildren(conn, realTabKey, sessionId, sessionId)
					: undefined;
			await this.#forwardToTab(conn, msg, realTabKey, sessionId, announce);
			return;
		}
		this.#replyError(conn, msg, `Unknown session id ${sessionId}`);
	}

	async #handlePageSessionCommand(
		conn: CdpConnection,
		msg: CdpCommand,
		sessionId: string,
		ref: SessionRef,
	): Promise<void> {
		if (msg.method === "Runtime.disable") {
			ref.runtimeState = "disabled";
			ref.runtimeEpoch++;
			ref.runtimeContexts.clear();
			ref.runtimeEnabling = null;
			this.#reply(conn, msg, {});
			return;
		}
		if (msg.method !== "Runtime.enable") {
			if (msg.method === "Target.setAutoAttach") {
				await this.#serializeSwitches(ref.tabKey, "Target.setAutoAttach", async () => {
					if (conn.sessions.get(sessionId) !== ref) {
						this.#replyError(conn, msg, `Unknown session id ${sessionId}`);
						return;
					}
					const previous = ref.autoAttach;
					ref.autoAttach = msg.params?.autoAttach === true;
					const announce = () => {
						const parent = conn.childTargetSessionForTab(ref.tabKey);
						if (parent) this.#announceChildren(conn, ref.tabKey, undefined, parent);
					};
					if (!ref.autoAttach && this.#autoAttaches(ref.tabKey)) {
						this.#reply(conn, msg, {});
					} else if (
						!(await this.#forwardToTab(conn, msg, ref.tabKey, undefined, ref.autoAttach ? announce : undefined))
					) {
						ref.autoAttach = previous;
						if (previous && conn.sessions.get(sessionId) !== ref) this.#releaseAutoAttach(ref.tabKey);
						return;
					}
					const tab = this.#tabs.get(ref.tabKey);
					if (tab && !conn.childTargetSessionForTab(ref.tabKey)) this.#forgetConnectionChildren(conn, tab, true);
				});
				return;
			}
			if (isTabWideSwitch(msg.method)) {
				const method = msg.method;
				await this.#serializeSwitches(ref.tabKey, method, async () => {
					const previous = ref.switches.has(method);
					if (msg.params?.enabled === true) ref.switches.add(method);
					else ref.switches.delete(method);
					const params = {
						...msg.params,
						enabled: this.#switchWanted(ref.tabKey, method),
					};
					if (!(await this.#forwardToTab(conn, { ...msg, params }, ref.tabKey, undefined))) {
						if (previous) ref.switches.add(method);
						else ref.switches.delete(method);
						this.#tabs.get(ref.tabKey)?.unsettledSwitches.add(method);
					}
				});
				return;
			}
			await this.#forwardToTab(conn, msg, ref.tabKey, undefined);
			return;
		}
		if (ref.runtimeEnabling) {
			await this.#awaitEnable(conn, msg, ref.runtimeEnabling);
			return;
		}
		if (ref.runtimeState === "enabled") {
			this.#reply(conn, msg, {});
			return;
		}
		const enabling = this.#enableSessionRuntime(conn, sessionId, ref);
		ref.runtimeEnabling = enabling;
		try {
			await this.#awaitEnable(conn, msg, enabling);
		} finally {
			if (ref.runtimeEnabling === enabling) ref.runtimeEnabling = null;
		}
	}

	async #awaitEnable(conn: CdpConnection, msg: CdpCommand, enabling: Promise<void>): Promise<void> {
		try {
			await enabling;
			this.#reply(conn, msg, {});
		} catch (err) {
			this.#replyError(conn, msg, err instanceof Error ? err.message : String(err));
		}
	}

	async #enableSessionRuntime(conn: CdpConnection, sessionId: string, ref: SessionRef): Promise<void> {
		const prev = ref.runtimeState;
		const epoch = ++ref.runtimeEpoch;
		ref.runtimeState = "enabled";
		const tab = this.#tabs.get(ref.tabKey);
		if (!tab) {
			ref.runtimeState = prev;
			throw new Error(`No tab ${ref.tabKey}`);
		}
		try {
			await this.#ensureRuntimeEnabled(tab);
			if (conn.sessions.get(sessionId) === ref && ref.runtimeEpoch === epoch && ref.runtimeState === "enabled") {
				this.#replayRuntimeContexts(conn, sessionId, ref, tab);
			}
		} catch (err) {
			if (ref.runtimeEpoch === epoch) {
				ref.runtimeState = prev;
				ref.runtimeContexts.clear();
			}
			throw err;
		}
	}

	async #ensureRuntimeEnabled(tab: TabState): Promise<void> {
		if (tab.rootRuntimeEnabled) return;
		if (tab.rootRuntimeEnabling) return await tab.rootRuntimeEnabling;

		const enabling = this.#cycleRuntime(tab);
		tab.rootRuntimeEnabling = enabling;
		const generation = tab.runtimeGeneration;
		try {
			await enabling;
			if (tab.runtimeGeneration === generation) tab.rootRuntimeEnabled = true;
		} finally {
			if (tab.rootRuntimeEnabling === enabling) tab.rootRuntimeEnabling = null;
		}
	}

	async #cycleRuntime(tab: TabState): Promise<void> {
		const inst = this.#instanceFor(tab);
		await this.#send(tab, inst, "Runtime.disable");
		await this.#send(tab, inst, "Runtime.enable");
	}

	async #send(
		tab: TabState,
		inst: ExtInstance,
		method: string,
		params?: Record<string, unknown>,
		sessionId?: string,
	): Promise<unknown> {
		const pageBound =
			params?.awaitPromise === true || method === "Runtime.awaitPromise" || method === "Page.navigate";
		const timeoutMs = pageBound ? PAGE_BOUND_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS;
		try {
			return await this.#rpc({ op: "send", tabId: tab.tabId, sessionId, method, params }, inst, timeoutMs);
		} catch (err) {
			if (!(err instanceof RpcTimeoutError)) throw err;
			throw new Error(`${method} on tab ${tab.tabId}: Chrome sent no answer within ${timeoutMs}ms`, { cause: err });
		}
	}

	#replayRuntimeContexts(conn: CdpConnection, sessionId: string, ref: SessionRef, tab: TabState): void {
		for (const [contextId, params] of tab.runtimeContexts) {
			if (ref.runtimeContexts.has(contextId)) continue;
			ref.runtimeContexts.add(contextId);
			conn.socket.send(
				JSON.stringify({
					sessionId,
					method: "Runtime.executionContextCreated",
					params,
				}),
			);
		}
	}

	#announceChildren(conn: CdpConnection, tabKey: string, parent: string | undefined, sessionId: string): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		for (const [child, known] of tab.realSessions) {
			if (known.parent !== parent || conn.childParents.has(child)) continue;
			conn.childParents.set(child, sessionId);
			conn.socket.send(
				JSON.stringify({
					sessionId,
					method: "Target.attachedToTarget",
					params: known.event,
				}),
			);
		}
	}

	async #forwardToTab(
		conn: CdpConnection,
		msg: CdpCommand,
		tabKey: string,
		realSessionId: string | undefined,
		beforeReply?: () => void,
	): Promise<boolean> {
		if (msg.method === "Browser.close") {
			this.#reply(conn, msg, {});
			return true;
		}
		if (msg.method === "OMP.claimTarget") {
			this.#claimTab(conn, tabKey);
			this.#reply(conn, msg, {});
			return true;
		}
		if (msg.method === "OMP.takeHiddenFrames") {
			this.#reply(conn, msg, {
				frames: this.#tabs.get(tabKey)?.hiddenFrames.splice(0) ?? [],
			});
			return true;
		}
		const tab = this.#tabs.get(tabKey);
		if (!tab) {
			this.#replyError(conn, msg, `No tab with key ${tabKey}`);
			return false;
		}
		const inst = this.#instances.get(tab.instanceId);
		if (!inst || !inst.socket) {
			this.#replyError(conn, msg, "relay extension is not connected");
			return false;
		}
		if (
			msg.method === "Target.createTarget" ||
			msg.method === "Target.closeTarget" ||
			msg.method === "Target.activateTarget"
		) {
			await this.#handleBrowserCommand(conn, msg, tab);
			return true;
		}
		if (this.#readFrontApp && canOpenWindow(msg.method, msg.params)) {
			tab.frontAtInput = Date.now() < this.#keepingFrontUntil ? null : this.#readFrontAtInput(this.#readFrontApp);
		}
		try {
			const result = await this.#sendAroundOverlay(conn, msg, tab, inst, realSessionId);
			const response = (result as Record<string, unknown> | undefined) ?? {};
			if (msg.method === "Target.attachToTarget" && msg.sessionId && typeof response.sessionId === "string") {
				conn.childParents.set(response.sessionId, msg.sessionId);
				conn.explicitChildren.add(response.sessionId);
			}
			beforeReply?.();
			this.#reply(conn, msg, response);
			if (realSessionId === undefined && tab.overlayMounted && conn.claims.has(tabKey)) {
				const input = overlayInputOf(msg.method, msg.params);
				if (input)
					inst.socket?.send(
						JSON.stringify({
							t: "input",
							tabId: tab.tabId,
							input,
						} satisfies RelayToExtMessage),
					);
			}
			return true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (realSessionId === undefined && tab.attached && DETACHED_COMMAND_ERROR.test(message)) {
				await Promise.race([tab.chromeDetach.promise, Bun.sleep(CHROME_DETACH_REPORT_MS)]);
			}
			this.#replyError(conn, msg, message);
			return false;
		}
	}

	async #sendAroundOverlay(
		conn: CdpConnection,
		msg: CdpCommand,
		tab: TabState,
		inst: ExtInstance,
		realSessionId: string | undefined,
	): Promise<unknown> {
		const send = () => this.#send(tab, inst, msg.method, msg.params, realSessionId);
		const screencast = `${conn.id} ${msg.sessionId}`;
		switch (msg.method) {
			case "Page.captureScreenshot":
				return await this.#whileOverlayHidden(tab, send);
			case "Page.startScreencast":
				return await this.#whileOverlayHidden(tab, async () => {
					const result = await send();
					if (tab.overlayMounted) tab.screencasts.add(screencast);
					return result;
				});
			case "Page.stopScreencast":
				try {
					return await send();
				} finally {
					this.#endScreencasts(tab, key => key === screencast);
				}
			default:
				return await send();
		}
	}

	keepFrontAppWith(read: () => FrontApp | null): void {
		this.#readFrontApp = read;
	}

	#readFrontAtInput(read: () => FrontApp | null): { app: FrontApp; at: number } | null {
		try {
			const app = read();
			return app && { app, at: Date.now() };
		} catch (err) {
			this.#readFrontApp = undefined;
			this.#log("could not read the app in front; not holding it in front", {
				error: err instanceof Error ? err.message : String(err),
			});
			return null;
		}
	}

	#keepFrontApp(tab: TabState): void {
		const front = tab.frontAtInput;
		tab.frontAtInput = null;
		if (!front || Date.now() < this.#keepingFrontUntil || Date.now() - front.at > POPUP_AFTER_INPUT_MS) return;
		const until = Date.now() + KEEP_FRONT_MS;
		this.#keepingFrontUntil = until;
		front.app.keepInFront(KEEP_FRONT_MS).then(
			times => {
				if (times > 0) this.#log("put the user's app back in front", { times });
				if (this.#keepingFrontUntil === until) this.#keepingFrontUntil = 0;
			},
			err => {
				this.#log("could not keep the user's app in front", {
					error: err instanceof Error ? err.message : String(err),
				});
			},
		);
	}

	#claimTab(conn: CdpConnection, tabKey: string): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		if (!conn.claims.has(tabKey)) {
			conn.claims.add(tabKey);
			this.#log("tab claimed", { conn: conn.id, tabKey });
		}
		this.#syncTabGrouping(tab);
		if (!tab.overlayMounted) this.#mountOverlay(tab);
	}

	// ---- page overlay ----------------------------------------------------------

	#mountOverlay(tab: TabState): void {
		if (this.#instances.get(tab.instanceId)?.info?.overlayProtocol !== OVERLAY_PROTOCOL_VERSION) return;
		tab.overlayMounted = true;
		void this.#overlayRpc(tab, "mount");
		if (tab.overlayCaptures > 0 || tab.screencasts.size > 0) tab.overlayHidden = this.#overlayRpc(tab, "hide");
	}

	#unmountOverlay(tab: TabState): void {
		if (!tab.overlayMounted) return;
		tab.overlayMounted = false;
		tab.screencasts.clear();
		void this.#overlayRpc(tab, "unmount");
	}

	async #whileOverlayHidden<T>(tab: TabState, capture: () => Promise<T>): Promise<T> {
		if (!tab.overlayMounted) return await capture();
		if (tab.overlayCaptures++ === 0 && tab.screencasts.size === 0) tab.overlayHidden = this.#overlayRpc(tab, "hide");
		try {
			await settledWithin(tab.overlayHidden, OVERLAY_HIDE_WAIT_MS);
			return await capture();
		} finally {
			tab.overlayCaptures--;
			this.#showOverlayIfUncaptured(tab);
		}
	}

	#endScreencasts(tab: TabState, ended: (key: string) => boolean): void {
		let any = false;
		for (const key of tab.screencasts) {
			if (!ended(key)) continue;
			tab.screencasts.delete(key);
			any = true;
		}
		if (any) this.#showOverlayIfUncaptured(tab);
	}

	#showOverlayIfUncaptured(tab: TabState): void {
		if (tab.overlayMounted && tab.overlayCaptures === 0 && tab.screencasts.size === 0) {
			void this.#overlayRpc(tab, "show");
		}
	}

	#overlayRpc(tab: TabState, action: OverlayAction): Promise<void> {
		const run = async () => {
			const inst = this.#instances.get(tab.instanceId);
			if (!inst?.socket || inst.info?.overlayProtocol !== OVERLAY_PROTOCOL_VERSION) return;
			await this.#rpc({ op: "overlay", tabId: tab.tabId, action }, inst, OVERLAY_RPC_TIMEOUT_MS);
		};
		const done = tab.overlayQueue.then(run).catch(err => {
			this.#log("overlay rpc failed", {
				tabKey: tab.tabKey,
				action,
				error: err instanceof Error ? err.message : String(err),
			});
		});
		tab.overlayQueue = done;
		return done;
	}

	#claimed(tabKey: string): boolean {
		for (const conn of this.#conns.values()) {
			if (conn.claims.has(tabKey)) return true;
		}
		return false;
	}

	#handleTabSessionCommand(conn: CdpConnection, msg: CdpCommand, ref: SessionRef): void {
		switch (msg.method) {
			case "Target.setAutoAttach": {
				const tab = this.#tabs.get(ref.tabKey);
				if (!tab) {
					this.#replyError(conn, msg, `Tab ${ref.tabKey} is gone`);
					return;
				}
				const pageSession = this.#mintSession(conn, "page", tab);
				this.#emit(
					conn,
					"Target.attachedToTarget",
					{
						sessionId: pageSession,
						targetInfo: this.#pageInfo(tab, true),
						waitingForDebugger: false,
					},
					msg.sessionId,
				);
				this.#reply(conn, msg, {});
				return;
			}
			case "Runtime.runIfWaitingForDebugger":
				this.#reply(conn, msg, {});
				return;
			case "Target.detachFromTarget": {
				const child = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : undefined;
				if (child) this.#releaseSession(conn, child, msg.sessionId);
				this.#reply(conn, msg, {});
				return;
			}
			default:
				this.#replyError(conn, msg, `'${msg.method}' is not supported on a tab target`, CDP_ERROR_METHOD_NOT_FOUND);
		}
	}

	async #handleBrowserCommand(conn: CdpConnection, msg: CdpCommand, near?: TabState): Promise<void> {
		switch (msg.method) {
			case "Browser.getVersion": {
				this.#reply(conn, msg, {
					protocolVersion: "1.3",
					product: this.#lastHello()?.info?.browserVersion ?? "Chrome/unknown",
					revision: "",
					userAgent: this.#lastHello()?.info?.userAgent ?? "",
					jsVersion: "",
				});
				return;
			}
			case "Target.getBrowserContexts":
				this.#reply(conn, msg, { browserContextIds: [] });
				return;
			case "Target.getTargets": {
				const targetInfos: TargetInfo[] = [];
				for (const tab of this.#tabs.values()) {
					if (this.#eligible(tab)) targetInfos.push(this.#pageInfo(tab, tab.attached));
				}
				this.#reply(conn, msg, { targetInfos });
				return;
			}
			case "Target.setDiscoverTargets": {
				conn.discover = true;
				for (const tab of this.#tabs.values()) {
					if (!this.#eligible(tab)) continue;
					tab.announced = true;
					this.#emit(conn, "Target.targetCreated", {
						targetInfo: this.#tabInfo(tab, tab.attached),
					});
					this.#emit(conn, "Target.targetCreated", {
						targetInfo: this.#pageInfo(tab, tab.attached),
					});
				}
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.setAutoAttach": {
				conn.autoAttach = true;
				const tabs = [...this.#tabs.values()].filter(tab => this.#eligible(tab) && !tab.discarded);
				await Promise.all(tabs.map(tab => this.#ensureAttached(tab, { retryAfterDiscard: true })));
				for (const tab of tabs) {
					if (!tab.attached || tab.discarded || !this.#eligible(tab)) {
						this.#retractTab(tab);
						this.#detachIfUnheld(tab.tabKey);
						continue;
					}
					this.#emitTabAttached(conn, tab);
				}
				for (const tab of this.#tabs.values()) {
					if (tab.announced && tab.discarded && this.#eligible(tab)) {
						this.#retractTab(tab);
						this.#detachIfUnheld(tab.tabKey);
					}
				}
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.attachToTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const tab = parsed ? this.#tabs.get(parsed.key) : undefined;
				if (!parsed || !tab) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				if (tab.discarded) {
					this.#replyError(conn, msg, `Cannot attach to discarded tab ${tab.tabKey}`);
					return;
				}
				if (!(await this.#ensureAttached(tab))) {
					const reason = tab.refusal ? `: ${tab.refusal}` : "";
					this.#replyError(conn, msg, `Cannot attach to tab ${tab.tabKey} (${tab.url})${reason}`);
					return;
				}
				const sessionId = this.#mintSession(conn, parsed.kind, tab);
				const info = parsed.kind === "tab" ? this.#tabInfo(tab, true) : this.#pageInfo(tab, true);
				this.#emit(conn, "Target.attachedToTarget", {
					sessionId,
					targetInfo: info,
					waitingForDebugger: false,
				});
				this.#reply(conn, msg, { sessionId });
				return;
			}
			case "Target.detachFromTarget": {
				const sessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : undefined;
				if (sessionId) this.#releaseSession(conn, sessionId, undefined);
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.createTarget": {
				const url =
					typeof msg.params?.url === "string" && msg.params.url.length > 0 ? msg.params.url : "about:blank";
				const affine = near ? undefined : this.#affineInstance(conn, msg.params?.nearTargetId);
				if (affine && !affine.socket) {
					await this.#awaitReconnect(affine);
					if (this.#conns.get(conn.id) !== conn) return;
				}
				const inst = near ? this.#instances.get(near.instanceId) : this.#instanceForNewTab(affine);
				if (!inst || !inst.socket) {
					this.#replyError(conn, msg, "relay extension is not connected");
					return;
				}
				const active = msg.params?.background === true ? false : undefined;
				const result = (await this.#rpc({ op: "createTab", url, active }, inst, RPC_TIMEOUT_MS, late => {
					const tabId = (late as { tab: TabSnapshot }).tab.tabId;
					this.#closeTab(tabKeyOf(inst.code, tabId), tabId, inst).catch(err => {
						this.#log("late relay tab close waits for the next hello", {
							tabId,
							error: err instanceof Error ? err.message : String(err),
						});
					});
				})) as { tab: TabSnapshot };
				this.#onTabUpsert(result.tab, inst.instanceId);
				if (this.#conns.get(conn.id) !== conn) {
					await this.#closeTab(tabKeyOf(inst.code, result.tab.tabId), result.tab.tabId, inst);
					return;
				}
				const createdKey = tabKeyOf(inst.code, result.tab.tabId);
				this.#claimTab(conn, createdKey);
				const created = this.#tabs.get(createdKey);
				if (conn.autoAttach && created && !(await this.#ensureAttached(created)) && created.refusal) {
					const refusal = created.refusal;
					await this.#closeTab(createdKey, created.tabId, inst).catch(() => undefined);
					const reason = /Another debugger is already attached/i.test(refusal)
						? `${refusal.replace(/\.+$/, "")}. Something in this Chrome attaches a debugger to every new tab: an extension using chrome.debugger, a second copy of the omp extension included. Turn it off at chrome://extensions, or, when the user's session is not needed, open the tab in omp's own browser with app: "own"`
						: refusal;
					this.#replyError(conn, msg, `Chrome refused to attach to the new tab: ${reason}`);
					return;
				}
				this.#reply(conn, msg, { targetId: pageTargetIdFromKey(createdKey) });
				return;
			}
			case "OMP.navigateTab": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const navigated = parsed ? this.#tabs.get(parsed.key) : undefined;
				const action = msg.params?.action;
				const url = msg.params?.url;
				if (!navigated) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				if (action !== "goto" && action !== "back" && action !== "forward" && action !== "reload") {
					this.#replyError(conn, msg, `OMP.navigateTab cannot ${String(action)}`);
					return;
				}
				if (action === "goto" && typeof url !== "string") {
					this.#replyError(conn, msg, "OMP.navigateTab goto requires a url");
					return;
				}
				const requested = typeof msg.params?.timeoutMs === "number" ? msg.params.timeoutMs : RPC_TIMEOUT_MS;
				const timeoutMs = Math.min(Math.max(Math.floor(requested), 1), RPC_TIMEOUT_MS * 3);
				const result = await this.#rpc(
					{
						op: "navigateTab",
						tabId: navigated.tabId,
						action,
						...(typeof url === "string" ? { url } : {}),
						timeoutMs,
					},
					this.#instanceFor(navigated),
					timeoutMs + RPC_TIMEOUT_MS,
				);
				this.#reply(conn, msg, isRecord(result) ? result : {});
				return;
			}
			case "Target.closeTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				if (!parsed) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				const removedTab = this.#tabs.get(parsed.key);
				if (!removedTab) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				await this.#closeTab(parsed.key, removedTab.tabId, this.#instanceFor(removedTab));
				this.#reply(conn, msg, { success: true });
				return;
			}
			case "Target.activateTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const activatedTab = parsed ? this.#tabs.get(parsed.key) : undefined;
				if (parsed && activatedTab) {
					await this.#rpc({ op: "activateTab", tabId: activatedTab.tabId }, this.#instanceFor(activatedTab));
				} else if (near) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.getTargetInfo": {
				const raw = typeof msg.params?.targetId === "string" ? msg.params.targetId : undefined;
				const parsed = raw ? parseTargetId(raw) : null;
				const tab = parsed ? this.#tabs.get(parsed.key) : undefined;
				if (parsed && tab) {
					const info =
						parsed.kind === "tab" ? this.#tabInfo(tab, tab.attached) : this.#pageInfo(tab, tab.attached);
					this.#reply(
						conn,
						msg,
						tab.refusal
							? {
									targetInfo: info,
									refusal: tab.refusal,
									...(tab.refusal === USER_CANCEL_REFUSAL ? { refusedByUser: true } : {}),
								}
							: { targetInfo: info },
					);
					return;
				}
				this.#reply(conn, msg, {
					targetInfo: {
						targetId: "relay-browser",
						type: "browser",
						title: "",
						url: "",
						attached: true,
						canAccessOpener: false,
					} satisfies TargetInfo,
				});
				return;
			}
			case "Browser.close":
				this.#log("refusing Browser.close from downstream client", { conn: conn.id });
				this.#reply(conn, msg, {});
				return;
			case "OMP.armDownloads":
				await this.#armDownloads(conn, msg);
				return;
			case "OMP.allowDownloads":
				await this.#allowDownloads(conn, msg);
				return;
			case "Browser.setDownloadBehavior":
				this.#reply(conn, msg, {});
				return;
			case "Target.createBrowserContext":
				this.#replyError(conn, msg, "Browser contexts are not supported by the omp browser relay");
				return;
			default:
				this.#replyError(conn, msg, `'${msg.method}' wasn't found`, CDP_ERROR_METHOD_NOT_FOUND);
		}
	}

	// ---- extension events -------------------------------------------------------

	#onCdpEvent(
		tabKey: string,
		sourceSessionId: string | undefined,
		method: string,
		params?: Record<string, unknown>,
	): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		if (sourceSessionId === undefined) this.#watchPdfNavigation(tab, method, params);
		if (method === "Page.windowOpen") this.#keepFrontApp(tab);
		if (
			method === "Page.frameNavigated" &&
			sourceSessionId === undefined &&
			tab.overlayMounted &&
			!isChildFrame(params?.frame)
		) {
			this.#mountOverlay(tab);
		}
		if (method === "Target.attachedToTarget") {
			const child = params?.sessionId;
			if (typeof child === "string" && params) {
				tab.realSessions.set(child, { parent: sourceSessionId, event: params });
				this.#realSessionTabs.set(child, tabKey);
			}
		} else if (method === "Target.detachedFromTarget") {
			const child = params?.sessionId;
			if (typeof child === "string") {
				tab.realSessions.delete(child);
				this.#realSessionTabs.delete(child);
			}
		}
		if (sourceSessionId) {
			const nested = typeof params?.sessionId === "string" ? params.sessionId : undefined;
			const payload = JSON.stringify({
				sessionId: sourceSessionId,
				method,
				params,
			});
			for (const conn of this.#conns.values()) {
				if (!conn.childParents.has(sourceSessionId)) continue;
				conn.socket.send(payload);
				if (nested && method === "Target.attachedToTarget" && !conn.childParents.has(nested))
					conn.childParents.set(nested, sourceSessionId);
				else if (nested && method === "Target.detachedFromTarget") {
					conn.childParents.delete(nested);
					conn.explicitChildren.delete(nested);
				}
			}
			return;
		}
		if (method.startsWith("Runtime.")) {
			const createdContext = method === "Runtime.executionContextCreated" ? params?.context : undefined;
			const createdContextId =
				createdContext &&
				typeof createdContext === "object" &&
				"id" in createdContext &&
				typeof createdContext.id === "number"
					? createdContext.id
					: undefined;
			const destroyedContextId =
				method === "Runtime.executionContextDestroyed" && typeof params?.executionContextId === "number"
					? params.executionContextId
					: undefined;
			if (createdContextId !== undefined && params) tab.runtimeContexts.set(createdContextId, params);
			if (destroyedContextId !== undefined) tab.runtimeContexts.delete(destroyedContextId);
			if (method === "Runtime.executionContextsCleared") tab.runtimeContexts.clear();

			for (const conn of this.#conns.values()) {
				for (const [pageSession, ref] of conn.sessions) {
					if (ref.kind !== "page" || ref.tabKey !== tabKey) continue;
					if (destroyedContextId !== undefined) ref.runtimeContexts.delete(destroyedContextId);
					if (method === "Runtime.executionContextsCleared") ref.runtimeContexts.clear();
					if (ref.runtimeState === "disabled") continue;
					if (createdContextId !== undefined) {
						if (ref.runtimeContexts.has(createdContextId)) continue;
						ref.runtimeContexts.add(createdContextId);
					}
					conn.socket.send(JSON.stringify({ sessionId: pageSession, method, params }));
				}
			}
			return;
		}
		if (method === "Target.attachedToTarget" || method === "Target.detachedFromTarget") {
			const child = params?.sessionId;
			if (typeof child !== "string") return;
			for (const conn of this.#conns.values()) {
				let parent: string | undefined;
				if (method === "Target.attachedToTarget") {
					parent = conn.childTargetSessionForTab(tabKey);
					if (parent && !conn.childParents.has(child)) conn.childParents.set(child, parent);
				} else {
					parent = conn.childParents.get(child);
					conn.childParents.delete(child);
					conn.explicitChildren.delete(child);
				}
				if (parent) conn.socket.send(JSON.stringify({ sessionId: parent, method, params }));
			}
			return;
		}
		for (const conn of this.#conns.values()) {
			for (const pageSession of conn.sessionsForTab(tabKey, "page")) {
				conn.socket.send(JSON.stringify({ sessionId: pageSession, method, params }));
			}
		}
	}

	#onFramesHidden(tabKey: string, frames: unknown): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab || !Array.isArray(frames)) return;
		for (const frame of frames) {
			if (!isHiddenFrame(frame)) continue;
			const clean = {
				extensionId: singleLine(frame.extensionId, HIDDEN_FRAME_FIELD_MAX),
				path: singleLine(frame.path, HIDDEN_FRAME_FIELD_MAX),
				...(frame.title ? { title: singleLine(frame.title, HIDDEN_FRAME_FIELD_MAX) } : {}),
			};
			const held = tab.hiddenFrames.findIndex(
				entry => entry.extensionId === clean.extensionId && entry.path === clean.path,
			);
			if (held !== -1) tab.hiddenFrames.splice(held, 1);
			tab.hiddenFrames.push(clean);
		}
		if (tab.hiddenFrames.length > MAX_HIDDEN_FRAMES)
			tab.hiddenFrames.splice(0, tab.hiddenFrames.length - MAX_HIDDEN_FRAMES);
		for (const conn of this.#conns.values()) {
			if (!conn.claims.has(tabKey)) continue;
			for (const pageSession of conn.sessionsForTab(tabKey, "page")) {
				this.#emit(conn, "OMP.foreignFramesHidden", {}, pageSession);
			}
		}
	}

	#onTabDetached(tabKey: string, reason: string, relayInitiated: boolean, url?: string): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		if (relayInitiated) {
			if (!tab.reattachedAfterDetach) tab.attached = false;
			return;
		}
		this.#log("tab detached", { tabKey, reason });
		tab.attached = false;
		tab.attaching = null;
		this.#resetRuntime(tab);
		this.#unmountOverlay(tab);
		const cancelledByUser = reason === "canceled_by_user";
		if (cancelledByUser) tab.refuse(USER_CANCEL_REFUSAL, false);
		this.#syncTabGrouping(tab);
		if (!tab.closing) {
			for (const conn of this.#conns.values()) {
				for (const pageSession of conn.sessionsForTab(tabKey, "page")) {
					this.#emit(conn, "OMP.debuggerDetached", { reason, url: url || tab.url }, pageSession);
				}
			}
		}
		tab.chromeDetach.resolve();
		tab.chromeDetach = Promise.withResolvers<void>();
		this.#retractTab(tab);
		if (!cancelledByUser && !tab.closing && this.#eligible(tab) && !tab.discarded) this.#announceTab(tab);
	}

	#onTabRemoved(tabKey: string): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		this.#downloadOwners.tabClosed(tabKey);
		if (this.#downloadNames.delete(tabKey)) void this.#syncDownloadNaming(tab.instanceId);
		tab.overlayMounted = false;
		this.#retractTab(tab);
		this.#tabs.delete(tabKey);
		for (const conn of this.#conns.values()) conn.claims.delete(tabKey);
	}

	#onTabUpsert(snap: TabSnapshot, instanceId: string, opts: { silent?: boolean } = {}): void {
		const inst = this.#instances.get(instanceId);
		if (!inst) return;
		const key = tabKeyOf(inst.code, snap.tabId);
		const pdf = this.#tabPdfs.get(key);
		if (pdf && pdf.url === snap.url) pdf.shown = true;
		this.#downloadOwners.tabChanged(
			key,
			snap.url,
			snap.openerTabId === undefined ? undefined : tabKeyOf(inst.code, snap.openerTabId),
		);
		let tab = this.#tabs.get(key);
		const becameActive = snap.active && (!tab || !tab.active || tab.windowId !== snap.windowId);
		if (!tab) {
			tab = new TabState(instanceId, inst.code, snap.tabId, snap);
			this.#tabs.set(key, tab);
		} else {
			if (tab.url !== snap.url || (tab.refusalByPage && snap.status !== undefined && snap.status !== tab.status)) {
				tab.refusal = undefined;
			}
			if (tab.grouped && tab.ompGroupId !== undefined && snap.groupId !== tab.ompGroupId) {
				tab.grouped = false;
				tab.groupOptOut = true;
			}
			tab.update(snap);
			if (tab.discarded) tab.overlayMounted = false;
			if (tab.discarded && tab.attaching && !tab.attachCancelled) {
				tab.attachGeneration++;
				tab.attachCancelled = true;
				tab.cancelAttach?.();
			}
		}
		if (becameActive) {
			for (const other of this.#tabs.values()) {
				if (other !== tab && other.instanceId === instanceId && other.windowId === snap.windowId)
					other.active = false;
			}
		}
		if (opts.silent) return;
		const eligible = this.#eligible(tab);
		this.#syncTabGrouping(tab);
		if (eligible && !tab.announced && !tab.discarded) {
			this.#announceTab(tab);
			return;
		}
		if ((!eligible || tab.discarded) && tab.announced) {
			this.#retractTab(tab);
			this.#detachIfUnheld(tab.tabKey);
			return;
		}
		if (eligible && tab.announced) {
			for (const conn of this.#conns.values()) {
				if (!conn.discover) continue;
				this.#emit(conn, "Target.targetInfoChanged", {
					targetInfo: this.#tabInfo(tab, tab.attached),
				});
				this.#emit(conn, "Target.targetInfoChanged", {
					targetInfo: this.#pageInfo(tab, tab.attached),
				});
			}
		}
	}

	#announceTab(tab: TabState): void {
		tab.announced = true;
		for (const conn of this.#conns.values()) {
			if (!conn.discover) continue;
			this.#emit(conn, "Target.targetCreated", {
				targetInfo: this.#tabInfo(tab, tab.attached),
			});
			this.#emit(conn, "Target.targetCreated", {
				targetInfo: this.#pageInfo(tab, tab.attached),
			});
		}
		this.#attachForAutoAttach(tab);
	}

	#attachForAutoAttach(tab: TabState): void {
		let hasAutoAttach = false;
		for (const conn of this.#conns.values()) {
			if (conn.autoAttach) {
				hasAutoAttach = true;
				break;
			}
		}
		if (!hasAutoAttach) return;
		void this.#ensureAttached(tab, { retryAfterDiscard: true }).then(ok => {
			if (!ok) {
				if (tab.refusal && tab.announced && this.#tabs.get(tab.tabKey) === tab) this.#retractTab(tab);
				return;
			}
			if (tab.discarded || !this.#eligible(tab) || this.#tabs.get(tab.tabKey) !== tab) {
				this.#retractTab(tab);
				this.#detachIfUnheld(tab.tabKey);
				return;
			}
			for (const conn of this.#conns.values()) {
				if (conn.autoAttach) this.#emitTabAttached(conn, tab);
			}
		});
	}

	// ---- tab grouping -----------------------------------------------------------

	#groupWorthy(tab: TabState): boolean {
		if (!this.#claimed(tab.tabKey) || !this.#eligible(tab) || tab.pinned || tab.groupOptOut) return false;
		return tab.grouped || tab.groupId === -1;
	}

	#syncGrouping(): void {
		if (!this.#group) return;
		const worthy = [...this.#tabs.values()].filter(tab => this.#groupWorthy(tab) && !tab.grouped && !tab.grouping);
		if (worthy.length > 0) this.#requestGroup(worthy);
	}

	#syncTabGrouping(tab: TabState): void {
		if (!this.#group) return;
		if (this.#groupWorthy(tab)) {
			if (!tab.grouped && !tab.grouping) this.#requestGroup([tab]);
			return;
		}
		if (tab.grouped) {
			tab.grouped = false;
			tab.ompGroupId = undefined;
			void this.#rpc({ op: "ungroup", tabIds: [tab.tabId] }, this.#instanceFor(tab)).catch(() => {});
		}
	}

	#requestGroup(tabs: TabState[]): void {
		if (!this.#group) return;
		for (const tab of tabs) {
			tab.grouping = true;
			this.#groupQueue.push(tab);
		}
		if (!this.#groupDraining) void this.#drainGroupQueue();
	}

	async #drainGroupQueue(): Promise<void> {
		const group = this.#group;
		if (!group) return;
		this.#groupDraining = true;
		try {
			while (this.#groupQueue.length > 0) {
				const batch = this.#groupQueue.splice(0);
				const byInstance = new Map<string, TabState[]>();
				for (const tab of batch) {
					const tabs = byInstance.get(tab.instanceId);
					if (tabs) tabs.push(tab);
					else byInstance.set(tab.instanceId, [tab]);
				}
				for (const [instanceId, tabs] of byInstance) {
					const inst = this.#instances.get(instanceId);
					if (!inst?.socket) {
						for (const tab of tabs) tab.grouping = false;
						continue;
					}
					const tabIds = tabs.map(tab => tab.tabId);
					try {
						const result = await this.#rpc({ op: "group", tabIds, title: group.title, color: group.color }, inst);
						const grouped: Record<string, unknown> =
							result &&
							typeof result === "object" &&
							"grouped" in result &&
							result.grouped &&
							typeof result.grouped === "object"
								? (result.grouped as Record<string, unknown>)
								: {};
						for (const tab of tabs) {
							const groupId = grouped[String(tab.tabId)];
							if (typeof groupId !== "number") continue;
							tab.grouped = true;
							tab.ompGroupId = groupId;
						}
						this.#log("grouped tabs", { instanceId, tabIds, grouped });
					} catch (err) {
						this.#log("tab grouping failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					} finally {
						for (const tab of tabs) {
							tab.grouping = false;
							if (tab.grouped && !this.#groupWorthy(tab)) this.#syncTabGrouping(tab);
						}
					}
				}
			}
		} finally {
			this.#groupDraining = false;
		}
	}

	#retractTab(tab: TabState): void {
		this.#forgetChildren(tab);
		this.#endScreencasts(tab, () => true);
		for (const conn of this.#conns.values()) {
			const tabSessions = conn.sessionsForTab(tab.tabKey, "tab");
			for (const pageSession of conn.sessionsForTab(tab.tabKey, "page")) {
				conn.sessions.delete(pageSession);
				this.#emit(
					conn,
					"Target.detachedFromTarget",
					{ sessionId: pageSession, targetId: pageTargetIdFromKey(tab.tabKey) },
					tabSessions[0],
				);
			}
			for (const tabSession of tabSessions) {
				conn.sessions.delete(tabSession);
				this.#emit(conn, "Target.detachedFromTarget", {
					sessionId: tabSession,
					targetId: tabTargetIdFromKey(tab.tabKey),
				});
			}
			if (conn.discover && tab.announced) {
				this.#emit(conn, "Target.targetDestroyed", {
					targetId: pageTargetIdFromKey(tab.tabKey),
				});
				this.#emit(conn, "Target.targetDestroyed", {
					targetId: tabTargetIdFromKey(tab.tabKey),
				});
			}
		}
		tab.announced = false;
	}

	// ---- session + attach bookkeeping --------------------------------------------

	#mintSession(conn: CdpConnection, kind: "tab" | "page", tab: TabState): string {
		const sessionId = `S${kind === "tab" ? "T" : "P"}${tab.tabId}.${conn.id}.${++this.#sessionSeq}`;
		conn.sessions.set(sessionId, {
			kind,
			tabKey: tab.tabKey,
			tabId: tab.tabId,
			runtimeState: "default",
			runtimeContexts: new Set(),
			runtimeEnabling: null,
			runtimeEpoch: 0,
			autoAttach: false,
			switches: new Set(),
		});
		return sessionId;
	}

	#releaseSession(conn: CdpConnection, sessionId: string, parentSessionId: string | undefined): void {
		const ref = conn.sessions.get(sessionId);
		if (!ref) return;
		conn.sessions.delete(sessionId);
		const tab = this.#tabs.get(ref.tabKey);
		if (tab) this.#endScreencasts(tab, key => key === `${conn.id} ${sessionId}`);
		this.#releaseSwitches(ref);
		if (ref.autoAttach) this.#releaseAutoAttach(ref.tabKey);
		if (ref.kind === "page" && tab && !conn.childTargetSessionForTab(ref.tabKey)) {
			this.#forgetConnectionChildren(conn, tab, true);
		}
		const targetId = ref.kind === "tab" ? tabTargetIdFromKey(ref.tabKey) : pageTargetIdFromKey(ref.tabKey);
		this.#emit(conn, "Target.detachedFromTarget", { sessionId, targetId }, parentSessionId);
		this.#detachIfUnheld(ref.tabKey);
	}

	#detachIfUnheld(tabKey: string): void {
		if (this.#sessionHolders(tabKey).length > 0) return;
		const tab = this.#tabs.get(tabKey);
		if (!tab?.attached) return;
		tab.attached = false;
		this.#resetRuntime(tab);
		this.#forgetChildren(tab);
		tab.reattachedAfterDetach = false;
		const transitions = TAB_WIDE_SWITCHES.map(method => this.#switchTransitions.get(`${tabKey} ${method}`)).filter(
			pending => pending !== undefined,
		);
		const done = (async () => {
			if (transitions.length > 0) await Promise.all(transitions);
			await this.#rpc({ op: "detach", tabId: tab.tabId }, this.#instanceFor(tab));
		})()
			.catch(() => {})
			.finally(() => {
				if (tab.detaching === done) tab.detaching = null;
			});
		tab.detaching = done;
	}

	#resetRuntime(tab: TabState): void {
		tab.runtimeContexts.clear();
		tab.rootRuntimeEnabled = false;
		tab.rootRuntimeEnabling = null;
		tab.runtimeGeneration++;
	}

	#forgetChildren(tab: TabState): void {
		for (const conn of this.#conns.values()) this.#forgetConnectionChildren(conn, tab);
		for (const child of tab.realSessions.keys()) this.#realSessionTabs.delete(child);
		tab.realSessions.clear();
	}

	#sessionHolders(tabKey: string): CdpConnection[] {
		const out: CdpConnection[] = [];
		for (const conn of this.#conns.values()) {
			if (conn.sessionsForTab(tabKey).length > 0) out.push(conn);
		}
		return out;
	}

	#autoAttaches(tabKey: string): boolean {
		for (const conn of this.#conns.values()) {
			if (conn.childTargetSessionForTab(tabKey)) return true;
		}
		return false;
	}

	#forgetConnectionChildren(conn: CdpConnection, tab: TabState, automaticOnly = false): void {
		for (const child of [...tab.realSessions.keys()].reverse()) {
			const parent = conn.childParents.get(child);
			if (!parent) continue;
			if (automaticOnly) {
				let ancestor = child;
				while (!conn.explicitChildren.has(ancestor)) {
					const next = conn.childParents.get(ancestor);
					if (!next) break;
					ancestor = next;
				}
				if (conn.explicitChildren.has(ancestor)) continue;
			}
			conn.childParents.delete(child);
			conn.explicitChildren.delete(child);
			this.#emit(conn, "Target.detachedFromTarget", { sessionId: child }, parent);
		}
	}

	#releaseAutoAttach(tabKey: string): void {
		void this.#serializeSwitches(tabKey, "Target.setAutoAttach", async () => {
			if (this.#autoAttaches(tabKey)) return;
			const tab = this.#tabs.get(tabKey);
			const inst = tab?.attached ? this.#instances.get(tab.instanceId) : undefined;
			if (!tab || !inst) return;
			await this.#send(tab, inst, "Target.setAutoAttach", {
				autoAttach: false,
				waitForDebuggerOnStart: false,
				flatten: true,
			}).catch(() => {});
		});
	}

	#switchWanted(tabKey: string, method: TabWideSwitch): boolean {
		for (const conn of this.#conns.values()) {
			for (const ref of conn.sessions.values()) {
				if (ref.tabKey === tabKey && ref.switches.has(method)) return true;
			}
		}
		return false;
	}

	#releaseSwitches(ref: SessionRef): void {
		for (const method of ref.switches) this.#sendSwitch(ref.tabKey, method, false);
	}

	#sendSwitch(tabKey: string, method: TabWideSwitch, enabled: boolean): void {
		void this.#serializeSwitches(tabKey, method, async () => {
			if (this.#switchWanted(tabKey, method) !== enabled) return;
			const tab = this.#tabs.get(tabKey);
			if (!tab) return;
			const inst = tab.attached ? this.#instances.get(tab.instanceId) : undefined;
			if (!inst?.socket) {
				tab.unsettledSwitches.add(method);
				return;
			}
			await this.#rpc({ op: "send", tabId: tab.tabId, method, params: { enabled } }, inst).catch(() => {
				tab.unsettledSwitches.add(method);
			});
		});
	}

	#serializeSwitches(
		tabKey: string,
		method: TabWideSwitch | "Target.setAutoAttach",
		run: () => Promise<void>,
	): Promise<void> {
		const key = `${tabKey} ${method}`;
		const pending = this.#switchTransitions.get(key);
		const result = pending ? pending.then(run) : run();
		const tail = result.catch(() => {});
		this.#switchTransitions.set(key, tail);
		void tail.then(() => {
			if (this.#switchTransitions.get(key) === tail) this.#switchTransitions.delete(key);
		});
		return result;
	}

	#emitTabAttached(conn: CdpConnection, tab: TabState): void {
		if (conn.sessionsForTab(tab.tabKey, "tab").length > 0) return;
		const sessionId = this.#mintSession(conn, "tab", tab);
		this.#emit(conn, "Target.attachedToTarget", {
			sessionId,
			targetInfo: this.#tabInfo(tab, true),
			waitingForDebugger: false,
		});
	}

	async #ensureAttached(tab: TabState, opts: { retryAfterDiscard?: boolean } = {}): Promise<boolean> {
		if (tab.discarded) return false;
		while (tab.detaching) await tab.detaching;
		if (tab.discarded) return false;
		if (tab.attached) return true;
		if (!this.#eligible(tab)) return false;
		const inst = this.#instances.get(tab.instanceId);
		if (!inst?.socket) return false;
		if (tab.attaching) {
			if (tab.attachCancelled && opts.retryAfterDiscard) tab.retryAttachAfterDiscard = true;
			return await tab.attaching;
		}
		const generation = tab.attachGeneration;
		const cancelled = Promise.withResolvers<boolean>();
		const request = this.#rpc({ op: "attach", tabId: tab.tabId }, inst)
			.then(() => {
				tab.attached = true;
				tab.reattachedAfterDetach = true;
				if (tab.discarded) this.#detachIfUnheld(tab.tabKey);
				else if (!tab.overlayMounted && this.#claimed(tab.tabKey)) this.#mountOverlay(tab);
				return !tab.discarded;
			})
			.catch(err => {
				const error = err instanceof Error ? err.message : String(err);
				this.#log("attach failed", { tabKey: tab.tabKey, url: tab.url, error });
				if (!(err instanceof ExtensionReplacedError) && generation === tab.attachGeneration) {
					tab.refuse(error || "Chrome refused the attach", FOREIGN_FRAME_REFUSAL.test(error));
				}
				return false;
			})
			.finally(() => {
				if (tab.attaching === attempt) {
					tab.attaching = null;
					tab.cancelAttach = null;
					tab.attachCancelled = false;
				}
				const retry = tab.retryAttachAfterDiscard;
				tab.retryAttachAfterDiscard = false;
				if (retry && !tab.discarded) this.#attachForAutoAttach(tab);
				if (this.#conns.size === 0) this.#detachIfUnheld(tab.tabKey);
			});
		const attempt = Promise.race([request, cancelled.promise]);
		tab.attaching = attempt;
		tab.cancelAttach = () => cancelled.resolve(false);
		return await attempt;
	}

	#eligible(tab: TabState): boolean {
		if (tab.refusal) return false;
		const instance = this.#instances.get(tab.instanceId);
		if (!instance?.socket || instance.info?.discardedTabsProtocol !== DISCARDED_TABS_PROTOCOL_VERSION) return false;
		if (!tab.url) return true;
		return !INELIGIBLE_URL.test(tab.url);
	}

	#tabInfo(tab: TabState, attached: boolean): TargetInfo {
		return {
			targetId: tabTargetIdFromKey(tab.tabKey),
			type: "tab",
			title: tab.title,
			url: tab.url || "about:blank",
			attached,
			canAccessOpener: false,
		};
	}

	#pageInfo(tab: TabState, attached: boolean): TargetInfo {
		return {
			targetId: pageTargetIdFromKey(tab.tabKey),
			type: "page",
			title: tab.title,
			url: tab.url || "about:blank",
			attached,
			canAccessOpener: false,
		};
	}

	// ---- plumbing ---------------------------------------------------------------

	#reply(conn: CdpConnection, msg: CdpCommand, result: Record<string, unknown>): void {
		conn.socket.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result }));
	}

	#replyError(conn: CdpConnection, msg: CdpCommand, message: string, code = CDP_ERROR_SERVER): void {
		conn.socket.send(
			JSON.stringify({
				id: msg.id,
				sessionId: msg.sessionId,
				error: { code, message },
			}),
		);
	}

	#emit(conn: CdpConnection, method: string, params: Record<string, unknown>, sessionId?: string): void {
		conn.socket.send(JSON.stringify({ sessionId, method, params }));
	}

	#instanceFor(tab: TabState): ExtInstance {
		const inst = this.#instances.get(tab.instanceId);
		if (!inst) throw new Error("relay extension is not connected");
		return inst;
	}

	async #armDownloads(conn: CdpConnection, msg: CdpCommand): Promise<void> {
		const found = this.#downloadTab(conn, msg);
		if (!found) return;
		const { tab, inst } = found;
		const params = msg.params ?? {};
		const armed = params.armed === true;
		const wait = armed && params.wait === true;
		const frames = Array.isArray(params.frames)
			? params.frames.filter((frame): frame is string => typeof frame === "string")
			: [];
		this.#downloadOwners.arm(tab.tabKey, conn.id, armed, frames);
		const held = this.#heldTabEvents.get(tab.tabKey);
		if (held) {
			this.#heldTabEvents.delete(tab.tabKey);
			for (const event of held) this.#emit(conn, event.method, event.params);
		}
		const filename = wait && typeof params.filename === "string" && params.filename ? params.filename : undefined;
		const named = filename === undefined ? this.#downloadNames.delete(tab.tabKey) : true;
		if (filename !== undefined) this.#downloadNames.set(tab.tabKey, filename);
		if (named) await this.#syncDownloadNaming(inst.instanceId);
		if (!wait) {
			this.#reply(conn, msg, {});
			return;
		}
		if (inst.info?.downloadsProtocol !== DOWNLOADS_PROTOCOL_VERSION) {
			this.#replyError(conn, msg, DOWNLOADS_OUTDATED);
			return;
		}
		let setting: unknown = null;
		try {
			setting = await this.#rpc({ op: "allowDownloads", url: tab.url }, inst);
		} catch (err) {
			this.#log("automatic downloads setting failed", {
				tabKey: tab.tabKey,
				error: err instanceof Error ? err.message : String(err),
			});
		}
		this.#reply(conn, msg, { setting });
	}

	#downloadTab(conn: CdpConnection, msg: CdpCommand): { tab: TabState; inst: ExtInstance } | null {
		const raw = msg.params?.targetId;
		const parsed = typeof raw === "string" ? parseTargetId(raw) : null;
		const tab = parsed ? this.#tabs.get(parsed.key) : undefined;
		if (!tab) {
			this.#replyError(conn, msg, `${msg.method} names no tab the relay knows`);
			return null;
		}
		const inst = this.#instances.get(tab.instanceId);
		if (!inst?.socket) {
			this.#replyError(conn, msg, "relay extension is not connected");
			return null;
		}
		return { tab, inst };
	}

	async #allowDownloads(conn: CdpConnection, msg: CdpCommand): Promise<void> {
		const origin = msg.params?.origin;
		if (typeof origin !== "string" || !origin) {
			this.#replyError(conn, msg, "OMP.allowDownloads requires an origin");
			return;
		}
		const instances = [...this.#instances.values()].filter(
			inst => inst.socket && inst.info?.downloadsProtocol === DOWNLOADS_PROTOCOL_VERSION,
		);
		if (instances.length === 0) {
			this.#replyError(
				conn,
				msg,
				this.#instances.size === 0 ? "relay extension is not connected" : DOWNLOADS_OUTDATED,
			);
			return;
		}
		try {
			const settings = await Promise.all(
				instances.map(inst => this.#rpc({ op: "allowDownloads", url: origin }, inst)),
			);
			this.#reply(conn, msg, { settings });
		} catch (err) {
			this.#replyError(conn, msg, err instanceof Error ? err.message : String(err));
		}
	}

	async #syncDownloadNaming(instanceId: string): Promise<void> {
		const inst = this.#instances.get(instanceId);
		if (!inst?.socket || inst.info?.downloadsProtocol !== DOWNLOADS_PROTOCOL_VERSION) return;
		let active = false;
		for (const tabKey of this.#downloadNames.keys()) {
			if (this.#tabs.get(tabKey)?.instanceId === instanceId) active = true;
		}
		if (active === this.#namingInstances.has(instanceId)) return;
		if (active) this.#namingInstances.add(instanceId);
		else this.#namingInstances.delete(instanceId);
		try {
			await this.#rpc({ op: "nameDownloads", active }, inst);
		} catch (err) {
			this.#log("download naming switch failed", { error: err instanceof Error ? err.message : String(err) });
		}
	}

	#tabDriven(tabKey: string): boolean {
		if (this.#tabDrivers(tabKey).length > 0) return true;
		const letGo = this.#tabsLetGo.get(tabKey);
		return letGo !== undefined && Date.now() - letGo < DOWNLOAD_ARM_GRACE_MS;
	}

	#watchPdfNavigation(tab: TabState, method: string, params: Record<string, unknown> | undefined): void {
		if (params?.type !== "Document" || typeof params.requestId !== "string") return;
		if (method === "Network.requestWillBeSent") {
			const request = params.request;
			if (!isRecord(request) || typeof request.method !== "string") return;
			this.#documentRequests.set(params.requestId, request.method);
			if (this.#documentRequests.size > 256) {
				const oldest = this.#documentRequests.keys().next().value;
				if (oldest !== undefined) this.#documentRequests.delete(oldest);
			}
			return;
		}
		if (method !== "Network.responseReceived") return;
		const requestMethod = this.#documentRequests.get(params.requestId);
		this.#documentRequests.delete(params.requestId);
		const response = params.response;
		if (!isRecord(response) || typeof response.url !== "string" || response.mimeType !== "application/pdf") return;
		if (requestMethod !== "GET" || !this.#tabDriven(tab.tabKey)) return;
		const url = response.url;
		const tabKey = tab.tabKey;
		const pdf = { url, shown: tab.url === url };
		this.#tabPdfs.set(tabKey, pdf);
		setTimeout(() => {
			if (this.#tabPdfs.get(tabKey) === pdf) this.#tabPdfs.delete(tabKey);
			const shown = this.#tabs.get(tabKey);
			if (!shown || !pdf.shown || this.#downloadOwners.downloaded(tabKey, url)) return;
			const inst = this.#instances.get(shown.instanceId);
			if (!inst?.socket || inst.info?.downloadsProtocol !== DOWNLOADS_PROTOCOL_VERSION) return;
			this.#log("downloading the PDF a tab shows", { tabKey, url: redactUrlForLog(url) });
			void this.#rpc({ op: "download", tabId: shown.tabId, url }, inst).catch(err => {
				this.#log("PDF download failed", { tabKey, error: err instanceof Error ? err.message : String(err) });
			});
		}, PDF_DOWNLOAD_GRACE_MS).unref?.();
	}

	#tabDrivers(tabKey: string): CdpConnection[] {
		return [...this.#conns.values()].filter(
			conn => conn.claims.has(tabKey) || conn.sessionsForTab(tabKey, "page").length > 0,
		);
	}

	#onDownload(inst: ExtInstance, item: RelayDownloadItem, reportedTabId: number | undefined): void {
		const itemKey = tabKeyOf(inst.code, item.id);
		let owner = this.#downloadOwners.owner(itemKey);
		if (owner === undefined) {
			const reportedBy = reportedTabId === undefined ? undefined : tabKeyOf(inst.code, reportedTabId);
			owner = this.#downloadOwners.created(itemKey, item, reportedBy, tabKey => this.#tabDriven(tabKey));
			this.#log("download attributed", { item: itemKey, owner });
			this.#nameDownload(inst, item.id, owner);
			for (const tabKey of this.#downloadOwners.armedTabs()) {
				if (owner.kind === "tab" && owner.tabKey === tabKey) continue;
				this.#emitToTab(tabKey, "OMP.downloadSeen", {
					url: item.finalUrl || item.url,
					reason: downloadElsewhereReason(owner, tabKey),
				});
			}
		}
		if (item.state !== "in_progress") this.#downloadOwners.finished(itemKey);
		if (owner.kind === "tab") this.#emitToTab(owner.tabKey, "OMP.download", { download: item });
	}

	#nameDownload(inst: ExtInstance, id: number, owner: DownloadOwner): void {
		if (!this.#namingInstances.has(inst.instanceId)) return;
		const filename = owner.kind === "tab" ? this.#downloadNames.get(owner.tabKey) : undefined;
		if (filename !== undefined && owner.kind === "tab") this.#downloadNames.delete(owner.tabKey);
		void this.#rpc({ op: "nameDownload", downloadId: id, ...(filename === undefined ? {} : { filename }) }, inst)
			.catch(err => {
				this.#log("download naming failed", { id, error: err instanceof Error ? err.message : String(err) });
			})
			.then(() => this.#syncDownloadNaming(inst.instanceId));
	}

	#emitToTab(tabKey: string, method: string, params: Record<string, unknown>): void {
		const event = { targetId: pageTargetIdFromKey(tabKey), ...params };
		const drivers = this.#tabDrivers(tabKey);
		for (const conn of drivers) this.#emit(conn, method, event);
		if (drivers.length > 0 || method !== "OMP.download") return;
		const now = Date.now();
		const held = (this.#heldTabEvents.get(tabKey) ?? []).filter(entry => now - entry.at < HELD_TAB_EVENT_MS);
		held.push({ method, params: event, at: now });
		this.#heldTabEvents.set(tabKey, held.slice(-HELD_TAB_EVENTS));
	}

	#rpc(
		req: RelayRpcRequest,
		inst: ExtInstance,
		timeoutMs = RPC_TIMEOUT_MS,
		onLateResult?: (result: unknown) => void,
	): Promise<unknown> {
		if (!inst.socket) return Promise.reject(new Error("relay extension is not connected"));
		const id = ++this.#rpcSeq;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const timer = setTimeout(() => {
			const key = `${inst.instanceId}:${id}`;
			this.#pendingRpc.delete(key);
			if (onLateResult) {
				const expiry = setTimeout(() => {
					this.#lateRpc.delete(key);
					if (this.#conns.size === 0) void this.#updateIdleExtensions();
				}, LATE_RPC_KEEP_MS);
				expiry.unref?.();
				this.#lateRpc.set(key, { onResult: onLateResult, timer: expiry });
			}
			reject(new RpcTimeoutError(`extension rpc '${req.op}' timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		this.#pendingRpc.set(`${inst.instanceId}:${id}`, {
			resolve,
			reject,
			timer,
		});
		const sent =
			req.op === "attach" || req.op === "send"
				? {
						...req,
						clearForeignFrames: this.#claimed(tabKeyOf(inst.code, req.tabId)),
					}
				: req;
		inst.socket.send(JSON.stringify({ t: "rpc", id, ...sent } satisfies RelayToExtMessage));
		void promise
			.catch(() => undefined)
			.then(() => {
				if (this.#conns.size === 0) void this.#updateIdleExtensions();
			});
		return promise;
	}

	async #closeTab(key: string, tabId: number, inst: ExtInstance): Promise<void> {
		const tab = this.#tabs.get(key);
		if (tab) tab.closing = true;
		try {
			await this.#rpc({ op: "removeTab", tabId }, inst);
		} catch (err) {
			if (tab) tab.closing = false;
			this.#closeOnHello.set(key, tab?.url ?? "");
			throw err;
		}
	}
}

const MAX_HIDDEN_FRAMES = 16;
const HIDDEN_FRAME_FIELD_MAX = 100;

function singleLine(text: string, max: number): string {
	return text
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
		.trim()
		.slice(0, max);
}
