import { adaptDesktopSession } from "./desktop-adapter.js";
import { loadNative, missingNativeExport } from "./loader.js";

let DesktopSession;

/**
 * Construct a desktop session without loading the native addon until the
 * computer worker receives its initialization message.
 */
export function createDesktopSession(options) {
	DesktopSession ??= adaptDesktopSession(loadNative().DesktopSession);
	return new DesktopSession(options);
}

/** Physical-Escape stops counted under `key`, loading the native addon on first use. */
export function desktopEscapeStops(key) {
	return (loadNative().desktopEscapeStops ?? missingNativeExport("desktopEscapeStops"))(key);
}

/** Drop the stop count kept under `key`. */
export function forgetDesktopEscapeStops(key) {
	(loadNative().forgetDesktopEscapeStops ?? missingNativeExport("forgetDesktopEscapeStops"))(key);
}

/** Invalidate this process's event taps before it exits (see the native doc). */
export function closeDesktopEventTaps() {
	loadNative().closeDesktopEventTaps?.();
}

/**
 * Sample every on-screen window, popup menus and system panels included,
 * loading the native addon on first use. Needs no desktop session.
 */
export function desktopWindowRoster() {
	return (loadNative().desktopWindowRoster ?? missingNativeExport("desktopWindowRoster"))();
}

/**
 * The app macOS `WindowServer` has in front. `null` off macOS and when the
 * front-process SPI is unavailable.
 */
export function macOSFrontApp() {
	return (loadNative().macOSFrontApp ?? missingNativeExport("macOSFrontApp"))();
}
