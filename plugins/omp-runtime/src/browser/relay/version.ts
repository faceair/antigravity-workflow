/**
 * Version helpers for the browser relay protocol.
 * Derived from oh-my-pi (MIT License).
 */

export const RELAY_VERSION = "1.0.0";

/** True when `version` is a valid semver string omp/relay recognizes. */
export function isOmpVersion(version: string): boolean {
	return /^(?=.{5,64}$)\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.test(version);
}

/** Whether a reported version is provably older than `than`: "" (unreported) is older than any reported one. */
export function isOlderOmpVersion(version: string, than: string): boolean {
	if (version === "") return than !== "";
	return isOmpVersion(version) && isOmpVersion(than) && Bun.semver.order(version, than) < 0;
}
