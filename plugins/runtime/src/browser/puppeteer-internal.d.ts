/**
 * Ambient declarations for Puppeteer runtime methods marked @internal in upstream .d.ts.
 */
import type { ElementHandle, Frame, Realm } from "puppeteer-core";

declare module "puppeteer-core" {
	interface Frame {
		isolatedRealm(): Realm;
		mainRealm(): Realm;
	}
	interface Realm {
		adoptHandle<T extends ElementHandle<Node>>(handle: T): Promise<T>;
	}
	interface ElementHandle<ElementType extends Node = Element> {
		readonly realm: Realm;
	}
}
