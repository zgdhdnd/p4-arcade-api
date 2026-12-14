import type { ClientMessage } from '@jakechen/arcade-core';
import { z } from 'zod';

export class GameError extends Error {}

const empty = z.strictObject({});

const clientMessage: z.ZodType<ClientMessage> = z.discriminatedUnion('type', [
	z.strictObject({ type: z.literal('login'), payload: z.strictObject({ name: z.string().trim().min(1).max(20) }) }),
	z.strictObject({ type: z.literal('resume'), payload: z.strictObject({ token: z.string().max(100) }) }),
	z.strictObject({ type: z.literal('createRoom'), payload: empty }),
	z.strictObject({ type: z.literal('joinRoom'), payload: z.strictObject({ code: z.string().trim().toUpperCase().max(20) }) }),
	z.strictObject({ type: z.literal('leaveRoom'), payload: empty }),
	z.strictObject({ type: z.literal('start'), payload: empty }),
	z.strictObject({
		type: z.literal('bid'),
		payload: z.strictObject({ quantity: z.int(), face: z.literal([1, 2, 3, 4, 5, 6]) })
	}),
	z.strictObject({ type: z.literal('challenge'), payload: empty }),
	z.strictObject({ type: z.literal('nextRound'), payload: empty }),
	z.strictObject({ type: z.literal('newGame'), payload: empty }),
	z.strictObject({ type: z.literal('pong'), payload: empty })
]);

export function parseMessage(text: string): ClientMessage {
	try {
		return clientMessage.parse(JSON.parse(text));
	} catch {
		throw new GameError("The server didn't understand that message.");
	}
}
