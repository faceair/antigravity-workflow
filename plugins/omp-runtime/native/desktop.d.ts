import type { DesktopRosterWindow, DesktopSession, DesktopSessionOptions, MacOSFrontApp } from "./index.js";

/** Construct a desktop session, loading the native addon on first use. */
export declare function createDesktopSession(options?: DesktopSessionOptions | null): DesktopSession;

/** Physical-Escape stops counted under `key`, loading the native addon on first use. */
export declare function desktopEscapeStops(key: string): number;

/** Drop the stop count kept under `key`. */
export declare function forgetDesktopEscapeStops(key: string): void;

/** Invalidate this process's event taps before it exits (see the native doc). */
export declare function closeDesktopEventTaps(): void;

/**
 * Sample every on-screen window, popup menus and system panels included,
 * loading the native addon on first use. Empty off macOS.
 */
export declare function desktopWindowRoster(): DesktopRosterWindow[];

/**
 * The app macOS `WindowServer` has in front. `null` off macOS and when the
 * front-process SPI is unavailable.
 */
export declare function macOSFrontApp(): MacOSFrontApp | null;
