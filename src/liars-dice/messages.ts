import type { ClientMessage, ErrorStatus } from '@jakechen/arcade-core';
import { z } from 'zod';

export class GameError extends Error {
	readonly status: ErrorStatus;

	constructor(status: ErrorStatus, message: string) {
		super(message);
		this.status = status;
	}
}

type MessageType = ClientMessage['type'];
type PayloadOf<T extends MessageType> = Extract<ClientMessage, { type: T }>['payload'];

const empty = z.strictObject({});

const payloads: { [T in MessageType]: z.ZodType<PayloadOf<T>> } = {
	authenticate: z.strictObject({ ticket: z.string().max(1000) }),
	join: z.strictObject({ roomId: z.string().max(20) }),
	watch: z.strictObject({ roomId: z.string().max(20) }),
	start: empty,
	bid: z.strictObject({ quantity: z.int(), face: z.literal([1, 2, 3, 4, 5, 6]) }),
	challenge: empty,
	leave: empty,
	ping: empty
};

const isMessageType = (type: string): type is MessageType => Object.hasOwn(payloads, type);

const envelope = z.strictObject({ type: z.string().refine(isMessageType), payload: z.unknown() });

export function parseClientMessage(text: string): ClientMessage {
	try {
		const { type, payload } = envelope.parse(JSON.parse(text));
		return { type, payload: payloads[type as MessageType].parse(payload) } as ClientMessage;
	} catch {
		throw new GameError(400, "The server didn't understand that message.");
	}
}
