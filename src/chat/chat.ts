import { ObjectId } from 'mongodb';
import type { ChatMessageDoc, Db } from '../db.ts';
import type { TicketUser } from '../liars-dice/tickets.ts';
import type { ChatMessage, ChatServerMessage } from './messages.ts';

const PAGE_SIZE = 50;

export interface ChatConnection {
	send(message: ChatServerMessage): void;
	isOpen(): boolean;
}

function toChatMessage(doc: ChatMessageDoc): ChatMessage {
	return {
		id: doc._id.toHexString(),
		userId: doc.userId.toHexString(),
		username: doc.username,
		text: doc.text,
		sentAt: doc.sentAt.toISOString()
	};
}

export class Chat {
	readonly #db: Db;
	readonly #connections = new Set<ChatConnection>();
	#queue: Promise<void> = Promise.resolve();

	constructor(db: Db) {
		this.#db = db;
	}

	join(connection: ChatConnection): Promise<void> {
		return this.#inOrder(async () => {
			connection.send({ type: 'history', payload: await this.#page() });
			if (connection.isOpen()) this.#connections.add(connection);
		});
	}

	leave(connection: ChatConnection): void {
		this.#connections.delete(connection);
	}

	say(user: TicketUser, text: string): Promise<void> {
		return this.#inOrder(async () => {
			const doc: ChatMessageDoc = {
				_id: new ObjectId(),
				userId: new ObjectId(user.id),
				username: user.username,
				text,
				sentAt: new Date()
			};
			await this.#db.chatMessages.insertOne(doc);
			const message = toChatMessage(doc);
			for (const connection of this.#connections) connection.send({ type: 'message', payload: message });
		});
	}

	async sendOlder(connection: ChatConnection, before: string): Promise<void> {
		connection.send({ type: 'older', payload: await this.#page(before) });
	}

	async #page(before?: string): Promise<{ messages: ChatMessage[]; more: boolean }> {
		const filter = before ? { _id: { $lt: new ObjectId(before) } } : {};
		const docs = await this.#db.chatMessages.find(filter, { sort: { _id: -1 }, limit: PAGE_SIZE + 1 }).toArray();
		return {
			messages: docs.slice(0, PAGE_SIZE).reverse().map(toChatMessage),
			more: docs.length > PAGE_SIZE
		};
	}

	#inOrder(work: () => Promise<void>): Promise<void> {
		const result = this.#queue.then(work);
		this.#queue = result.catch(() => {});
		return result;
	}
}
