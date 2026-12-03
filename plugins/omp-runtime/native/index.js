import { adaptDesktopSession } from "./desktop-adapter.js";
import { loadNative, missingNativeClass, missingNativeExport } from "./loader.js";

const nativeBindings = loadNative();

export const DesktopSession = adaptDesktopSession(nativeBindings.DesktopSession);
export const MacOSFrontApp = nativeBindings.MacOSFrontApp ?? missingNativeClass("MacOSFrontApp");
export const PowerAssertion = nativeBindings.PowerAssertion ?? missingNativeClass("PowerAssertion");

export const closeDesktopEventTaps =
	nativeBindings.closeDesktopEventTaps ?? missingNativeExport("closeDesktopEventTaps");
export const desktopEscapeStops =
	nativeBindings.desktopEscapeStops ?? missingNativeExport("desktopEscapeStops");
export const desktopWindowRoster =
	nativeBindings.desktopWindowRoster ?? missingNativeExport("desktopWindowRoster");
export const forgetDesktopEscapeStops =
	nativeBindings.forgetDesktopEscapeStops ?? missingNativeExport("forgetDesktopEscapeStops");
export const macOSFrontApp =
	nativeBindings.macOSFrontApp ?? missingNativeExport("macOSFrontApp");

export const DesktopKeyboardReturn = {
	HandedBack: "handedBack",
	LeftAsChosen: "leftAsChosen",
	Kept: "kept",
	FrontOnly: "frontOnly",
	NotSent: "notSent",
};
