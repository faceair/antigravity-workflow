/**
 * IPC protocol between ComputerSupervisor (host) and ComputerWorkerCore (Bun worker).
 * Derived from oh-my-pi (MIT License).
 */
import type { CaptureRegion, DesktopCapabilities } from "../../native/index.js";
import type { ContentBlock } from "../contracts";
import {
	COVERED_CAPTURE_NOTICE,
	COVERED_TREE_NOTICE,
	ESCAPE_AFTER_CALL_MESSAGE,
	ESCAPE_REFUSED_MESSAGE,
	ESCAPE_STOPPED_MESSAGE,
	screenLockedCaptureNotice,
	screenStateNotice,
	secureInputNotice,
} from "./notices";

export {
	COVERED_CAPTURE_NOTICE,
	COVERED_TREE_NOTICE,
	ESCAPE_AFTER_CALL_MESSAGE,
	ESCAPE_REFUSED_MESSAGE,
	ESCAPE_STOPPED_MESSAGE,
	screenLockedCaptureNotice,
	screenStateNotice,
	secureInputNotice,
};

/** Frozen run settings transferred from the host session to the worker. */
export interface ComputerSessionSnapshot {
	cwd: string;
	sessionId: string;
	/** Registry id of the agent the run acts for; another session waiting for its input lock names it. */
	agentId?: string;
	captureMaxWidth: number;
	captureMaxHeight: number;
	display: string;
	readOnly: boolean;
	/** `computer.takeover`: when window input takes over rather than running in the background. */
	takeover: ComputerTakeoverMode;
	/**
	 * The agent turn the run belongs to, if any: once it acts, the display stays awake until that turn's
	 * `release-display` rather than for the native grace period after its last request.
	 */
	displayTurn?: number;
}

/**
 * The user's `computer.takeover` setting. `fallback` (the default) reruns a call whose background route is
 * unavailable in takeover, and the model may pass `takeover` on a call; `refuse` never takes over, refusing the
 * model's `takeover: true`. Under `foreground` and `always` omp alone decides, and the model has no `takeover`
 * option: `foreground` takes over a target window already in front, `always` every window and element input
 * call, and both rerun a call whose background route is unavailable in takeover.
 */
export type ComputerTakeoverMode = "fallback" | "foreground" | "always" | "refuse";

/** Whether the model may pass `takeover` on an input call: only in the modes that predate omp deciding. */
export function modelChoosesTakeover(mode: ComputerTakeoverMode): boolean {
	return mode === "fallback" || mode === "refuse";
}

/** Reply envelope for a session tool invoked by desktop JavaScript. */
export type ToolReply = { ok: true; value: unknown } | { ok: false; error: RunErrorPayload };

/**
 * The host's answer to a `control.acquire` confirmation: the user (or env policy) approved or declined,
 * nobody could be asked because the session has no interactive UI (`no-ui`), or nobody answered before
 * the confirmation's `timeoutMs` closed it (`unanswered`).
 */
export type ControlVerdict = "approved" | "denied" | "no-ui" | "unanswered";

/** Where the native session counts the user's Escape stops, and how many the user's latest message acknowledged. */
export interface ComputerEscapeScope {
	key: string;
	acknowledged: number;
}

/** Commands accepted by the persistent computer worker. */
export type ComputerWorkerInbound =
	| { type: "ping"; id: string }
	| {
			type: "run";
			id: string;
			code: string;
			timeoutMs: number;
			session: ComputerSessionSnapshot;
			escape: ComputerEscapeScope;
	  }
	| { type: "capabilities"; id: string; session: ComputerSessionSnapshot; escape: ComputerEscapeScope }
	| { type: "abort"; id: string }
	| { type: "revoke-control"; id: string }
	/** Agent turn `turn` ended: let the display sleep now, keeping every other piece of session state. */
	| { type: "release-display"; turn: number }
	/**
	 * Turn `from` stopped for a dialog and went on as turn `turn`: the run of turn `from` still active holds the display
	 * again, until turn `turn` ends.
	 */
	| { type: "resume-display"; from: number; turn: number }
	| { type: "tool-reply"; id: string; reply: ToolReply }
	| { type: "close" };

/** Successful computer run output returned to the host supervisor. */
export interface ComputerRunOk {
	displays: ContentBlock[];
	returnValue: unknown;
	screenshots: ComputerScreenshot[];
	capabilities?: DesktopCapabilities;
}

/** Supervisor result: successful output, or partial output with `error` describing the failed run. */
export type ComputerRunResult = ComputerRunOk & { error?: RunErrorPayload };

/** Screenshot or zoom emitted during one computer run, with its full input coordinate frame. */
export interface ComputerScreenshot {
	path: string;
	width: number;
	height: number;
	coordinateWidth: number;
	coordinateHeight: number;
	region?: CaptureRegion;
	sourceWidth?: number;
	sourceHeight?: number;
	target: string;
	/** The session was locked, disconnected or on a secure desktop when captured. */
	screenLocked?: true;
	/** The target window appeared fully covered around the capture, and its app can stop drawing while covered. */
	covered?: true;
}

/** Clone-safe error metadata returned across the worker boundary. */
export interface RunErrorPayload {
	name: string;
	message: string;
	stack?: string;
	isToolError: boolean;
	isAbort: boolean;
}

/** Events emitted by the persistent computer worker. */
export type ComputerWorkerOutbound =
	| { type: "ready" }
	| { type: "control-revoked"; id: string }
	| { type: "pong"; id: string }
	| { type: "result"; id: string; ok: true; payload: ComputerRunOk }
	| { type: "result"; id: string; ok: false; error: RunErrorPayload; output?: ComputerRunOk }
	| { type: "capabilities"; id: string; ok: true; capabilities: DesktopCapabilities }
	| { type: "capabilities"; id: string; ok: false; error: RunErrorPayload }
	| { type: "tool-call"; id: string; runId: string; name: string; args: unknown }
	| { type: "control-request"; id: string; runId: string; reason: string; timeoutMs: number }
	| { type: "closed" };

/** Transport used by the worker core in Bun workers and tests. */
export interface ComputerWorkerTransport {
	send(message: ComputerWorkerOutbound, transfer?: Bun.Transferable[]): void;
	onMessage(handler: (message: ComputerWorkerInbound) => void): () => void;
	close(): void;
}
