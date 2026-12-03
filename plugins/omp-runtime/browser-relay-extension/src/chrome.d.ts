declare namespace chrome {
	interface Event<T extends (...args: never[]) => unknown> {
		addListener(callback: T): void;
		removeListener(callback: T): void;
	}

	namespace runtime {
		interface Port {
			name: string;
			postMessage(message: unknown): void;
			disconnect(): void;
			onMessage: Event<(message: any, port: Port) => void>;
			onDisconnect: Event<(port: Port) => void>;
		}
		interface RuntimeApi {
			readonly id: string;
			readonly lastError: { message?: string } | undefined;
			connectNative(application: string): Port;
			reload(): void;
		}
	}

	namespace action {
		interface ActionApi {
			setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
			setTitle(details: { title: string; tabId?: number }): Promise<void>;
			setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<void>;
			readonly onClicked: Event<(tab: tabs.Tab) => void>;
		}
	}

	namespace storage {
		interface StorageArea {
			get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
			set(items: Record<string, unknown>): Promise<void>;
		}
		interface StorageApi {
			readonly local: StorageArea;
			readonly session: StorageArea;
		}
	}

	namespace tabs {
		interface Tab {
			id?: number;
			windowId: number;
			url?: string;
			pendingUrl?: string;
			title?: string;
			active: boolean;
			discarded?: boolean;
			pinned: boolean;
			groupId: number;
			openerTabId?: number;
			status?: string;
			favIconUrl?: string;
			width?: number;
			height?: number;
		}

		interface OnUpdatedInfo {
			status?: string;
			url?: string;
			title?: string;
			groupId?: number;
			favIconUrl?: string;
		}

		interface TabsApi {
			query(queryInfo: { groupId?: number; active?: boolean; windowId?: number }): Promise<Tab[]>;
			get(tabId: number): Promise<Tab>;
			create(createProperties: { url?: string; active?: boolean }): Promise<Tab>;
			update(tabId: number, updateProperties: { url?: string; active?: boolean }): Promise<Tab>;
			remove(tabIds: number | number[]): Promise<void>;
			goBack(tabId: number): Promise<void>;
			goForward(tabId: number): Promise<void>;
			reload(tabId: number): Promise<void>;
			group(options: {
				tabIds: [number, ...number[]] | number;
				groupId?: number;
				createProperties?: { windowId?: number };
			}): Promise<number>;
			ungroup(tabIds: [number, ...number[]] | number): Promise<void>;
			readonly onCreated: Event<(tab: Tab) => void>;
			readonly onUpdated: Event<(tabId: number, changeInfo: OnUpdatedInfo, tab: Tab) => void>;
			readonly onActivated: Event<(activeInfo: { tabId: number; windowId: number }) => void>;
			readonly onRemoved: Event<(tabId: number, removeInfo: { windowId: number; isWindowClosing: boolean }) => void>;
		}
	}

	namespace tabGroups {
		type Color = "grey" | "blue" | "red" | "yellow" | "green" | "pink" | "purple" | "cyan" | "orange";
		interface TabGroup {
			id: number;
			windowId: number;
			title?: string;
			color: Color;
		}
		interface TabGroupsApi {
			readonly TAB_GROUP_ID_NONE: number;
			query(queryInfo: { title?: string; windowId?: number }): Promise<TabGroup[]>;
			get(groupId: number): Promise<TabGroup>;
			update(groupId: number, updateProperties: { title?: string; color?: Color }): Promise<TabGroup>;
		}
	}

	namespace windows {
		interface WindowsApi {
			update(windowId: number, updateInfo: { focused?: boolean }): Promise<unknown>;
		}
	}

	namespace debuggerTypes {
		interface Debuggee {
			tabId?: number;
			targetId?: string;
		}
		interface DebuggerSession {
			tabId?: number;
			sessionId?: string;
		}
		interface TargetInfo {
			attached: boolean;
			tabId?: number;
			type: string;
			url: string;
			title: string;
		}
		interface DebuggerApi {
			getTargets(): Promise<TargetInfo[]>;
			attach(target: Debuggee, requiredVersion: string): Promise<void>;
			detach(target: Debuggee): Promise<void>;
			sendCommand(
				target: Debuggee | DebuggerSession,
				method: string,
				commandParams?: Record<string, unknown>,
			): Promise<unknown>;
			readonly onEvent: Event<
				(source: DebuggerSession, method: string, params?: Record<string, unknown>) => void
			>;
			readonly onDetach: Event<(source: Debuggee, reason: string) => void>;
		}
	}

	namespace scripting {
		interface InjectionResult<T> {
			frameId: number;
			result?: T;
		}
		interface ScriptingApi {
			executeScript<Args extends unknown[], Result>(injection: {
				target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
				world?: "ISOLATED" | "MAIN";
				injectImmediately?: boolean;
				args?: Args;
				func: (...args: Args) => Result | Promise<Result>;
			}): Promise<Array<InjectionResult<Awaited<Result>>>>;
		}
	}

	namespace dom {
		interface DomApi {
			openOrClosedShadowRoot(element: any): any;
		}
	}

	namespace downloads {
		interface DownloadItem {
			id: number;
			url: string;
			finalUrl: string;
			referrer: string;
			filename: string;
			mime: string;
			totalBytes: number;
			fileSize: number;
			bytesReceived: number;
			state: "in_progress" | "interrupted" | "complete";
			error?: string;
			danger: string;
			startTime: string;
			endTime?: string;
			byExtensionId?: string;
		}
		interface FilenameSuggestion {
			filename: string;
			conflictAction?: "uniquify" | "overwrite" | "prompt";
		}
		interface DownloadsApi {
			download(options: { url: string }): Promise<number>;
			search(query: { id?: number }): Promise<DownloadItem[]>;
			readonly onCreated: Event<(downloadItem: DownloadItem) => void>;
			readonly onChanged: Event<(downloadDelta: Record<string, unknown> & { id: number }) => void>;
			readonly onDeterminingFilename:
				| Event<(downloadItem: DownloadItem, suggest: (suggestion?: FilenameSuggestion) => void) => boolean | void>
				| undefined;
		}
	}

	namespace contentSettings {
		interface ContentSettingsApi {
			readonly automaticDownloads:
				| {
						get(details: { primaryUrl: string }): Promise<{ setting: "allow" | "block" | "ask" }>;
						set(details: { primaryPattern: string; setting: "allow" | "block" | "ask" }): Promise<void>;
				  }
				| undefined;
		}
	}

	namespace alarms {
		interface Alarm {
			name: string;
		}
		interface AlarmsApi {
			create(name: string, alarmInfo: { periodInMinutes?: number }): void;
			readonly onAlarm: Event<(alarm: Alarm) => void>;
		}
	}
}

declare const chrome: {
	readonly runtime: chrome.runtime.RuntimeApi;
	readonly action: chrome.action.ActionApi;
	readonly storage: chrome.storage.StorageApi;
	readonly tabs: chrome.tabs.TabsApi;
	readonly tabGroups: chrome.tabGroups.TabGroupsApi;
	readonly windows: chrome.windows.WindowsApi;
	readonly debugger: chrome.debuggerTypes.DebuggerApi;
	readonly scripting: chrome.scripting.ScriptingApi;
	readonly dom: chrome.dom.DomApi;
	readonly downloads: chrome.downloads.DownloadsApi | undefined;
	readonly contentSettings: chrome.contentSettings.ContentSettingsApi | undefined;
	readonly alarms: chrome.alarms.AlarmsApi | undefined;
};
