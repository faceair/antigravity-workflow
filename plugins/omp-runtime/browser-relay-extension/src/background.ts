/// <reference path="./chrome.d.ts" />
/**
 * omp-runtime Chrome Relay — standalone panel-free MV3 service worker.
 */
import { restoreRelayGroups } from "./worker/groups";
import { connectRelay, setRelayHandlers } from "./worker/relay";
import { installRelayEvents, setDownloadNaming } from "./worker/relay-events";
import { runRelayRpc } from "./worker/relay-rpc";

setRelayHandlers({
	rpc: runRelayRpc,
	disconnected: () => {
		setDownloadNaming(false);
		void restoreRelayGroups();
	},
});

installRelayEvents();

chrome.action.onClicked.addListener(() => {
	connectRelay();
});

chrome.tabs.onActivated.addListener(() => {
	connectRelay();
});

chrome.alarms?.create("omp-relay-keepalive", { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm.addListener(alarm => {
	if (alarm.name === "omp-relay-keepalive") connectRelay();
});

connectRelay();
