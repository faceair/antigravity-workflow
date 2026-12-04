/**
 * Bun worker thread entrypoint for the persistent computer worker.
 * Derived from oh-my-pi (MIT License).
 */
import { parentPort } from "node:worker_threads";
import type { ComputerWorkerInbound, ComputerWorkerTransport } from "./protocol";
import { ComputerWorkerCore } from "./worker";

if (!parentPort) {
	throw new Error("computer worker-entry: missing parentPort");
}

const port = parentPort;
type PortTransferList = Parameters<typeof port.postMessage>[1];
const transport: ComputerWorkerTransport = {
	send(message, transfer) {
		if (transfer?.length) {
			port.postMessage(message, transfer as unknown as PortTransferList);
		} else {
			port.postMessage(message);
		}
	},
	onMessage(handler) {
		const listener = (message: unknown): void => handler(message as ComputerWorkerInbound);
		port.on("message", listener);
		return () => port.off("message", listener);
	},
	close() {
		try {
			port.close();
		} catch {
			// Already closed.
		}
		setTimeout(() => process.exit(0), 0);
	},
};

new ComputerWorkerCore(transport);
