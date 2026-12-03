/**
 * Pairs a driven page's download reports (`Page.downloadWillBegin`, named by guid, heard on the tab's debugger) with
 * Chrome's download items (`chrome.downloads.onCreated`), so the relay learns which tab started each item.
 * Derived from oh-my-pi (MIT License).
 */
export const DOWNLOAD_PAIRING_MS = 5_000;

export class DownloadPairing {
	readonly #now: () => number;
	readonly #reports: Array<{ guid: string; tabId: number; url: string; at: number }> = [];

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** Tab `tabId`'s page reported download `guid` of `url`. */
	report(guid: string, tabId: number, url: string): void {
		this.#dropAgedReports();
		if (this.#reports.some(report => report.guid === guid)) return;
		this.#reports.push({ guid, tabId, url, at: this.#now() });
	}

	/** The tab whose page reported the download Chrome just created for `url`, if one did. */
	created(url: string): number | undefined {
		this.#dropAgedReports();
		const index = this.#reports.findIndex(report => report.url === url);
		if (index < 0) return undefined;
		const [report] = this.#reports.splice(index, 1);
		return report?.tabId;
	}

	#dropAgedReports(): void {
		const oldest = this.#now() - DOWNLOAD_PAIRING_MS;
		while (this.#reports.length > 0 && this.#reports[0]!.at < oldest) this.#reports.shift();
	}
}
