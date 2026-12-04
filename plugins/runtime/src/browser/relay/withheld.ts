/**
 * Derived from oh-my-pi (MIT License).
 */
import { FOREIGN_FRAME_REFUSAL } from "./protocol";

const PDF_VIEWER_EXTENSION_ID = "mhjfbmdgcfjbbpaeojofohoefgiehjai";
const BROWSER_PAGE_URL = /^(chrome|devtools|edge|view-source|chrome-untrusted|chrome-search):/i;
const PDF_PATH = /\.pdf$/i;

export type WithheldKind = "pdf" | "extension" | "browser" | "frame";

export interface WithheldPage {
	kind: WithheldKind;
	url: string;
}

function isPdfUrl(url: string): boolean {
	if (url.startsWith("blob:")) return true;
	try {
		return PDF_PATH.test(new URL(url).pathname);
	} catch {
		return false;
	}
}

function pageKindOf(url: string): WithheldKind | undefined {
	if (url.startsWith(`chrome-extension://${PDF_VIEWER_EXTENSION_ID}/`)) return "pdf";
	if (/^chrome-extension:/i.test(url)) return "extension";
	if (BROWSER_PAGE_URL.test(url)) return "browser";
	return undefined;
}

function stripSensitiveUrl(raw: string): string {
	try {
		const u = new URL(raw);
		u.username = "";
		u.password = "";
		u.search = "";
		u.hash = "";
		return u.toString();
	} catch {
		return raw.split(/[?#]/, 1)[0] ?? raw;
	}
}

export function withheldPage(url: string, refusal?: string): WithheldPage | undefined {
	const kind = pageKindOf(url);
	if (kind) return { kind, url };
	if (refusal === undefined || !FOREIGN_FRAME_REFUSAL.test(refusal)) return undefined;
	return { kind: refusal.includes(PDF_VIEWER_EXTENSION_ID) || isPdfUrl(url) ? "pdf" : "frame", url };
}

export function detachedToPage(url: string | undefined): WithheldPage | undefined {
	if (!url) return undefined;
	const kind = pageKindOf(url) ?? (isPdfUrl(url) ? "pdf" : undefined);
	return kind ? { kind, url } : undefined;
}

function atUrl(url: string): string {
	const shown = stripSensitiveUrl(url);
	return /^[a-z][a-z0-9+.-]*:$/i.test(shown) ? "" : ` at ${shown}`;
}

export function describeWithheldPage(page: WithheldPage): string {
	switch (page.kind) {
		case "pdf":
			return `Chrome's PDF viewer${atUrl(page.url)}`;
		case "extension":
			return `another extension's page${atUrl(page.url)}`;
		case "browser":
			return `the browser's own page${atUrl(page.url)}`;
		case "frame":
			return `a page${atUrl(page.url)} that holds another extension's frame (such as a password manager's inline autofill menu) or Chrome's PDF viewer`;
	}
}
