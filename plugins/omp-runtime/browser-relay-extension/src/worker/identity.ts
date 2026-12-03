/// <reference path="../chrome.d.ts" />
/**
 * This browser's identity toward the relay: the per-install instance id, the per-run browser session, and the page
 * target ids the relay derives from both.
 * Derived from oh-my-pi (MIT License).
 */

const INSTANCE_KEY = "relayInstanceId";
const BROWSER_SESSION_KEY = "relayBrowserSession";

let instanceId: Promise<string> | null = null;

export function ensureInstanceId(): Promise<string> {
	instanceId ??= (async () => {
		const stored = await chrome.storage.local.get({ [INSTANCE_KEY]: "" });
		const existing = stored[INSTANCE_KEY];
		if (typeof existing === "string" && existing.length > 0) return existing;
		const created = crypto.randomUUID();
		await chrome.storage.local.set({ [INSTANCE_KEY]: created });
		return created;
	})();
	return instanceId;
}

let browserSession: Promise<string> | null = null;

export function ensureBrowserSession(): Promise<string> {
	browserSession ??= (async () => {
		const stored = await chrome.storage.session.get({ [BROWSER_SESSION_KEY]: "" });
		const existing = stored[BROWSER_SESSION_KEY];
		if (typeof existing === "string" && existing.length > 0) return existing;
		const created = crypto.randomUUID();
		await chrome.storage.session.set({ [BROWSER_SESSION_KEY]: created });
		return created;
	})();
	return browserSession;
}

export async function instanceCode(instance: string, session: string): Promise<string> {
	const identity = session ? `${instance}/${session}` : instance;
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)));
	let binary = "";
	for (const byte of digest.subarray(0, 6)) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_");
}

export async function pageTargetId(tabId: number): Promise<string> {
	const [instance, session] = await Promise.all([ensureInstanceId(), ensureBrowserSession()]);
	return `PAGE${await instanceCode(instance, session)}.${tabId}`;
}
