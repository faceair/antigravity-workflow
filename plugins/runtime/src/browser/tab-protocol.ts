import type { Viewport } from "puppeteer-core";
import { type ImageContentBlock, type TextContentBlock, ToolError } from "../contracts";
import type { FrontTabSource, NativeTabWindow } from "./native-windows";
import type { HiddenFrame } from "./relay/protocol";
import type { WithheldPage } from "./relay/withheld";

export type Transferable = Bun.Transferable;

export interface ObservationEntry {
	id: number;
	role: string;
	name?: string;
	value?: string | number;
	description?: string;
	keyshortcuts?: string;
	path?: string;
	states: string[];
}

type PageViewport = { width: number; height: number; deviceScaleFactor?: number };

export interface Observation {
	url: string;
	title?: string;
	viewport: PageViewport;
	scroll: { x: number; y: number; width: number; height: number; scrollWidth: number; scrollHeight: number };
	elements: ObservationEntry[];
}

export interface ScreenshotResult {
	dest: string;
	mimeType: string;
	bytes: number;
	width: number;
	height: number;
}

export interface SessionSnapshot {
	cwd: string;
	modelName?: string;
	browserScreenshotDir?: string;
	excludeWebP?: boolean;
}

export type AttachPage =
	| { kind: "create"; nearTargetId?: string; reload?: { url: string; timeoutMs: number } }
	| { kind: "owned" | "borrowed"; targetId: string };

export function ownsPage(payload: WorkerInitPayload): boolean {
	return payload.mode === "headless" || payload.page.kind !== "borrowed";
}

export const PAGE_ONLY_GLOBAL_RE =
	/^(document|window|location|history|localStorage|sessionStorage|customElements|getComputedStyle|CSS|HTML\w*Element|Element|Node) is not defined$/;

export function isMissingPageGlobal(error: unknown): boolean {
	if (error instanceof ReferenceError) return PAGE_ONLY_GLOBAL_RE.test(error.message);
	if (!(error instanceof Error)) return false;
	if (error.cause instanceof ReferenceError) return isMissingPageGlobal(error.cause);
	return false;
}

interface WorkerInitCommon {
	browserWSEndpoint: string;
	safeDir: string;
	uploadDir: string;
	viewport?: Viewport;
	dialogs?: "accept" | "dismiss";
	allowedDomains?: string[];
	initScripts?: string[];
	downloadsPath?: string;
	userAgent?: string;
	insecure?: boolean;
	frontTab?: FrontTabSource;
	browserPid?: number;
}

export type WorkerInitPayload =
	| (WorkerInitCommon & {
			mode: "headless";
			emulateViewport?: boolean;
	  })
	| (WorkerInitCommon & {
			mode: "attach";
			page: AttachPage;
			recover?: boolean;
			userDriven?: boolean;
			relay?: boolean;
			openedInFront?: boolean;
	  });

export type ToolReply = { ok: true; value: unknown } | { ok: false; error: RunErrorPayload };

export type WorkerInbound =
	| { type: "init"; payload: WorkerInitPayload }
	| { type: "run"; id: string; name: string; code: string; timeoutMs: number; session: SessionSnapshot }
	| { type: "abort"; id: string; expectedCleanup?: boolean }
	| { type: "tool-reply"; id: string; reply: ToolReply }
	| { type: "close"; keepPage?: boolean }
	| { type: "info"; id: string };

export interface ReadyInfo {
	url: string;
	title?: string;
	viewport: PageViewport;
	targetId: string;
	hiddenFrames?: HiddenFrame[];
}

export interface RunResultOk {
	displays: Array<TextContentBlock | ImageContentBlock>;
	returnValue: unknown;
	screenshots: ScreenshotResult[];
	recoverTab?: boolean;
}

export type RunOutcome = ({ ok: true; payload: RunResultOk } | { ok: false; error: RunErrorPayload }) & {
	hiddenFrames?: HiddenFrame[];
};

export interface RunErrorPayload {
	name: string;
	message: string;
	stack?: string;
	isToolError: boolean;
	isAbort: boolean;
	recoverTab?: boolean;
	missingPageGlobal?: boolean;
	navigationTimeout?: boolean;
	rendererCrashed?: boolean;
	debuggerDetached?: { when: "during" | "before"; reason: string; url?: string };
	pageLost?: { when: "during" | "before"; closed: boolean };
	withheld?: WithheldPage;
}

export type WorkerOutbound =
	| { type: "setup" }
	| { type: "page-created"; targetId: string }
	| { type: "page-closed" }
	| { type: "ready"; info: ReadyInfo }
	| { type: "info"; id: string; info: ReadyInfo | null }
	| { type: "init-failed"; error: RunErrorPayload }
	| ({ type: "result"; id: string } & RunOutcome)
	| { type: "tool-call"; id: string; runId: string; name: string; args: unknown }
	| { type: "notice"; id: string; text: string }
	| { type: "native-window"; window?: NativeTabWindow }
	| { type: "log"; level: "debug" | "warn" | "error"; msg: string; meta?: Record<string, unknown> }
	| { type: "closed" };

export interface Transport {
	send(msg: WorkerOutbound | WorkerInbound, transferList?: Transferable[]): void;
	onMessage(handler: (msg: WorkerOutbound | WorkerInbound) => void): () => void;
	close(): void;
}
