import * as fs from "node:fs/promises";
import type { CDPSession, Page } from "puppeteer-core";
import { resolveToCwd } from "./utils";

export async function resolveInitScriptSources(entries: readonly string[] | undefined, cwd: string): Promise<string[]> {
	if (!entries?.length) return [];
	return await Promise.all(
		entries.map(async entry => {
			const candidate = resolveToCwd(entry, cwd);
			try {
				const stat = await fs.stat(candidate);
				if (stat.isFile()) return await fs.readFile(candidate, "utf8");
			} catch {
				// Not a file -> treat as inline JS source
			}
			return entry;
		}),
	);
}

export async function applyInsecure(page: Page): Promise<CDPSession> {
	const session = await page.createCDPSession();
	try {
		await session.send("Security.setIgnoreCertificateErrors", { ignore: true });
		return session;
	} catch (error) {
		await session.detach().catch(() => undefined);
		throw error;
	}
}
