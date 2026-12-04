/**
 * Computer use notice and error message templates.
 * Derived from oh-my-pi (MIT License).
 */
import type { DesktopCapabilities, DesktopScreenState } from "../../native/index.js";

/** Result of a computer call the user stopped with physical Escape during takeover input. */
export const ESCAPE_STOPPED_MESSAGE =
	"The user pressed Escape to stop computer use; this call stopped and its input may be partial. Do not use the computer again this turn: tell the user what you did and what remains.";

/** Result of a computer call that finished, its input out, before the user's Escape stopped computer use. */
export const ESCAPE_AFTER_CALL_MESSAGE =
	"The user pressed Escape to stop computer use after this call finished; its input went out. Do not use the computer again this turn: tell the user what you did and what remains.";

/** Refusal of every later computer call until the user's next message acknowledges their Escape stop. */
export const ESCAPE_REFUSED_MESSAGE =
	"Computer use is stopped for this turn: the user pressed Escape to stop it. Nothing was sent. Do not retry; tell the user what you did and what remains. Computer use resumes after the user's next message.";

/** Appended to a window screenshot taken while nothing of the window showed on screen. */
export const COVERED_CAPTURE_NOTICE =
	"window covered: this window appeared fully covered around the read, and Chromium can stop drawing a window it finds covered, so this capture and the window's ax() tree may be stale; while it stays covered, do not wait and read it again by any route (screenshot, ax(), find), since those may be stale too. To see its current state, read the page with the browser tool if it is connected to this app; otherwise raise() the window (it comes in front of the user's windows and takes their keyboard; Windows refuses it while they are using another window) and read it again, checking for the state you expect rather than trusting the first read after it; otherwise go on without it, telling the user what you could not confirm";

/** Closing line of an `ax()` tree read from a window that appeared fully covered around the read. */
export const COVERED_TREE_NOTICE =
	"… covered: this window appeared fully covered around the read, and Chromium can stop updating the tree of a window it finds covered, so this tree and the window's screenshot may be stale; while it stays covered, do not wait and read it again by any route (screenshot, ax(), find), since those may be stale too. To see its current state, read the page with the browser tool if it is connected to this app; otherwise raise() the window (it comes in front of the user's windows and takes their keyboard; Windows refuses it while they are using another window) and read it again, checking for the state you expect rather than trusting the first read after it; otherwise go on without it, telling the user what you could not confirm";

/** Appended to a screenshot taken while the session's desktop is unavailable. */
export function screenLockedCaptureNotice(platform: NodeJS.Platform = process.platform): string {
	return platform === "win32"
		? "screen locked: Windows reports a locked or disconnected session or a secure desktop, so this capture does not confirm the app's current state"
		: "screen locked: macOS is showing its lock screen, so a display capture shows the lock screen and a window capture shows that window's last frame behind it";
}

/**
 * Tells the model a run ended with the screen locked or the session's
 * display asleep, so lock-screen pixels and failed captures are not taken
 * for the app's state. Input is never refused because of it.
 */
export function screenStateNotice(
	state: DesktopScreenState | undefined,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (!state?.screenLocked && !state?.displayAsleep) return undefined;
	const parts: string[] = [];
	if (state.screenLocked) parts.push("the screen is locked");
	if (state.displayAsleep) parts.push("the session's display is asleep");
	const headline = `Note: when this run ended ${parts.join(" and ")}.`;

	if (platform === "win32" && state.screenLocked) {
		return `${headline} Windows reports a locked or disconnected session, or an unavailable input desktop such as the UAC secure desktop. Captures and input cannot confirm the app's state until someone unlocks or reconnects the session, or dismisses the secure desktop.`;
	}

	const bullets: string[] = [];
	if (state.displayAsleep) {
		bullets.push(
			"- Nothing on that display can be captured or clicked until it wakes.",
			"- It is the display the `computer.display` setting names, or every display when that is `active` or `all`.",
		);
	} else {
		bullets.push(
			"- A display screenshot shows the lock screen and a window screenshot shows that window's last frame behind it, so neither confirms what this run did.",
			"- A background click still reaches the app behind the lock screen.",
		);
	}
	if (state.screenLocked) {
		bullets.push(
			"- While locked, apps expose no accessibility windows, so keystrokes, takeover and accessibility actions fail.",
			"- The lock stays until someone unlocks the Mac.",
		);
	}
	return `${headline}\n${bullets.join("\n")}`;
}

/**
 * Tells the model a run ended with macOS secure input on, when the user's
 * Escape and typing never reach omp. While locked, the lock note already says
 * keys fail (the lock screen's own field may be the holder).
 */
export function secureInputNotice(capabilities: DesktopCapabilities | undefined): string | undefined {
	if (!capabilities?.secureInput || capabilities.screenLocked) return undefined;
	const holder = capabilities.secureInputApp ? `, held by \`${capabilities.secureInputApp}\`` : "";
	return [
		`Note: when this run ended macOS secure input was on${holder}: a password field has the keyboard, or a terminal's secure keyboard entry is on.`,
		"- While it holds, macOS hides every key from omp, so the user's Escape does not stop takeover input and their typing does not stop a call with `UserIntervened`.",
		"- Input is still delivered; `capabilities()` reports `secureInput` and `globalEscape: false` until it ends.",
	].join("\n");
}

/** One-time session note explaining macOS background `move` hover behavior. */
export function renderBackgroundMoveNote(options: { refuse: boolean; foreground: boolean }): string {
	const prefix = "move ran in the background, which gives the app no hover";
	if (options.refuse) {
		return `${prefix}; the user's setting refuses takeover, so press a control shown only on hover through AX or tell the user the step needs their screen`;
	}
	if (options.foreground) {
		return `${prefix}; to press a control shown only on hover, press it through AX, or tell the user to bring this window to the front, where omp takes over its input so a click reaches the control`;
	}
	return `${prefix}, and a takeover move's hover ends before it returns; to press a control shown only on hover, click it with { takeover: true }`;
}
