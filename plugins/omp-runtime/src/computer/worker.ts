/**
 * Persistent computer worker core hosting JsRuntime and NativeDesktopSession.
 * Derived from oh-my-pi (MIT License).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type {
	Application,
	ApplicationOpenOptions,
	ApplicationQuery,
	AxNode,
	AxQuery,
	AxSelectTextOptions,
	AxSnapshot,
	AxSnapshotOptions,
	AxTextSelection,
	CaptureRegion,
	DesktopCapabilities,
	DesktopCapture,
	DesktopControlState,
	DesktopDisplay,
	DesktopDragResult,
	DesktopFocusReturn,
	DesktopKeyboardReturn,
	DesktopMenuItem as MenuItem,
	DesktopObservation as NativeObservation,
	DesktopPoint,
	DesktopScreenState,
	DesktopSessionOptions,
	DesktopTypeResult,
	DesktopWindow,
	HoldOptions as NativeHoldOptions,
	OpenedApplication,
	PointerOptions,
} from "../../native/index.js";
import { ToolAbortError, ToolError, throwIfAborted } from "../contracts";
import { JsRuntime, type RuntimeHooks } from "../eval/js/shared/runtime";
import { cloneSafe, RunOutput } from "../utils/run-output";
import { copyToClipboard, readTextFromClipboard } from "./clipboard";
import { unknownOptionsMessage } from "./option-errors";
import {
	type ComputerEscapeScope,
	type ComputerRunOk,
	type ComputerScreenshot,
	type ComputerSessionSnapshot,
	type ComputerWorkerInbound,
	type ComputerWorkerTransport,
	type ControlVerdict,
	COVERED_CAPTURE_NOTICE,
	COVERED_TREE_NOTICE,
	ESCAPE_AFTER_CALL_MESSAGE,
	ESCAPE_STOPPED_MESSAGE,
	modelChoosesTakeover,
	type RunErrorPayload,
	screenLockedCaptureNotice,
	screenStateNotice,
	type ToolReply,
} from "./protocol";
import { renderBackgroundMoveNote } from "./notices";
import {
	bindRunFacade,
	markHandled,
	resolvePredicateTimeout,
	type WaitPredicateOptions,
	waitForRun,
} from "./run-scope";
import { describeWindowMiss, matchesWindowApp } from "./window-miss";

/** A native input call; resolves to its takeover focus report when it took over. */
type InputCall = Promise<DesktopFocusReturn | null | undefined | void>;
/** A native typing call; resolves to whether its text was confirmed and its takeover focus report. */
type TypeCall = Promise<DesktopTypeResult | null | undefined | void>;

/** Native desktop operations consumed by the script runtime. */
export interface NativeDesktopSession {
	readonly capabilities: DesktopCapabilities;
	/** Lock and display-sleep state, read without waiting behind queued native work. */
	readonly screenState: DesktopScreenState;
	/** Physical-Escape stops of takeover input under the session's key; host cancels never count. */
	readonly escapeStops: number;
	listDisplays(): Promise<DesktopDisplay[]>;
	listWindows(): Promise<DesktopWindow[]>;
	capture(target: string, caps?: { maxWidth?: number; maxHeight?: number } | null): Promise<DesktopCapture>;
	captureRegion(
		target: string,
		region: CaptureRegion,
		caps?: { maxWidth?: number; maxHeight?: number } | null,
	): Promise<DesktopCapture>;
	cancel(): void;
	retire(): void;
	/** Keep the display awake from the next activity until `releaseDisplayAwake()`, not just for the grace period. */
	holdDisplayUntilReleased(): void;
	/** Let a turn's hold go now (activity outside a turn keeps its grace); later activity gets the grace again. */
	releaseDisplayAwake(): void;
	/** Sets when the current run ends, `remainingMs` from now. */
	setRunDeadline(remainingMs: number): void;
	listApplications(options?: ApplicationQuery): Promise<Application[]>;
	openApplication(id: string, options?: ApplicationOpenOptions): Promise<OpenedApplication>;
	menuItems(target: string, path?: string[]): Promise<MenuItem[]>;
	menuSelect(target: string, path: string[]): Promise<unknown>;
	observe(
		target: string,
		caps?: { maxWidth?: number; maxHeight?: number },
		options?: AxOptions,
	): Promise<NativeObservation>;
	holdKeys(target: string, keys: string[], options: NativeHoldOptions): InputCall;
	holdMouse(target: string, x: number, y: number, options: NativeHoldOptions): InputCall;
	acquireControl(): Promise<DesktopControlState>;
	releaseControl(): void;
	controlState(): DesktopControlState;
	bringToCurrentSpace(windowId: string): Promise<unknown>;
	click(target: string, x: number, y: number, opts?: PointerOptions | null): InputCall;
	moveMouse(target: string, x: number, y: number, opts?: PointerOptions | null): InputCall;
	drag(target: string, points: DesktopPoint[], opts?: PointerOptions | null): Promise<DesktopDragResult | null | undefined | void>;
	scroll(target: string, x: number, y: number, dx: number, dy: number, opts?: PointerOptions | null): InputCall;
	typeText(target: string, text: string, opts?: PointerOptions | null): TypeCall;
	keyChord(target: string, keys: string[], opts?: PointerOptions | null): InputCall;
	raiseWindow(windowId: string): Promise<unknown>;
	axSnapshot(target: string, opts?: AxSnapshotOptions | null): Promise<AxSnapshot>;
	axQuery(target: string, query: AxQuery): Promise<AxNode[]>;
	axElementAt(target: string, x: number, y: number): Promise<AxNode | null | undefined>;
	axFocused(): Promise<AxNode | null | undefined>;
	axNode(ref: string): Promise<AxNode>;
	axAttributes(ref: string): Promise<Array<[string, string]>>;
	axChildren(ref: string): Promise<AxNode[]>;
	axParent(ref: string): Promise<AxNode | null | undefined>;
	axPerform(ref: string, action: string, menu?: string[] | null): Promise<unknown>;
	axSetValue(ref: string, value: string): Promise<unknown>;
	axSelectText(ref: string, text: string, opts?: AxSelectTextOptions | null): Promise<AxTextSelection>;
	axFocus(ref: string): Promise<unknown>;
	axClick(ref: string, opts?: PointerOptions | null): InputCall;
	axType(ref: string, text: string, opts?: PointerOptions | null): TypeCall;
	axKeyChord(ref: string, keys: string[], opts?: PointerOptions | null): InputCall;
	close(): Promise<unknown>;
}

/** Creates the native session co-located with the computer worker runtime. */
export type NativeDesktopSessionFactory = (
	options: DesktopSessionOptions,
) => NativeDesktopSession | Promise<NativeDesktopSession>;

type WindowFilter = { id?: string | number; app?: string; title?: string; wait?: number };
const MAX_WINDOW_WAIT_MS = 10_000;
const WINDOW_WAIT_INTERVAL_MS = 100;
const MAX_LISTED_WINDOWS = 48;
const CONTROL_ANSWER_RESERVE_MS = 5_000;
type InputOptions = { takeover?: boolean };
type ScreenshotOptions = { silent?: boolean };
type ScreenshotResult = Pick<
	ComputerScreenshot,
	"path" | "width" | "height" | "coordinateWidth" | "coordinateHeight" | "region" | "screenLocked" | "covered"
>;
type MenuOptions = { menu?: string[] };
type ClickOptions = InputOptions & MenuOptions & { button?: string; count?: number; modifiers?: string[] };
type DragOptions = InputOptions & { button?: string; modifiers?: string[]; keys?: string[] };
type ScrollOptions = InputOptions & { dx?: number; dy?: number };
type AxOptions = Pick<AxSnapshotOptions, "all" | "maxDepth">;
type HoldOptions = Pick<NativeHoldOptions, "duration" | "takeover">;
type HoldMouseOptions = Pick<NativeHoldOptions, "duration" | "button" | "keys" | "takeover">;
type ControlAcquireOptions = { reason: string };
type ObservationResult = ScreenshotResult & { ax: string; nodeCount: number; truncated: boolean };
type Bounds = { x: number; y: number; width: number; height: number };
type WindowListing = { windows: DesktopWindow[]; matches: DesktopWindow[]; appPids?: ReadonlySet<number> };

// Option names each helper accepts, in the order its unknown-option error lists them.
const inputKeys = ["takeover"] satisfies Array<keyof InputOptions>;
const screenshotKeys = ["silent"] satisfies Array<keyof ScreenshotOptions>;
const menuKeys = ["menu"] satisfies Array<keyof MenuOptions>;
const clickKeys = ["takeover", "menu", "button", "count", "modifiers"] satisfies Array<keyof ClickOptions>;
const doubleClickKeys = ["takeover", "menu", "button", "modifiers"] satisfies Array<keyof ClickOptions>;
const dragKeys = ["takeover", "button", "modifiers", "keys"] satisfies Array<keyof DragOptions>;
const scrollKeys = ["takeover", "dx", "dy"] satisfies Array<keyof ScrollOptions>;
const axKeys = ["all", "maxDepth"] satisfies Array<keyof AxOptions>;
const observeKeys = ["silent", ...axKeys];
const holdKeysKeys = ["duration", "takeover"] satisfies Array<keyof HoldOptions>;
const holdMouseKeys = ["duration", "button", "keys", "takeover"] satisfies Array<keyof HoldMouseOptions>;
const windowListFilterKeys = ["id", "app", "title"] satisfies Array<keyof WindowFilter>;
const windowFilterKeys = [...windowListFilterKeys, "wait"];
const applicationQueryKeys = ["query", "runningOnly"] satisfies Array<keyof ApplicationQuery>;
const applicationOpenKeys = ["activate", "reveal", "app"] satisfies Array<keyof ApplicationOpenOptions>;
const axQueryKeys = ["role", "title", "value", "limit"] satisfies Array<keyof AxQuery>;
const axSelectTextKeys = ["prefix", "suffix", "select"] satisfies Array<keyof AxSelectTextOptions>;
const waitPredicateKeys = ["timeout", "interval"] satisfies Array<keyof WaitPredicateOptions>;
const controlAcquireKeys = ["reason"] satisfies Array<keyof ControlAcquireOptions>;

type PendingTool = { resolve(value: unknown): void; reject(reason?: unknown): void };
interface ActiveRun {
	id: string;
	acknowledgedEscapeStops: number;
	ac: AbortController;
	signal: AbortSignal;
	pendingTools: Map<string, PendingTool>;
	displayTurn?: number;
	escapeStop?: ToolError;
}

interface ComputerRunContext {
	signal: AbortSignal;
	readOnly: boolean;
	snapshot: ComputerSessionSnapshot;
	output: RunOutput;
	backgroundMoveNote: boolean;
	confirmControl(reason: string): Promise<ControlVerdict>;
	screenshots: ComputerScreenshot[];
}

type RunContextAccessor = () => ComputerRunContext;

function expandTilde(filePath: string): string {
	if (filePath === "~") return os.homedir();
	if (filePath.startsWith("~/") || filePath.startsWith(`~${path.sep}`)) {
		return path.join(os.homedir(), filePath.slice(2));
	}
	return filePath;
}

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function errorPayload(error: unknown): RunErrorPayload {
	if (!(error instanceof Error)) return { name: "Error", message: String(error), isToolError: false, isAbort: false };
	const isAbort = error instanceof ToolAbortError;
	const isToolError = !isAbort && error instanceof ToolError;
	return { name: error.name, message: error.message, stack: error.stack, isToolError, isAbort };
}

function replyError(payload: RunErrorPayload): Error {
	if (payload.isAbort) {
		const error = new ToolAbortError(payload.message || "Tool call aborted");
		if (payload.stack) error.stack = payload.stack;
		return error;
	}
	const error = new (payload.isToolError ? ToolError : Error)(payload.message);
	if (payload.name) error.name = payload.name;
	if (payload.stack) error.stack = payload.stack;
	return error;
}

function nativeError(error: unknown): ToolError {
	return new ToolError(error instanceof Error ? error.message : String(error));
}

async function nativeCall<T>(signal: AbortSignal, call: () => T | Promise<T>): Promise<T> {
	throwIfAborted(signal);
	try {
		const value = await call();
		throwIfAborted(signal);
		return value;
	} catch (error) {
		throwIfAborted(signal);
		if (error instanceof ToolAbortError) throw error;
		throw nativeError(error);
	}
}

function nativeRead<T>(getContext: RunContextAccessor, call: () => T | Promise<T>): Promise<T> {
	return nativeCall(getContext().signal, call);
}

function pointerOptions(options?: ClickOptions | DragOptions | InputOptions): PointerOptions {
	const { button, count, modifiers, keys, menu, takeover }: Partial<ClickOptions & DragOptions> = options ?? {};
	const mapped: PointerOptions = {};
	if (button !== undefined) mapped.button = button;
	if (count !== undefined) mapped.count = count;
	if (modifiers !== undefined) mapped.modifiers = modifiers;
	if (keys !== undefined) mapped.keys = keys;
	if (menu !== undefined) mapped.menu = menuOption({ menu });
	if (takeover !== undefined) mapped.takeover = takeover;
	return mapped;
}

function menuOption(options?: MenuOptions): string[] | undefined {
	if (options?.menu === undefined) return undefined;
	validateKeys(options.menu, "menu path");
	return options.menu;
}

function isMenuOptions(value: unknown): value is MenuOptions {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function chordKeys(chord: unknown): string[] {
	const keys =
		typeof chord === "string"
			? chord
					.split("+")
					.map(key => key.trim())
					.filter(Boolean)
			: chord;
	if (!isStringList(keys) || keys.length === 0) {
		throw new ToolError(
			`press(chord) requires a key chord such as "cmd+shift+p" or ["cmd", "shift", "p"], got ${describeArgument(chord)}`,
		);
	}
	return keys;
}

function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string" && item.trim() !== "");
}

function validateKeys(value: unknown, label: string): asserts value is string[] {
	if (!isStringList(value) || value.length === 0) {
		throw new ToolError(`${label} requires a non-empty array of non-empty strings`);
	}
}

function describeArgument(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	return typeof value === "string" ? JSON.stringify(value) : typeof value;
}

function validateString(value: unknown, call: string, options?: { nonEmpty?: boolean }): asserts value is string {
	if (typeof value === "string" && (!options?.nonEmpty || value.trim())) return;
	throw new ToolError(
		`${call} requires ${options?.nonEmpty ? "a non-empty string" : "a string"}, got ${describeArgument(value)}`,
	);
}

function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) {
		const text = String(value);
		if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
			throw new ToolError(
				`setValue(value) got ${text}, a whole number past 2^53 that a number argument cannot hold exactly; pass it as text in digits, such as "9007199254740993"`,
			);
		}
		if (text.includes("e")) {
			throw new ToolError(
				`setValue(value) got ${text}, a number that prints with an exponent; pass it as text in digits, such as "0.0000001"`,
			);
		}
		return text;
	}
	throw new ToolError(
		`setValue(value) requires a string or a finite number, got ${typeof value === "number" ? String(value) : describeArgument(value)}`,
	);
}

function menuPath(method: string, args: unknown[], options?: { allowEmpty?: boolean }): string[] {
	const resolved: unknown[] = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
	if (isStringList(resolved) && (options?.allowEmpty || resolved.length > 0)) return resolved;
	let got = "no path";
	if (args.length > 0) {
		const shown = args.length === 1 ? args[0] : args;
		try {
			got = JSON.stringify(shown) ?? describeArgument(shown);
		} catch {
			got = describeArgument(shown);
		}
	}
	throw new ToolError(
		`${method} requires a menu path of non-empty titles: one title ("File"), an array (["File", "Export…"]), or separate titles ("File", "Export…"); got ${got}`,
	);
}

function validateHold(duration: unknown): void {
	if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0 || duration > 100) {
		throw new ToolError("duration must be seconds in the range 0..100");
	}
}

function strictObject(value: unknown, allowed: string[], label: string): asserts value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ToolError(`${label} must be an object with only: ${allowed.join(", ")}`);
	}
	const message = unknownOptionsMessage(value, allowed, label);
	if (message) throw new ToolError(message);
}

function strictOptions(value: unknown, keys: string[], label: string): void {
	if (value != null) strictObject(value, keys, label);
}

function windowWait(wait: unknown): number {
	if (wait === undefined) return 0;
	if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0 || wait > MAX_WINDOW_WAIT_MS) {
		const got = typeof wait === "number" ? String(wait) : describeArgument(wait);
		throw new ToolError(`window({ wait }) takes milliseconds from 0 to ${MAX_WINDOW_WAIT_MS}; got ${got}`);
	}
	return wait;
}

function guardRun(context: ComputerRunContext, method: string): void {
	if (context.readOnly) throw new ToolError(`read-only run: '${method}' requires read_only: false`);
	throwIfAborted(context.signal);
}

type Fallback = { takeover: true; returnFocus: true };
const FALLBACK: Fallback = { takeover: true, returnFocus: true };
type InputTarget = { window: string; pid?: number } | "element" | "screen";
const BACKGROUND_UNAVAILABLE = "BackgroundUnavailable: ";
const UNSENT_CLAUSE = /(?:;|,? so) (?:nothing|no input) was sent$/;
const RAISE_ROUTE =
	"Background input and screenshots reach a covered window, so no raise is needed (on X11 its screenshot needs a compositing manager; win.ax() reads it either way).";
const OPEN_ROUTE = "Use press() on a button that does the same, or tell the user the step needs their screen.";
const DRAG_SELECTION_PREVIEW_CHARS = 24;

function nativeActionKey(action: string): string {
	const name = action
		.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
		.replace(/[A-Z]/g, letter => letter.toLowerCase());
	if (name === "show_menu") return "axshowmenu";
	return name.startsWith("ax") ? name : `ax${name}`;
}

function refuseForeground(
	context: ComputerRunContext,
	call: string,
	effect: string,
	route: string,
	target?: string,
): void {
	if (context.snapshot.takeover !== "refuse") return;
	const to = target === undefined ? "" : ` to ${target}`;
	throw new ToolError(
		`${BACKGROUND_UNAVAILABLE}${call} would ${effect}, and the user's computer.takeover setting is "refuse", which keeps the agent in the background; nothing was sent${to}. ${route}`,
	);
}

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;

async function sessionPath(value: string, cwd: string, listed: (value: string) => Promise<boolean>): Promise<string> {
	if (value === "~" || value.startsWith("~/") || value.startsWith(`~${path.sep}`))
		return path.resolve(expandTilde(value));
	if (path.isAbsolute(value) || URL_SCHEME.test(value)) return value;
	const local = path.resolve(cwd, value);
	const written = value.startsWith(".") || value.includes("/") || value.includes(path.sep);
	if (!written && !(await entryExists(local))) return value;
	return (await listed(value)) ? value : local;
}

async function entryExists(local: string): Promise<boolean> {
	try {
		await fs.lstat(local);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

const MENU_ROUTE =
	"Use the window's menu bar with win.menu.select(...), or an element action such as press(), instead.";
const MENU_BAR_ROUTE = "Use an accessibility element action such as press(), or tell the user the step needs their screen.";
const MENU_TREE_LIMIT = 150;
const MENU_TREE_SKIPPABLE = ["AxFailed:", BACKGROUND_UNAVAILABLE, "InvalidTarget:"];
const MENU_CONTROL_ROLES = ["AXPopUpButton", "AXMenuButton"];
const MENU_CONTROL_ROUTE =
	"Its options are chosen only through that menu: use the window's menu bar with win.menu.select(...) if it has the same command, or tell the user the step needs their screen.";

function keysMayOpenMenu(keys: readonly string[]): boolean {
	return keys.some(entry =>
		entry
			.split("+")
			.some(part => ["space", "up", "arrowup", "down", "arrowdown"].includes(part.trim().toLowerCase())),
	);
}

const backgroundMoveNoted = new WeakSet<NativeDesktopSession>();

async function gateMenu(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	call: string,
	menu: string,
	route: string,
	target: string,
): Promise<void> {
	if (session.capabilities.backend !== "quartz") return;
	if (context.snapshot.takeover === "refuse") {
		refuseForeground(context, call, `open ${menu}, which takes the user's keyboard while it is open`, route, target);
	}
	await ensureForegroundControl(session, context, `${call} on ${target}`);
}

async function gateControlMenu(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	call: string,
	role: string,
	target: string,
): Promise<void> {
	if (!MENU_CONTROL_ROLES.includes(role)) return;
	await gateMenu(session, context, `${call} on an ${role}`, "its menu", MENU_CONTROL_ROUTE, target);
}

async function gatePointer(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	method: string,
	native: Pick<PointerOptions, "button" | "modifiers" | "keys" | "menu" | "refuseMenu">,
	target: string,
	role?: string,
): Promise<void> {
	const { button, modifiers, keys, menu } = native;
	const pressed = typeof button === "string" ? button.trim().toLowerCase() : "left";
	const control = [modifiers, keys].some(
		list =>
			Array.isArray(list) &&
			list.some(
				entry =>
					typeof entry === "string" &&
					entry.split("+").some(key => ["ctrl", "control"].includes(key.trim().toLowerCase())),
			),
	);
	if (pressed === "right") {
		await gateMenu(session, context, `${method} with button: "right"`, "a context menu", MENU_ROUTE, target);
	} else if (pressed === "left" && control) {
		await gateMenu(session, context, `${method} with Control held`, "a context menu", MENU_ROUTE, target);
	} else if (pressed === "left" && role !== undefined) {
		await gateControlMenu(session, context, method, role, target);
	}
	if (menu !== undefined) await gateMenu(session, context, `${method} with menu`, "a menu", MENU_ROUTE, target);
	if (
		session.capabilities.backend === "quartz" &&
		(context.snapshot.takeover === "refuse" || !session.controlState().active)
	) {
		native.refuseMenu = true;
	}
}

const MENU_CONTROL_REFUSAL =
	/^BackgroundUnavailable: (the .+, which (?:lands|starts) on a menu button or popup button,) would open its menu; nothing was sent$/;

async function appNames(session: NativeDesktopSession, signal: AbortSignal): Promise<Map<number, string>> {
	try {
		const windows = await nativeCall(signal, () => session.listWindows());
		return new Map(windows.flatMap(window => (window.pid === undefined ? [] : [[window.pid, window.app]])));
	} catch (error) {
		if (error instanceof ToolAbortError) throw error;
		return new Map();
	}
}

async function focusReport(
	session: NativeDesktopSession,
	signal: AbortSignal,
	report: DesktopFocusReturn | null | undefined | void,
	target?: number,
): Promise<string> {
	if (!report || report.frontPid == null) return "focus was not confirmed afterwards";
	const { frontPid, previousPid, handedBack } = report;
	const keyboard: `${DesktopKeyboardReturn}` | undefined = report.keyboard;
	const names = await appNames(session, signal);
	const name = (pid: number) => names.get(pid) ?? `pid ${pid}`;
	const front = name(frontPid);
	if (previousPid == null) return `focus is on ${front}`;
	if (keyboard === "leftAsChosen") return `focus is on ${front}, left as the user chose`;
	const user = name(previousPid);
	if (frontPid === previousPid) {
		switch (keyboard) {
			case "handedBack":
				return `handed the keyboard back to ${front}'s window`;
			case "notSent":
				return handedBack
					? `handed the front back to ${front} but not its window's keyboard: macOS refused the hand-back or the user's last input was still being read`
					: `focus is on ${front}; macOS refused the hand-back or the user's last input was still being read, so nothing was sent to its window`;
			case "frontOnly":
				return `handed the front back to ${front}, which shows no window`;
			case "kept":
				return `focus is on ${front}`;
		}
		return handedBack ? `focus returned to ${front}` : `focus is on ${front}`;
	}
	if (keyboard === "handedBack") return `handed the keyboard back to ${user}'s window, but ${front} is now front`;
	if (handedBack) return `focus was handed back to ${user}, but ${front} is now front`;
	if (frontPid === target) return `focus stayed on ${front}; it did not return to ${user}`;
	return `focus is on ${front}; it did not return to ${user}`;
}

async function sendType<O extends InputOptions>(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	native: O,
	call: (options: O) => TypeCall,
	target: InputTarget,
): Promise<void> {
	let unconfirmed: string | undefined;
	await sendInput(
		session,
		context,
		"type",
		native,
		async options => {
			const result = await call(options);
			unconfirmed = result?.unconfirmed;
			return result?.focusReturn;
		},
		target,
		() => !unconfirmed,
	);
	if (unconfirmed)
		context.output.push({
			type: "text",
			text: `type sent the text but could not confirm it arrived: ${unconfirmed}`,
		});
}

async function takesOver(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	target: InputTarget,
): Promise<boolean> {
	const mode = context.snapshot.takeover;
	if (target === "screen" || modelChoosesTakeover(mode) || !session.capabilities.takeover) return false;
	if (mode === "always") return true;
	if (target === "element") return false;
	const windows = await nativeCall(context.signal, () => session.listWindows());
	return windows.some(entry => entry.id === target.window && entry.focused);
}

async function ensureForegroundControl(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	operation: string,
): Promise<void> {
	if (session.controlState().active) return;
	const verdict = await context.confirmControl(`Foreground desktop takeover for ${operation}`);
	throwIfAborted(context.signal);
	if (verdict !== "approved") {
		throw new ToolError(`PermissionDenied: Foreground desktop takeover was not approved (${verdict}) for ${operation}`);
	}
	await nativeCall(context.signal, () => session.acquireControl());
}

async function sendInput<O extends InputOptions>(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	method: string,
	native: O,
	call: (options: O) => InputCall,
	target: InputTarget,
	confirmed: () => boolean = () => true,
): Promise<void> {
	const { takeover } = native;
	const send = (fallback?: Fallback) => call({ ...native, ...fallback });
	const mode = context.snapshot.takeover;
	if (takeover !== undefined && !modelChoosesTakeover(mode)) {
		throw new ToolError(
			`${method} with takeover: ${takeover}: the user's computer.takeover setting is "${mode}", under which omp decides when input takes over; nothing was sent. Call it without takeover.`,
		);
	}
	if (takeover === undefined && (await takesOver(session, context, target))) {
		await ensureForegroundControl(session, context, `${method} (${mode} takeover)`);
		await nativeCall(context.signal, () => send(FALLBACK));
		return;
	}
	if (takeover === true) {
		refuseForeground(
			context,
			`${method} with takeover: true`,
			"bring its application to the front and take the user's keyboard and pointer",
			"Call it without takeover: window input runs in the background.",
		);
		await ensureForegroundControl(session, context, `${method} (takeover: true)`);
	} else if (target === "screen") {
		await ensureForegroundControl(session, context, `${method} on desktop/display`);
	}
	try {
		await nativeCall(context.signal, () => send());
		return;
	} catch (error) {
		if (!(error instanceof ToolError) || !error.message.startsWith(BACKGROUND_UNAVAILABLE)) throw error;
		let bgError: ToolError = error;
		const refuse = mode === "refuse";
		const menuControl = MENU_CONTROL_REFUSAL.exec(bgError.message);
		if (menuControl) {
			if (refuse) {
				refuseForeground(
					context,
					menuControl[1],
					"open its menu, which takes the user's keyboard while it is open",
					MENU_CONTROL_ROUTE,
				);
			}
			await ensureForegroundControl(session, context, `${method} (opening menu)`);
			try {
				await nativeCall(context.signal, () => call({ ...native, refuseMenu: undefined }));
				return;
			} catch (retryErr) {
				if (!(retryErr instanceof ToolError) || !retryErr.message.startsWith(BACKGROUND_UNAVAILABLE)) {
					throw retryErr;
				}
				bgError = retryErr;
			}
		}
		if (takeover !== undefined) throw bgError;
		const why = bgError.message.slice(BACKGROUND_UNAVAILABLE.length).replace(UNSENT_CLAUSE, "");
		if (refuse) {
			throw new ToolError(
				`${bgError.message}; the user's computer.takeover setting is "refuse", which keeps the agent in the background, so no takeover happened`,
			);
		}
		if (!session.capabilities.takeover) {
			throw new ToolError(`${bgError.message}; this desktop backend has no takeover, so no takeover happened`);
		}
		await ensureForegroundControl(session, context, `${method} (fallback takeover)`);
		let report: DesktopFocusReturn | null | undefined | void;
		try {
			report = await nativeCall(context.signal, () => send(FALLBACK));
		} catch (rerun) {
			if (rerun instanceof ToolAbortError) throw rerun;
			const message = rerun instanceof Error ? rerun.message : String(rerun);
			const [, code, detail] = /^(\w+): ([\s\S]*)$/.exec(message) ?? [];
			const failed = code === undefined ? message : detail;
			throw new ToolError(
				`${code === undefined ? "" : `${code}: `}${method} fell back to takeover because ${why}, and the takeover failed: ${failed}`,
			);
		}
		const pid = typeof target === "object" ? target.pid : undefined;
		const focus = await focusReport(session, context.signal, report, pid);
		context.output.push({
			type: "text",
			text: `${method} ran in takeover because ${why}; the input was ${confirmed() ? "delivered" : "sent"}, and ${focus}`,
		});
	}
}

async function captureScreenshot(
	session: NativeDesktopSession,
	getContext: RunContextAccessor,
	target: string,
	options?: ScreenshotOptions,
	region?: CaptureRegion,
): Promise<ScreenshotResult> {
	strictOptions(options, screenshotKeys, "screenshot");
	const context = getContext();
	const caps = { maxWidth: context.snapshot.captureMaxWidth, maxHeight: context.snapshot.captureMaxHeight };
	const frame = await nativeCall(context.signal, () =>
		region === undefined ? session.capture(target, caps) : session.captureRegion(target, region, caps),
	);
	return await emitScreenshot(context, frame, options);
}

function treeText(snapshot: { text: string; covered?: boolean }): string {
	if (!snapshot.covered) return snapshot.text;
	return snapshot.text ? `${snapshot.text}\n${COVERED_TREE_NOTICE}` : COVERED_TREE_NOTICE;
}

async function emitScreenshot(
	context: ComputerRunContext,
	frame: DesktopCapture,
	options?: ScreenshotOptions,
): Promise<ScreenshotResult> {
	const destination = path.join(os.tmpdir(), `omp-computer-${crypto.randomUUID()}.png`);
	await Bun.write(destination, frame.data);
	throwIfAborted(context.signal);
	const result: ScreenshotResult = {
		path: destination,
		width: frame.width,
		height: frame.height,
		coordinateWidth: frame.coordinateWidth,
		coordinateHeight: frame.coordinateHeight,
		...(frame.region ? { region: frame.region } : {}),
	};
	if (frame.screenLocked) result.screenLocked = true;
	if (frame.covered) result.covered = true;
	context.screenshots.push({
		...result,
		sourceWidth: frame.sourceWidth,
		sourceHeight: frame.sourceHeight,
		target: frame.target,
	});
	if (!options?.silent) {
		const scaled = frame.width !== frame.sourceWidth || frame.height !== frame.sourceHeight;
		const dimensions = `${frame.width}×${frame.height}${scaled ? ` (scaled from ${frame.sourceWidth}×${frame.sourceHeight})` : ""}`;
		const coordinates = `coordinateWidth=${frame.coordinateWidth} coordinateHeight=${frame.coordinateHeight}`;
		const captured = frame.region
			? `zoom ${frame.target} ${dimensions}; region=${JSON.stringify(frame.region)}; ${coordinates}; use the base full screenshot coordinates for input, not zoom pixels → ${destination}`
			: `screenshot ${frame.target} ${dimensions}; ${coordinates} → ${destination}`;
		const notes = [
			...(frame.screenLocked ? [screenLockedCaptureNotice()] : []),
			...(frame.covered ? [COVERED_CAPTURE_NOTICE] : []),
		];
		context.output.push({ type: "text", text: [captured, ...notes].join("\n") });
		context.output.push({
			type: "image",
			data: Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength).toString("base64"),
			mimeType: "image/png",
			detail: "original",
		});
	}
	return result;
}

type ElementCheck = (getContext: RunContextAccessor, args: unknown[]) => void;

const ELEMENT_CHECKS = {
	setValue: (getContext, [value]) => {
		guardRun(getContext(), "setValue");
		valueText(value);
	},
	selectText: (getContext, [text, options]) => {
		strictOptions(options, axSelectTextKeys, "selectText");
		guardRun(getContext(), "selectText");
		validateString(text, "selectText(text)");
	},
	perform: (getContext, [action, options]) => {
		strictOptions(options, menuKeys, "perform");
		guardRun(getContext(), "perform");
		validateString(action, "perform(action)", { nonEmpty: true });
	},
	press: (getContext, [chord, options]) => {
		const menuForm = chord === undefined || isMenuOptions(chord);
		strictOptions(options, menuForm ? [] : inputKeys, "press");
		if (isMenuOptions(chord)) strictOptions(chord, menuKeys, "press");
		guardRun(getContext(), "press");
		if (!menuForm) chordKeys(chord);
	},
	type: (getContext, [text, options]) => {
		strictOptions(options, inputKeys, "type");
		guardRun(getContext(), "type");
		validateString(text, "type(text)");
	},
	click: (_, [options]) => strictOptions(options, clickKeys, "click"),
	doubleClick: (_, [options]) => strictOptions(options, doubleClickKeys, "doubleClick"),
} satisfies Record<string, ElementCheck>;

class El {
	readonly ref: string;
	readonly role: string;
	readonly nativeRole: string;
	readonly title?: string;
	readonly description?: string;
	readonly enabled: boolean;
	readonly focused: boolean;
	readonly childCount: number;
	readonly #session: NativeDesktopSession;
	readonly #getContext: RunContextAccessor;

	constructor(session: NativeDesktopSession, getContext: RunContextAccessor, node: AxNode) {
		this.#session = session;
		this.#getContext = getContext;
		this.ref = node.ref;
		this.role = node.role;
		this.nativeRole = node.nativeRole;
		this.title = node.title;
		this.description = node.description;
		this.enabled = node.enabled;
		this.focused = node.focused;
		this.childCount = node.childCount;
	}

	#node(): Promise<AxNode> {
		return nativeRead(this.#getContext, () => this.#session.axNode(this.ref));
	}

	#wrap = (node: AxNode): El => new El(this.#session, this.#getContext, node);

	async #input(
		method: string,
		options: ClickOptions | InputOptions | undefined,
		call: (options: PointerOptions) => InputCall,
		count?: number,
	): Promise<void> {
		const context = this.#getContext();
		guardRun(context, method);
		const native = pointerOptions(options);
		if (count !== undefined) native.count = count;
		if (method !== "press") {
			await gatePointer(this.#session, context, method, native, `element ${this.ref}`, this.nativeRole);
		} else if (
			this.#session.capabilities.backend === "quartz" &&
			(context.snapshot.takeover === "refuse" || !this.#session.controlState().active)
		) {
			native.refuseMenu = true;
		}
		await sendInput(this.#session, context, method, native, call, "element");
	}

	async value(): Promise<string | undefined> {
		return (await this.#node()).value;
	}

	async setValue(value: string | number): Promise<void> {
		ELEMENT_CHECKS.setValue(this.#getContext, [value]);
		const context = this.#getContext();
		if (this.nativeRole === "AXPopUpButton")
			await gateControlMenu(this.#session, context, "setValue()", this.nativeRole, `element ${this.ref}`);
		await nativeCall(context.signal, () => this.#session.axSetValue(this.ref, valueText(value)));
	}

	async selectText(text: string, options?: AxSelectTextOptions): Promise<AxTextSelection> {
		ELEMENT_CHECKS.selectText(this.#getContext, [text, options]);
		return await nativeRead(this.#getContext, () => this.#session.axSelectText(this.ref, text, options));
	}

	async bounds(): Promise<Bounds | null> {
		const { x, y, width, height } = await this.#node();
		if (x === undefined || y === undefined || width === undefined || height === undefined) return null;
		return { x, y, width, height };
	}

	async attributes(): Promise<Record<string, string>> {
		return Object.fromEntries(await nativeRead(this.#getContext, () => this.#session.axAttributes(this.ref)));
	}

	async actions(): Promise<string[]> {
		return (await this.#node()).actions ?? [];
	}

	async perform(action: string, options?: MenuOptions): Promise<void> {
		ELEMENT_CHECKS.perform(this.#getContext, [action, options]);
		const context = this.#getContext();
		const session = this.#session;
		const call = `perform(${JSON.stringify(action)})`;
		const target = `element ${this.ref}`;
		const native = nativeActionKey(action);
		if (native === "axraise") {
			refuseForeground(context, call, "bring the window's application to the front", RAISE_ROUTE, target);
		}
		if (session.capabilities.backend === "quartz" && native === "axopen") {
			refuseForeground(
				context,
				call,
				"bring the window's application to the front, as it can on an item in an Open panel even when the action fails",
				OPEN_ROUTE,
				target,
			);
		}
		const menu = menuOption(options);
		if (native === "axshowmenu") await gateMenu(session, context, call, "a context menu", MENU_ROUTE, target);
		if (menu !== undefined) await gateMenu(session, context, "perform with menu", "a menu", MENU_ROUTE, target);
		if (native === "axpress") await gateControlMenu(session, context, call, this.nativeRole, target);
		if (native === "axraise" || (session.capabilities.backend === "quartz" && native === "axopen")) {
			await ensureForegroundControl(session, context, call);
		}
		const sent = session.capabilities.backend === "quartz" ? native : action;
		await nativeCall(context.signal, () => session.axPerform(this.ref, sent, menu));
	}

	async press(chord?: string | string[] | MenuOptions, options?: InputOptions): Promise<void> {
		ELEMENT_CHECKS.press(this.#getContext, [chord, options]);
		if (chord !== undefined && !isMenuOptions(chord)) {
			const keys = chordKeys(chord);
			if (keysMayOpenMenu(keys)) {
				await gateControlMenu(this.#session, this.#getContext(), "press()", this.nativeRole, `element ${this.ref}`);
			}
			await this.#input("press", options, opts => this.#session.axKeyChord(this.ref, keys, opts));
			return;
		}
		const context = this.#getContext();
		const menu = menuOption(chord);
		if (menu !== undefined)
			await gateMenu(this.#session, context, "press with menu", "a menu", MENU_ROUTE, `element ${this.ref}`);
		await gateControlMenu(this.#session, context, "press()", this.nativeRole, `element ${this.ref}`);
		await nativeCall(context.signal, () => this.#session.axPerform(this.ref, "press", menu));
	}

	async type(text: string, options?: InputOptions): Promise<void> {
		ELEMENT_CHECKS.type(this.#getContext, [text, options]);
		const context = this.#getContext();
		const call = (opts: PointerOptions) => this.#session.axType(this.ref, text, opts);
		await sendType(this.#session, context, pointerOptions(options), call, "element");
	}

	async click(options?: ClickOptions): Promise<void> {
		ELEMENT_CHECKS.click(this.#getContext, [options]);
		await this.#input("click", options, opts => this.#session.axClick(this.ref, opts));
	}

	async doubleClick(options?: Omit<ClickOptions, "count">): Promise<void> {
		ELEMENT_CHECKS.doubleClick(this.#getContext, [options]);
		await this.#input("doubleClick", options, opts => this.#session.axClick(this.ref, opts), 2);
	}

	async focus(): Promise<void> {
		const context = this.#getContext();
		guardRun(context, "focus");
		if (this.#session.capabilities.backend !== "quartz") {
			refuseForeground(
				context,
				"focus()",
				"move the user's keyboard focus to this element",
				"Use setValue(), press() or another AX action, which need no focus.",
				`element ${this.ref}`,
			);
			await ensureForegroundControl(this.#session, context, `element(${this.ref}).focus()`);
		}
		await nativeCall(context.signal, () => this.#session.axFocus(this.ref));
	}

	async parent(): Promise<El | null> {
		const node = await nativeRead(this.#getContext, () => this.#session.axParent(this.ref));
		return node ? this.#wrap(node) : null;
	}

	async children(): Promise<El[]> {
		return (await nativeRead(this.#getContext, () => this.#session.axChildren(this.ref))).map(this.#wrap);
	}
}

const ELEMENT_FIELDS = ["ref", "role", "nativeRole", "title", "description", "enabled", "focused", "childCount"];
const ELEMENT_METHODS = Object.getOwnPropertyNames(El.prototype).filter(method => method !== "constructor");

function foundElements(elements: El[]): El[] {
	const pickOne = (member: string): TypeError =>
		new TypeError(
			`find() returns an array (length ${elements.length}), not one element, so it has no ${member}; pick one first: const [el] = await win.find(query)`,
		);
	for (const method of ELEMENT_METHODS) {
		Object.defineProperty(elements, method, {
			value: () => {
				throw pickOne(`${method}()`);
			},
		});
	}
	for (const field of ELEMENT_FIELDS) {
		Object.defineProperty(elements, field, {
			get: () => {
				throw pickOne(field);
			},
		});
	}
	return elements;
}

class ElRef implements PromiseLike<El> {
	readonly ref: string;
	readonly #getContext: RunContextAccessor;
	readonly #lookup: () => Promise<El>;
	#element?: Promise<El>;

	constructor(ref: string, getContext: RunContextAccessor, lookup: () => Promise<El>) {
		this.ref = ref;
		this.#getContext = getContext;
		this.#lookup = lookup;
	}

	#resolve(): Promise<El> {
		this.#element ??= this.#lookup();
		return this.#element;
	}

	then<A = El, B = never>(
		onFulfilled?: ((element: El) => A | PromiseLike<A>) | null,
		onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
	): Promise<A | B> {
		return this.#resolve().then(onFulfilled, onRejected);
	}

	catch<B = never>(onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<El | B> {
		return this.#resolve().catch(onRejected);
	}

	finally(onFinally?: (() => void) | null): Promise<El> {
		return this.#resolve().finally(onFinally);
	}

	static {
		const checks: Partial<Record<string, ElementCheck>> = ELEMENT_CHECKS;
		for (const method of ELEMENT_METHODS) {
			Object.defineProperty(ElRef.prototype, method, {
				configurable: true,
				writable: true,
				async value(this: ElRef, ...args: unknown[]): Promise<unknown> {
					checks[method]?.(this.#getContext, args);
					const element = await this.#resolve();
					return await Reflect.apply(Reflect.get(element, method), element, args);
				},
			});
		}
	}
}

class WindowAccess {
	readonly id: string;
	readonly #session: NativeDesktopSession;
	readonly #getContext: RunContextAccessor;

	constructor(session: NativeDesktopSession, getContext: RunContextAccessor, id: string) {
		this.#session = session;
		this.#getContext = getContext;
		this.id = id;
	}

	get menu() {
		return {
			items: async (...pathArgs: string[] | [path?: string | string[]]): Promise<MenuItem[]> => {
				const context = this.#getContext();
				guardRun(context, "menu.items");
				const segments =
					pathArgs.length <= 1 && pathArgs[0] === undefined
						? undefined
						: menuPath("menu.items", pathArgs, { allowEmpty: true });
				await gateMenu(
					this.#session,
					context,
					"menu.items()",
					"the window's menu context",
					MENU_BAR_ROUTE,
					`window ${this.id}`,
				);
				const items = await nativeCall(context.signal, () => this.#session.menuItems(this.id, segments));
				return segments?.length ? await this.#menuTree(items, context.signal) : items;
			},
			select: async (...pathArgs: [string, ...string[]] | [string[]]): Promise<void> => {
				const context = this.#getContext();
				guardRun(context, "menu.select");
				const segments = menuPath("menu.select", pathArgs);
				await gateMenu(
					this.#session,
					context,
					"menu.select()",
					"the window's menu context",
					MENU_BAR_ROUTE,
					`window ${this.id}`,
				);
				await nativeCall(context.signal, () => this.#session.menuSelect(this.id, segments));
			},
		};
	}

	async #menuTree(items: MenuItem[], signal: AbortSignal): Promise<MenuItem[]> {
		const listed: MenuItem[] = [];
		let budget = MENU_TREE_LIMIT - items.length;
		const visit = async (level: MenuItem[]): Promise<void> => {
			for (const item of level) {
				listed.push(item);
				if (!item.hasSubmenu || !item.enabled || budget <= 0) continue;
				let children: MenuItem[];
				try {
					children = await nativeCall(signal, () => this.#session.menuItems(this.id, item.path));
				} catch (error) {
					if (error instanceof ToolError && MENU_TREE_SKIPPABLE.some(code => error.message.startsWith(code))) {
						budget = 0;
						continue;
					}
					throw error;
				}
				if (children.length > budget) continue;
				budget -= children.length;
				await visit(children);
			}
		};
		await visit(items);
		return listed;
	}

	async ax(options?: AxOptions): Promise<string> {
		strictOptions(options, axKeys, "ax");
		return treeText(await nativeRead(this.#getContext, () => this.#session.axSnapshot(this.id, options)));
	}

	async find(query: AxQuery): Promise<El[]> {
		strictOptions(query, axQueryKeys, "find");
		const nodes = await nativeRead(this.#getContext, () => this.#session.axQuery(this.id, query));
		return foundElements(nodes.map(node => new El(this.#session, this.#getContext, node)));
	}
}

const SCREEN_METHODS = [
	"screenshot",
	"zoom",
	"click",
	"doubleClick",
	"move",
	"drag",
	"scroll",
	"type",
	"press",
	"holdKeys",
	"holdMouse",
] as const;

class Win extends WindowAccess {
	readonly app: string;
	readonly title: string;
	readonly pid?: number;
	readonly bounds: Bounds;
	readonly focused: boolean;
	readonly #session: NativeDesktopSession;
	readonly #getContext: RunContextAccessor;

	constructor(session: NativeDesktopSession, getContext: RunContextAccessor, window: DesktopWindow) {
		super(session, getContext, window.id);
		this.#session = session;
		this.#getContext = getContext;
		this.app = window.app;
		this.title = window.title;
		this.pid = window.pid;
		this.bounds = { x: window.x, y: window.y, width: window.width, height: window.height };
		this.focused = window.focused;
	}

	screenHelpers(): Record<(typeof SCREEN_METHODS)[number], unknown> {
		return Object.fromEntries(SCREEN_METHODS.map(method => [method, this[method].bind(this)])) as Record<
			(typeof SCREEN_METHODS)[number],
			unknown
		>;
	}

	screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult> {
		return captureScreenshot(this.#session, this.#getContext, this.id, options);
	}

	zoom(region: CaptureRegion, options?: ScreenshotOptions): Promise<ScreenshotResult> {
		strictOptions(options, screenshotKeys, "zoom");
		if (!region || typeof region !== "object" || Array.isArray(region)) {
			throw new ToolError("zoom requires a region { x, y, width, height } in the last full screenshot's pixels");
		}
		return captureScreenshot(this.#session, this.#getContext, this.id, options, region);
	}

	get #screen(): boolean {
		return this.id === "desktop" || this.id.startsWith("display:");
	}

	#guardInput(method: string): ComputerRunContext {
		const context = this.#getContext();
		guardRun(context, method);
		if (this.#screen) {
			refuseForeground(
				context,
				`${method} on the ${this.id} target`,
				"drive the user's own pointer and keyboard",
				"Send it to a window handle from computer.window(...), which takes input in the background.",
			);
		}
		return context;
	}

	#send<O extends InputOptions>(
		context: ComputerRunContext,
		method: string,
		native: O,
		call: (options: O) => InputCall,
	): Promise<void> {
		const target: InputTarget = this.#screen ? "screen" : { window: this.id, pid: this.pid };
		return sendInput(this.#session, context, method, native, call, target);
	}

	async #press<O extends PointerOptions | NativeHoldOptions>(
		context: ComputerRunContext,
		method: string,
		native: O,
		call: (options: O) => InputCall,
	): Promise<void> {
		await gatePointer(this.#session, context, method, native, `window ${this.id}`);
		return await this.#send(context, method, native, call);
	}

	async click(x: number, y: number, options?: ClickOptions): Promise<void> {
		strictOptions(options, clickKeys, "click");
		const context = this.#guardInput("click");
		await this.#press(context, "click", pointerOptions(options), opts => this.#session.click(this.id, x, y, opts));
	}

	async doubleClick(x: number, y: number, options?: Omit<ClickOptions, "count">): Promise<void> {
		strictOptions(options, doubleClickKeys, "doubleClick");
		const context = this.#guardInput("doubleClick");
		const native = { ...pointerOptions(options), count: 2 };
		await this.#press(context, "doubleClick", native, opts => this.#session.click(this.id, x, y, opts));
	}

	async move(x: number, y: number, options?: InputOptions): Promise<void> {
		strictOptions(options, inputKeys, "move");
		const context = this.#guardInput("move");
		const native = pointerOptions(options);
		let background = native.takeover !== true && !this.#screen;
		await this.#send(context, "move", native, opts => {
			if (opts.takeover) background = false;
			return this.#session.moveMouse(this.id, x, y, opts);
		});
		if (
			background &&
			this.#session.capabilities.backend === "quartz" &&
			!context.backgroundMoveNote &&
			!backgroundMoveNoted.has(this.#session)
		) {
			context.backgroundMoveNote = true;
			const mode = context.snapshot.takeover;
			const note = renderBackgroundMoveNote({
				refuse: mode === "refuse",
				foreground: mode === "foreground",
			});
			context.output.push({ type: "text", text: note });
		}
	}

	async drag(points: Array<[number, number]>, options?: DragOptions): Promise<AxTextSelection | undefined> {
		strictOptions(options, dragKeys, "drag");
		const context = this.#guardInput("drag");
		let selection: AxTextSelection | undefined;
		await this.#press(context, "drag", pointerOptions(options), async opts => {
			const result = await this.#session.drag(
				this.id,
				points.map(([x, y]) => ({ x, y })),
				opts,
			);
			selection = result?.selection;
			return result?.focusReturn;
		});
		if (!selection) return undefined;
		const quoted = truncateText(JSON.stringify(selection.text).slice(1, -1), DRAG_SELECTION_PREVIEW_CHARS);
		context.output.push({
			type: "text",
			text: `drag selected "${quoted}" through accessibility instead of dragging; no mouse input was sent`,
		});
		return selection;
	}

	async scroll(x: number, y: number, options: ScrollOptions = {}): Promise<void> {
		strictOptions(options, scrollKeys, "scroll");
		const context = this.#guardInput("scroll");
		const dx = options.dx ?? 0;
		const dy = options.dy ?? 0;
		const call = (opts: PointerOptions) => this.#session.scroll(this.id, x, y, dx, dy, opts);
		await this.#send(context, "scroll", pointerOptions(options), call);
	}

	async type(text: string, options?: InputOptions): Promise<void> {
		strictOptions(options, inputKeys, "type");
		const context = this.#guardInput("type");
		validateString(text, "type(text)");
		const target: InputTarget = this.#screen ? "screen" : { window: this.id, pid: this.pid };
		const call = (opts: PointerOptions) => this.#session.typeText(this.id, text, opts);
		await sendType(this.#session, context, pointerOptions(options), call, target);
	}

	async press(chord: string | string[], options?: InputOptions): Promise<void> {
		strictOptions(options, inputKeys, "press");
		const context = this.#guardInput("press");
		const keys = chordKeys(chord);
		const native = pointerOptions(options);
		if (
			this.#session.capabilities.backend === "quartz" &&
			(context.snapshot.takeover === "refuse" || !this.#session.controlState().active)
		) {
			native.refuseMenu = true;
		}
		await this.#send(context, "press", native, opts => this.#session.keyChord(this.id, keys, opts));
	}

	async holdKeys(keys: string[], options: HoldOptions): Promise<void> {
		strictOptions(options, holdKeysKeys, "holdKeys");
		const context = this.#guardInput("holdKeys");
		const { duration, takeover } = { ...options };
		validateHold(duration);
		validateKeys(keys, "keys");
		const native: NativeHoldOptions = { duration, takeover };
		if (
			this.#session.capabilities.backend === "quartz" &&
			(context.snapshot.takeover === "refuse" || !this.#session.controlState().active)
		) {
			native.refuseMenu = true;
		}
		await this.#send(context, "holdKeys", native, opts =>
			this.#session.holdKeys(this.id, keys, opts),
		);
	}

	async holdMouse(x: number, y: number, options: HoldMouseOptions): Promise<void> {
		strictOptions(options, holdMouseKeys, "holdMouse");
		const context = this.#guardInput("holdMouse");
		const { duration, button, keys, takeover } = { ...options };
		validateHold(duration);
		if (keys !== undefined) validateKeys(keys, "keys");
		const native: NativeHoldOptions = { duration, button, keys, takeover };
		await this.#press(context, "holdMouse", native, opts => this.#session.holdMouse(this.id, x, y, opts));
	}

	async observe(options?: ScreenshotOptions & AxOptions): Promise<ObservationResult> {
		strictOptions(options, observeKeys, "observe");
		const context = this.#getContext();
		const { captureMaxWidth: maxWidth, captureMaxHeight: maxHeight } = context.snapshot;
		const result = await nativeCall(context.signal, () =>
			this.#session.observe(
				this.id,
				{ maxWidth, maxHeight },
				options && { all: options.all, maxDepth: options.maxDepth },
			),
		);
		const screenshot = await emitScreenshot(context, result.capture, options);
		const ax = treeText(result.accessibility);
		if (!options?.silent) context.output.push({ type: "text", text: ax });
		const { nodeCount, truncated } = result.accessibility;
		return { ...screenshot, ax, nodeCount, truncated };
	}

	async bringToCurrentSpace(): Promise<void> {
		const context = this.#getContext();
		guardRun(context, "bringToCurrentSpace");
		await nativeCall(context.signal, () => this.#session.bringToCurrentSpace(this.id));
	}

	async raise(): Promise<void> {
		const context = this.#getContext();
		guardRun(context, "raise");
		refuseForeground(
			context,
			"raise()",
			"bring the window's application to the front",
			RAISE_ROUTE,
			`window ${this.id}`,
		);
		await ensureForegroundControl(this.#session, context, `window(${this.id}).raise()`);
		await nativeCall(context.signal, () => this.#session.raiseWindow(this.id));
	}

	ref(ref: string): ElRef {
		return elementRef(this.#session, this.#getContext, ref);
	}
}

function elementRef(session: NativeDesktopSession, getContext: RunContextAccessor, ref: string): ElRef {
	validateString(ref, "ref(ref)", { nonEmpty: true });
	return new ElRef(
		ref,
		getContext,
		async () => new El(session, getContext, await nativeRead(getContext, () => session.axNode(ref))),
	);
}

/** Hosts the persistent JavaScript runtime and native desktop session. */
export class ComputerWorkerCore {
	readonly #transport: ComputerWorkerTransport;
	readonly #createSession?: NativeDesktopSessionFactory;
	readonly #unsubscribe: () => void;
	#session?: NativeDesktopSession;
	#sessionInit?: Promise<NativeDesktopSession>;
	#runtime?: JsRuntime;
	#active: ActiveRun | null = null;
	#guarded?: NativeDesktopSession;
	#clipboardWrite: Promise<void> = Promise.resolve();
	readonly #runContexts = new AsyncLocalStorage<ComputerRunContext>();
	#closed = false;
	#releasedTurn = 0;

	constructor(transport: ComputerWorkerTransport, createSession?: NativeDesktopSessionFactory) {
		this.#transport = transport;
		this.#createSession = createSession;
		this.#unsubscribe = transport.onMessage(message => this.handle(message));
		this.#transport.send({ type: "ready" });
	}

	handle(message: ComputerWorkerInbound): void {
		switch (message.type) {
			case "ping":
				this.#transport.send({ type: "pong", id: message.id });
				return;
			case "run":
				void this.#run(message);
				return;
			case "capabilities":
				void this.#capabilities(message);
				return;
			case "abort":
				if (this.#active?.id === message.id) this.#active.ac.abort(new ToolAbortError());
				return;
			case "revoke-control":
				this.#active?.ac.abort(new ToolAbortError("Computer control revoked"));
				this.#session?.cancel();
				this.#transport.send({ type: "control-revoked", id: message.id });
				return;
			case "release-display":
				this.#releasedTurn = Math.max(this.#releasedTurn, message.turn);
				this.#session?.releaseDisplayAwake();
				return;
			case "resume-display":
				if (this.#active?.displayTurn !== message.from) return;
				this.#active.displayTurn = message.turn;
				this.#session?.holdDisplayUntilReleased();
				return;
			case "tool-reply":
				this.#deliverToolReply(message.id, message.reply);
				return;
			case "close":
				void this.#close();
		}
	}

	#sendError(type: "result" | "capabilities", id: string, error: RunErrorPayload, output?: ComputerRunOk): void {
		this.#transport.send(
			type === "result" && output ? { type, id, ok: false, error, output } : { type, id, ok: false, error },
		);
	}

	async #ensureSession(snapshot: ComputerSessionSnapshot, escape: ComputerEscapeScope): Promise<NativeDesktopSession> {
		if (this.#session) return this.#session;
		this.#sessionInit ??= (async () => {
			try {
				const createSession =
					this.#createSession ?? (await import("../../native/desktop.js")).createDesktopSession;
				const session = (await createSession({
					display: snapshot.display,
					escapeStopKey: escape.key,
					agentId: snapshot.agentId,
				})) as NativeDesktopSession;
				this.#guarded = this.#guard(session);
				this.#session = session;
				return session;
			} catch (error) {
				throw nativeError(error);
			}
		})();
		try {
			return await this.#sessionInit;
		} catch (error) {
			this.#sessionInit = undefined;
			throw error;
		}
	}

	async #run(message: Extract<ComputerWorkerInbound, { type: "run" }>): Promise<void> {
		if (this.#closed || this.#active) {
			const error = this.#closed
				? new ToolError("Computer worker is closed")
				: new ToolError(
						"Computer worker is busy: another computer call from this session is still running. Await each call before starting the next instead of running them together (Promise.all, asyncio.gather), or group the steps in one computer.run(...)",
					);
			this.#sendError("result", message.id, errorPayload(error));
			return;
		}
		const timeoutSignal = AbortSignal.timeout(message.timeoutMs);
		const deadline = performance.now() + message.timeoutMs;
		const ac = new AbortController();
		const runAc = new AbortController();
		const signal = AbortSignal.any([timeoutSignal, ac.signal, runAc.signal]);
		const active: ActiveRun = {
			id: message.id,
			acknowledgedEscapeStops: message.escape.acknowledged,
			ac,
			signal,
			pendingTools: new Map(),
			displayTurn: message.session.displayTurn,
		};
		this.#active = active;
		let nativeCancelled = false;
		const onNativeCancel = (): void => {
			if (this.#active === active && this.#session) {
				this.#session.cancel();
				nativeCancelled = true;
			}
		};
		signal.addEventListener("abort", onNativeCancel, { once: true });
		const output = new RunOutput();
		const screenshots: ComputerScreenshot[] = [];
		const runContext: ComputerRunContext = {
			signal,
			readOnly: message.session.readOnly,
			snapshot: message.session,
			output,
			backgroundMoveNote: false,
			screenshots,
			confirmControl: reason =>
				this.#confirmControl(active, reason, deadline - Math.min(CONTROL_ANSWER_RESERVE_MS, message.timeoutMs / 4)),
		};
		let returnValue: unknown;
		let failure: { error: unknown } | undefined;
		let completed = false;
		try {
			throwIfAborted(signal);
			await this.#ensureSession(message.session, message.escape);
			const session = this.#guarded!;
			throwIfAborted(signal);
			this.#checkEscape();
			session.setRunDeadline(deadline - performance.now());
			const { displayTurn } = active;
			if (displayTurn !== undefined && displayTurn > this.#releasedTurn) session.holdDisplayUntilReleased();
			if (message.session.takeover === "refuse" && session.controlState().active) session.releaseControl();
			this.#runtime ??= new JsRuntime({ initialCwd: message.session.cwd, sessionId: message.session.sessionId });
			const runtime = this.#runtime;
			runtime.setCwd(message.session.cwd);
			runtime.setRunScope({
				desktop: bindRunFacade(this.#createDesktopScope(session), signal),
				assert: (condition: unknown, text?: string): void => {
					if (!condition) throw new ToolError(text ?? "Assertion failed");
				},
				wait: (msOrPredicate: number | (() => unknown), options?: WaitPredicateOptions): Promise<unknown> => {
					const predicate = typeof msOrPredicate !== "number";
					strictOptions(options, predicate ? waitPredicateKeys : [], "wait");
					const resolved = predicate
						? {
								timeout: resolvePredicateTimeout(message.timeoutMs, options?.timeout),
								interval: options?.interval,
							}
						: undefined;
					return markHandled(waitForRun(msOrPredicate, signal, resolved));
				},
			});
			const { promise: cancelRejection, reject: rejectCancel } = Promise.withResolvers<never>();
			const onCancel = (): void => {
				const abortError =
					signal.reason === active.escapeStop || signal.reason instanceof ToolAbortError
						? signal.reason
						: new ToolAbortError(
								signal.reason instanceof Error
									? signal.reason.message
									: typeof signal.reason === "string"
										? signal.reason
										: undefined,
							);
				rejectCancel(
					timeoutSignal.aborted
						? new ToolError(`Computer code execution timed out after ${message.timeoutMs}ms`)
						: abortError,
				);
				for (const pending of active.pendingTools.values()) pending.reject(abortError);
				active.pendingTools.clear();
			};
			if (signal.aborted) onCancel();
			else signal.addEventListener("abort", onCancel, { once: true });
			try {
				returnValue = await Promise.race([
					this.#runContexts.run(runContext, () =>
						runtime.run(message.code, `computer-run-${message.id}.js`, this.#runtimeHooks(active, output), {
							runId: message.id,
							cwd: message.session.cwd,
						}),
					),
					cancelRejection,
				]);
				completed = true;
			} finally {
				signal.removeEventListener("abort", onCancel);
			}
		} catch (error) {
			failure = { error };
		} finally {
			signal.removeEventListener("abort", onNativeCancel);
			if (failure === undefined && !signal.aborted) this.#session?.retire();
			else if (!nativeCancelled) this.#session?.cancel();
			runAc.abort(new ToolAbortError("Computer run ended"));
			if (this.#active?.id === message.id) this.#active = null;
		}
		const partial = (): ComputerRunOk => ({ displays: output.finish(), screenshots, returnValue: undefined });
		if (failure !== undefined) {
			this.#sendError("result", message.id, this.#withScreenState(errorPayload(failure.error)), partial());
			return;
		}
		if (!completed) return;
		let capabilities: DesktopCapabilities;
		try {
			capabilities = (await this.#ensureSession(message.session, message.escape)).capabilities;
		} catch (error) {
			this.#sendError("result", message.id, errorPayload(nativeError(error)), partial());
			return;
		}
		if (runContext.backgroundMoveNote && this.#guarded) backgroundMoveNoted.add(this.#guarded);
		this.#transport.send({
			type: "result",
			id: message.id,
			ok: true,
			payload: { displays: output.finish(), returnValue: cloneSafe(returnValue), screenshots, capabilities },
		});
	}

	#checkEscape(cause?: unknown, notice = ESCAPE_STOPPED_MESSAGE): void {
		const active = this.#active;
		if (!active || !this.#session || this.#session.escapeStops <= active.acknowledgedEscapeStops) return;
		if (active.escapeStop) throw active.escapeStop;
		const stopped = new ToolError(cause === undefined ? notice : `${nativeError(cause).message}\n\n${notice}`);
		active.escapeStop = stopped;
		active.ac.abort(stopped);
		throw stopped;
	}

	#guard(session: NativeDesktopSession): NativeDesktopSession {
		return new Proxy(session, {
			get: (target, property) => {
				this.#checkEscape();
				const value = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]): unknown => {
					this.#checkEscape();
					const result = Reflect.apply(value, target, args);
					if (!(result instanceof Promise)) return result;
					return result.then(
						settled => {
							this.#checkEscape(undefined, ESCAPE_AFTER_CALL_MESSAGE);
							return settled;
						},
						error => {
							this.#checkEscape(error);
							throw error;
						},
					);
				};
			},
		});
	}

	#withScreenState(payload: RunErrorPayload): RunErrorPayload {
		if (payload.isAbort || !this.#session) return payload;
		const notice = screenStateNotice(this.#session.screenState);
		if (!notice) return payload;
		const message = payload.message ? `${payload.message}\n${notice}` : notice;
		const stack =
			payload.stack && payload.message ? payload.stack.replace(payload.message, () => message) : payload.stack;
		return { ...payload, message, stack };
	}

	async #capabilities(message: Extract<ComputerWorkerInbound, { type: "capabilities" }>): Promise<void> {
		if (this.#closed) {
			this.#sendError("capabilities", message.id, errorPayload(new ToolError("Computer worker is closed")));
			return;
		}
		try {
			const session = await this.#ensureSession(message.session, message.escape);
			this.#transport.send({ type: "capabilities", id: message.id, ok: true, capabilities: session.capabilities });
		} catch (error) {
			const payload = errorPayload(error instanceof ToolAbortError ? error : nativeError(error));
			this.#sendError("capabilities", message.id, payload);
		}
	}

	#runtimeHooks(active: ActiveRun, output: RunOutput): RuntimeHooks {
		return {
			onText: chunk => {
				throwIfAborted(active.signal);
				output.pushText(chunk);
			},
			onDisplay: display => {
				throwIfAborted(active.signal);
				if (display.type === "image") output.push(display);
			},
			callTool: (name, args) => {
				this.#checkEscape();
				throwIfAborted(active.signal);
				return this.#request(active, "computer-tc", id => ({
					type: "tool-call",
					id,
					runId: active.id,
					name,
					args,
				}));
			},
		};
	}

	#request(
		active: ActiveRun,
		prefix: string,
		message: (id: string) => Extract<Parameters<ComputerWorkerTransport["send"]>[0], { runId: string }>,
	): Promise<unknown> {
		const id = `${prefix}-${active.id}-${crypto.randomUUID()}`;
		const pending = Promise.withResolvers<unknown>();
		active.pendingTools.set(id, pending);
		this.#transport.send(message(id));
		return pending.promise;
	}

	async #confirmControl(active: ActiveRun, reason: string, answerDeadline: number): Promise<ControlVerdict> {
		throwIfAborted(active.signal);
		const timeoutMs = Math.max(0, Math.floor(answerDeadline - performance.now()));
		const verdict = await this.#request(active, "computer-control", id => ({
			type: "control-request",
			id,
			runId: active.id,
			reason,
			timeoutMs,
		}));
		return verdict === "approved" || verdict === "no-ui" || verdict === "unanswered" ? verdict : "denied";
	}

	#deliverToolReply(id: string, reply: ToolReply): void {
		const pending = this.#active?.pendingTools.get(id);
		if (!pending) return;
		this.#active?.pendingTools.delete(id);
		if (reply.ok) pending.resolve(reply.value);
		else pending.reject(replyError(reply.error));
	}

	#currentRunContext = (): ComputerRunContext => {
		const context = this.#runContexts.getStore();
		if (!context) throw new ToolError("no active computer run");
		this.#checkEscape();
		return context;
	};

	#createDesktopScope(session: NativeDesktopSession): object {
		const getContext = this.#currentRunContext;
		const makeWin = (window: DesktopWindow): Win => new Win(session, getContext, window);
		const el = (node: AxNode | null | undefined): El | null => (node ? new El(session, getContext, node) : null);
		const screen = (id: string, label: string): Win =>
			makeWin({ id, app: label, title: label, x: 0, y: 0, width: 0, height: 0, focused: false });
		const listWindows = async (filter: WindowFilter | undefined, signal: AbortSignal): Promise<WindowListing> => {
			const windows = await nativeCall(signal, () => session.listWindows());
			let appPids: Set<number> | undefined;
			const app = filter?.app?.toLocaleLowerCase();
			const exactApp = !!app && windows.some(window => window.app.toLocaleLowerCase() === app);
			if (
				app &&
				windows.some(window => window.pid !== undefined) &&
				!windows.some(window => matchesWindowApp(window, app))
			) {
				const applications = await nativeCall(signal, () => session.listApplications({ runningOnly: true }));
				appPids = new Set<number>();
				for (const application of applications) {
					if (
						application.pid !== undefined &&
						(application.id.toLocaleLowerCase() === app || application.path.toLocaleLowerCase() === app)
					) {
						appPids.add(application.pid);
					}
				}
			}
			const title = filter?.title?.toLocaleLowerCase();
			const matches = windows.filter(
				window =>
					!filter ||
					((filter.id === undefined || window.id === String(filter.id)) &&
						(!app ||
							(exactApp ? window.app.toLocaleLowerCase() === app : matchesWindowApp(window, app, appPids))) &&
						(!title || window.title.toLocaleLowerCase().includes(title))),
			);
			return { windows, appPids, matches };
		};
		return {
			windowAccess: (id: string): WindowAccess => {
				validateString(id, "window id", { nonEmpty: true });
				if (id.toLowerCase() === "desktop" || id.startsWith("display:"))
					throw new ToolError("Expected a window id");
				return new WindowAccess(session, getContext, id);
			},
			capabilities: (): DesktopCapabilities => {
				throwIfAborted(getContext().signal);
				try {
					return session.capabilities;
				} catch (error) {
					throw nativeError(error);
				}
			},
			displays: (): Promise<DesktopDisplay[]> => nativeRead(getContext, () => session.listDisplays()),
			display: async (selector: string): Promise<object> => {
				const { signal } = getContext();
				if (typeof selector !== "string" || !selector)
					throw new ToolError("display requires an id, 'active', or 'all'");
				if (selector !== "active" && selector !== "all") {
					const displays = await nativeCall(signal, () => session.listDisplays());
					if (!displays.some(display => display.id === selector))
						throw new ToolError(`Unknown display: ${selector}`);
				}
				return { id: selector, ...screen(`display:${selector}`, "").screenHelpers() };
			},
			apps: {
				list: (options?: ApplicationQuery): Promise<Application[]> => {
					strictOptions(options, applicationQueryKeys, "apps.list");
					return nativeRead(getContext, () => session.listApplications(options));
				},
				open: async (
					id: string,
					options?: ApplicationOpenOptions,
				): Promise<Application & { window: Win | null }> => {
					strictOptions(options, applicationOpenKeys, "apps.open");
					const context = getContext();
					guardRun(context, "apps.open");
					validateString(id, "apps.open(id)", { nonEmpty: true });
					const open = { ...options };
					if (open.activate === true) {
						refuseForeground(
							context,
							"apps.open with activate: true",
							"bring the application to the front",
							"Call apps.open without activate, which opens the application behind the user's.",
						);
					}
					if (open.reveal === true) {
						refuseForeground(
							context,
							"apps.open with reveal: true",
							"bring Finder to the front",
							"Open the containing folder with apps.open(folder) instead, which opens it behind the user's app.",
						);
					}
					const listed = async (value: string): Promise<boolean> =>
						(await nativeCall(context.signal, () => session.listApplications())).some(
							app => app.id === value || app.path === value,
						);
					const cwd = context.snapshot.cwd;
					const target = await sessionPath(id, cwd, listed);
					if (typeof open.app === "string") open.app = await sessionPath(open.app, cwd, listed);
					if (open.activate === true) {
						await ensureForegroundControl(session, context, "apps.open(activate: true)");
					} else if (open.reveal === true) {
						await ensureForegroundControl(session, context, "apps.open(reveal: true)");
					}
					const { window: shown, ...application } = await nativeCall(context.signal, () =>
						session.openApplication(target, open),
					);
					return { ...application, window: shown ? makeWin(shown) : null };
				},
			},
			control: {
				acquire: async (
					options: ControlAcquireOptions,
				): Promise<{ active: boolean; reason?: Exclude<ControlVerdict, "approved"> }> => {
					const context = getContext();
					guardRun(context, "control.acquire");
					refuseForeground(
						context,
						"control.acquire",
						"hand the agent foreground control of the desktop",
						"Window input needs no control; it runs in the background.",
					);
					strictObject(options, controlAcquireKeys, "control.acquire");
					if (typeof options.reason !== "string" || !options.reason.trim())
						throw new ToolError("control.acquire requires a non-empty reason");
					if (session.controlState().active) return { active: true };
					const verdict = await context.confirmControl(options.reason);
					throwIfAborted(context.signal);
					if (verdict !== "approved") return { active: false, reason: verdict };
					return await nativeCall(context.signal, () => session.acquireControl());
				},
				release: async (): Promise<void> => {
					const context = getContext();
					guardRun(context, "control.release");
					await nativeCall(context.signal, () => session.releaseControl());
				},
				state: async (): Promise<{ active: boolean }> => {
					throwIfAborted(getContext().signal);
					return session.controlState();
				},
			},
			windows: async (filter?: Omit<WindowFilter, "wait">): Promise<DesktopWindow[]> => {
				strictOptions(filter, windowListFilterKeys, "windows");
				const { matches } = await listWindows(filter, getContext().signal);
				return matches.slice(0, MAX_LISTED_WINDOWS);
			},
			window: async (selector: string | number | WindowFilter): Promise<Win> => {
				if (typeof selector === "object" && selector !== null) strictOptions(selector, windowFilterKeys, "window");
				const { signal } = getContext();
				const id = typeof selector === "string" || typeof selector === "number" ? String(selector) : undefined;
				const wait = typeof selector === "object" && selector !== null ? windowWait(selector.wait) : 0;
				const deadline = performance.now() + wait;
				let listed: WindowListing;
				for (;;) {
					listed = await listWindows(id === undefined ? (selector as WindowFilter) : { id }, signal);
					const remaining = deadline - performance.now();
					if (listed.matches.length > 0 || remaining <= 0) break;
					await waitForRun(Math.min(WINDOW_WAIT_INTERVAL_MS, remaining), signal);
				}
				const { windows, matches, appPids } = listed;
				const unfiltered =
					selector == null
						? "computer.window() without an id or { app, title } filter matches every open window"
						: "";
				if (matches.length === 0) {
					const app = typeof selector === "object" && selector !== null ? selector.app : undefined;
					const route = session.capabilities.backend === "quartz" ? "shows-window" : "launches";
					const lead = unfiltered
						? `${unfiltered}, and none is open`
						: `no window matches ${JSON.stringify(selector)}`;
					throw new ToolError(`${lead}\n${describeWindowMiss(windows, app, route, appPids)}`);
				}
				if (matches.length > 1) {
					const candidates = matches
						.slice(0, MAX_LISTED_WINDOWS)
						.map(window => `${window.id} ${window.app} ${JSON.stringify(window.title)}`)
						.join("\n");
					const omitted = matches.length - MAX_LISTED_WINDOWS;
					const more = omitted > 0 ? `\n… ${omitted} more` : "";
					const lead = unfiltered
						? `${unfiltered}; pass a window id or filter to pick one`
						: `multiple windows match ${JSON.stringify(selector)}`;
					throw new ToolError(`${lead}:\n${candidates}${more}`);
				}
				return makeWin(matches[0]!);
			},
			focusedWindow: async (): Promise<Win | null> => {
				const window = (await nativeRead(getContext, () => session.listWindows())).find(entry => entry.focused);
				return window ? makeWin(window) : null;
			},
			...screen("desktop", "desktop").screenHelpers(),
			elementAt: async (x: number, y: number): Promise<El | null> =>
				el(await nativeRead(getContext, () => session.axElementAt("desktop", x, y))),
			focusedElement: async (): Promise<El | null> => el(await nativeRead(getContext, () => session.axFocused())),
			ref: (ref: string): ElRef => elementRef(session, getContext, ref),
			clipboard: {
				read: async (): Promise<string> => {
					const { signal } = getContext();
					throwIfAborted(signal);
					const text = await readTextFromClipboard();
					throwIfAborted(signal);
					return text;
				},
				write: async (text: string): Promise<void> => {
					const context = getContext();
					guardRun(context, "clipboard.write");
					validateString(text, "clipboard.write(text)");
					const previous = this.#clipboardWrite;
					const { promise, resolve } = Promise.withResolvers<void>();
					this.#clipboardWrite = promise;
					try {
						await previous;
						guardRun(getContext(), "clipboard.write");
						await copyToClipboard(text);
					} finally {
						resolve();
					}
					throwIfAborted(context.signal);
				},
			},
		};
	}

	async #close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#active?.ac.abort(new ToolAbortError());
		try {
			await this.#session?.close();
		} catch {
			// Best-effort close.
		} finally {
			this.#session = undefined;
			this.#guarded = undefined;
			this.#sessionInit = undefined;
			this.#unsubscribe();
			this.#transport.send({ type: "closed" });
			this.#transport.close();
		}
	}
}
