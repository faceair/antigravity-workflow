/**
 * Native browser popup/sheet detection over headed or relay browser windows (macOS).
 * Derived from oh-my-pi (MIT License).
 */
import type { DesktopRosterWindow } from "../../native/index.js";
import { desktopWindowRoster } from "../../native/desktop.js";

export type FrontTabSource = "chrome" | "relay";

export interface NativeTabWindow {
	id: string;
	pid: number;
	front: boolean;
}

export interface NativeOverlayWindow {
	id: string;
	pid: number;
	app: string;
	title: string;
	layer: number;
	x: number;
	y: number;
	width: number;
	height: number;
}

const FLOATING_LAYER = 3;
const MENU_LAYER = 101;

/** Safely read the on-screen window roster (no-op off macOS or if native addon is unavailable). */
export function safeDesktopWindowRoster(): DesktopRosterWindow[] {
	if (process.platform !== "darwin") return [];
	try {
		return desktopWindowRoster();
	} catch {
		return [];
	}
}

/** Snapshot current window ids on screen before a browser interaction. */
export function snapshotWindowRosterIds(pid?: number): Set<string> {
	const ids = new Set<string>();
	for (const win of safeDesktopWindowRoster()) {
		if (pid !== undefined && win.pid !== pid) continue;
		ids.add(win.id);
	}
	return ids;
}

/**
 * Check whether any new native sheet, dialog, or popup menu appeared for `browserPid`
 * since `baselineIds` was captured.
 */
export function detectNativeOverlaysOverBrowser(
	browserPid: number | undefined,
	baselineIds?: ReadonlySet<string>,
): NativeOverlayWindow[] {
	if (process.platform !== "darwin" || browserPid === undefined) return [];
	const roster = safeDesktopWindowRoster();
	const overlays: NativeOverlayWindow[] = [];
	for (const win of roster) {
		if (win.pid !== browserPid) continue;
		if (win.alpha <= 0 || win.width < 10 || win.height < 10) continue;
		if (baselineIds?.has(win.id)) continue;
		// Ordinary windows sit at layer 0; sheets/panels sit at layer >= 3, popup menus at 101.
		const isOverlayLayer = win.layer === MENU_LAYER || win.layer >= FLOATING_LAYER;
		if (!isOverlayLayer && baselineIds === undefined) continue;
		overlays.push({
			id: win.id,
			pid: win.pid,
			app: win.app,
			title: win.title,
			layer: win.layer,
			x: win.x,
			y: win.y,
			width: win.width,
			height: win.height,
		});
	}
	return overlays;
}

export function formatNativeOverlayNotice(overlays: readonly NativeOverlayWindow[]): string | undefined {
	if (overlays.length === 0) return undefined;
	const lines = overlays.map(win => {
		const kind = win.layer === MENU_LAYER ? "menu" : "sheet/dialog";
		const title = win.title ? ` ${JSON.stringify(win.title)}` : "";
		return `- [${win.id}] (${kind}) ${win.app}${title} (${Math.round(win.width)}x${Math.round(win.height)})`;
	});
	return [
		"Native browser window/menu opened over the page (DOM queries cannot see it):",
		...lines,
	].join("\n");
}
