import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectId, type MongoClient } from 'mongodb';
import { WebSocket } from 'ws';
import type { ChatClientMessage, ChatMessage, ChatServerMessage } from '../src/chat/messages.ts';
import { connect, type Db } from '../src/db.ts';
import { createTickets } from '../src/liars-dice/tickets.ts';
import { startServer } from '../src/server.ts';

const SECRET = 'test secret';
const tickets = createTickets(SECRET);
const ann = { id: new ObjectId().toHexString(), username: 'Ann' };
const ben = { id: new ObjectId().toHexString(), username: 'Ben' };

let mongo: MongoMemoryServer;
let client: MongoClient;
let db: Db;
let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
	mongo = await MongoMemoryServer.create();
	({ client, db } = await connect(mongo.getUri(), 'chat-test'));
	server = await startServer({ db, port: 0, ticketSecret: SECRET });
});

beforeEach(async () => {
	await db.chatMessages.deleteMany({});
});

after(async () => {
	server.stop();
	await client.close();
	await mongo.stop();
});

async function until(check: () => boolean) {
	const deadline = Date.now() + 4000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting');
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

class Chatter {
	readonly socket: WebSocket;
	readonly received: ChatServerMessage[] = [];
	closeCode: number | null = null;

	constructor(port = server.port) {
		this.socket = new WebSocket(`ws://localhost:${port}/ws/chat`);
		this.socket.on('message', (data) => this.received.push(JSON.parse(data.toString())));
		this.socket.on('close', (code) => (this.closeCode = code));
	}

	async opened() {
		await until(() => this.socket.readyState === WebSocket.OPEN);
		return this;
	}

	send(message: ChatClientMessage) {
		this.socket.send(JSON.stringify(message));
	}

	async next<T extends ChatServerMessage['type']>(type: T) {
		await until(() => this.received.some((message) => message.type === type));
		const index = this.received.findIndex((message) => message.type === type);
		return this.received.splice(index, 1)[0] as Extract<ChatServerMessage, { type: T }>;
	}
}

async function enter(user: { id: string; username: string }, port = server.port) {
	const chatter = await new Chatter(port).opened();
	chatter.send({ type: 'authenticate', payload: { ticket: tickets.issue(user) } });
	const { payload } = await chatter.next('history');
	return { chatter, history: payload };
}

const texts = (messages: ChatMessage[]) => messages.map((message) => message.text);

describe('chat', () => {
	it('sends each message to everyone, with the name of the sender', async () => {
		const { chatter: a } = await enter(ann);
		const { chatter: b } = await enter(ben);
		a.send({ type: 'message', payload: { text: '  Hello 你好 <b>hi</b>  ' } });

		for (const chatter of [a, b]) {
			const { payload } = await chatter.next('message');
			assert.equal(payload.text, 'Hello 你好 <b>hi</b>');
			assert.equal(payload.username, 'Ann');
			assert.equal(payload.userId, ann.id);
		}
	});

	it('keeps the history after the server restarts', async () => {
		const first = await startServer({ db, port: 0, ticketSecret: SECRET });
		const { chatter } = await enter(ann, first.port);
		chatter.send({ type: 'message', payload: { text: 'Remember me' } });
		await chatter.next('message');
		first.stop();
		await until(() => chatter.closeCode !== null);

		const { history } = await enter(ben);
		assert.deepEqual(texts(history.messages), ['Remember me']);
		assert.equal(history.messages[0].username, 'Ann');
		assert.equal(history.more, false);
	});

	it('loads long histories in pages of 50, oldest first', async () => {
		await db.chatMessages.insertMany(
			Array.from({ length: 120 }, (_, i) => ({
				_id: new ObjectId(),
				userId: new ObjectId(ann.id),
				username: ann.username,
				text: `${i}`,
				sentAt: new Date()
			}))
		);
		const { chatter, history } = await enter(ben);
		let all = history.messages;
		let more = history.more;
		assert.equal(all.length, 50);
		while (more) {
			chatter.send({ type: 'older', payload: { before: all[0].id } });
			const { payload } = await chatter.next('older');
			all = [...payload.messages, ...all];
			more = payload.more;
		}
		assert.deepEqual(texts(all), Array.from({ length: 120 }, (_, i) => `${i}`));
	});

	it('never loses or repeats a message sent while someone is joining', async () => {
		const { chatter: a } = await enter(ann);
		const { chatter: b } = await enter(ben);
		const late = await new Chatter().opened();
		a.send({ type: 'message', payload: { text: 'one' } });
		late.send({ type: 'authenticate', payload: { ticket: tickets.issue(ben) } });
		b.send({ type: 'message', payload: { text: 'two' } });

		const { payload } = await late.next('history');
		await until(() => payload.messages.length + late.received.length === 2);
		const live = late.received.flatMap((message) => (message.type === 'message' ? [message.payload] : []));
		assert.deepEqual(texts([...payload.messages, ...live]).sort(), ['one', 'two']);
	});

	it('refuses people without a valid ticket', async () => {
		const noTicket = await new Chatter().opened();
		noTicket.send({ type: 'message', payload: { text: 'let me in' } });
		await until(() => noTicket.closeCode === 4401);

		const fake = await new Chatter().opened();
		fake.send({ type: 'authenticate', payload: { ticket: createTickets('wrong secret').issue(ann) } });
		await until(() => fake.closeCode === 4401);
		assert.equal(await db.chatMessages.countDocuments(), 0);
	});

	it('refuses empty, too long and too fast messages without saving them', async () => {
		const { chatter } = await enter(ann);
		chatter.send({ type: 'message', payload: { text: '   ' } });
		await chatter.next('error');
		chatter.send({ type: 'message', payload: { text: 'x'.repeat(501) } });
		await chatter.next('error');
		chatter.socket.send('not json');
		await chatter.next('error');

		chatter.send({ type: 'message', payload: { text: 'first' } });
		chatter.send({ type: 'message', payload: { text: 'second' } });
		assert.match((await chatter.next('error')).payload.message, /too fast/);
		await chatter.next('message');
		assert.equal(await db.chatMessages.countDocuments(), 1);
	});

	it('refuses sockets on an unknown address and keeps running', async () => {
		const socket = new WebSocket(`ws://localhost:${server.port}/nope`);
		await new Promise((resolve) => socket.on('error', resolve));
		const { history } = await enter(ann);
		assert.deepEqual(history.messages, []);
	});
});
