import { MessagePort, parentPort } from "node:worker_threads";
import { WorkerCore } from "./worker-core";
import type { Transport, WorkerInbound, WorkerOutbound, WorkerOutboxMessage } from "./worker-protocol";

if (!parentPort) throw new Error("js worker-entry: missing parentPort");

const port = parentPort;
let outbox: MessagePort | undefined;

function isOutbox(data: unknown): data is WorkerOutboxMessage {
	return (
		typeof data === "object" &&
		data !== null &&
		Reflect.get(data, "type") === "outbox" &&
		Reflect.get(data, "port") instanceof MessagePort
	);
}

const transport: Transport = {
	send: (msg: WorkerOutbound) => (outbox ?? port).postMessage(msg),
	onMessage: handler => {
		const receive = (data: unknown): void => {
			if (isOutbox(data)) outbox = data.port;
			else handler(data as WorkerInbound);
		};
		port.on("message", receive);
		return () => port.off("message", receive);
	},
	close: () => {
		try {
			port.close();
		} catch {
			// Already closed.
		}
		setTimeout(() => process.exit(0), 0);
	},
};

new WorkerCore(transport);
