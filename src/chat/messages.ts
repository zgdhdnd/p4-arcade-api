import { z } from 'zod';

export const MAX_TEXT = 500;

export interface ChatMessage {
	id: string;
	userId: string;
	username: string;
	text: string;
	sentAt: string;
}

export type ChatServerMessage =
	| { type: 'history'; payload: { messages: ChatMessage[]; more: boolean } }
	| { type: 'older'; payload: { messages: ChatMessage[]; more: boolean } }
	| { type: 'message'; payload: ChatMessage }
	| { type: 'error'; payload: { message: string } }
	| { type: 'pong'; payload: Record<string, never> };

const clientMessage = z.discriminatedUnion('type', [
	z.strictObject({ type: z.literal('authenticate'), payload: z.strictObject({ ticket: z.string().max(1000) }) }),
	z.strictObject({ type: z.literal('message'), payload: z.strictObject({ text: z.string().trim().min(1).max(MAX_TEXT) }) }),
	z.strictObject({ type: z.literal('older'), payload: z.strictObject({ before: z.string().regex(/^[a-f\d]{24}$/) }) }),
	z.strictObject({ type: z.literal('ping'), payload: z.strictObject({}) })
]);

export type ChatClientMessage = z.infer<typeof clientMessage>;

export function parseChatMessage(text: string): ChatClientMessage | null {
	try {
		return clientMessage.parse(JSON.parse(text));
	} catch {
		return null;
	}
}
