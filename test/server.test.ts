import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientMessage, RoomView, ServerMessage } from '@jakechen/arcade-core';
import { WebSocket } from 'ws';
import { startServer } from '../src/server.ts';

const HEARTBEAT_MS = 100;
const GRACE_MS = 400;
let port: number;
const clients: Client[] = [];

class Client {
	readonly socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
	room: RoomView | null = null;
	token = '';
	error = '';
	closeCode = 0;
	answersPings = true;

	constructor() {
		clients.push(this);
		this.socket.on('message', (data) => this.#receive(JSON.parse(data.toString())));
		this.socket.on('close', (code) => (this.closeCode = code));
	}

	#receive(message: ServerMessage) {
		if (message.type === 'welcome') this.token = message.payload.token;
		if (message.type === 'room') this.room = message.payload.room;
		if (message.type === 'error') this.error = message.payload.message;
		if (message.type === 'ping' && this.answersPings) this.send({ type: 'pong', payload: {} });
	}

	send(message: ClientMessage) {
		this.sendText(JSON.stringify(message));
	}

	sendText(text: string) {
		this.socket.send(text);
	}

	async fails(message: ClientMessage, expected: RegExp) {
		this.error = '';
		this.send(message);
		await until(() => this.error !== '');
		assert.match(this.error, expected);
	}

	get table() {
		assert.ok(this.room && this.room.phase !== 'setup');
		return this.room;
	}
}

async function until(check: () => boolean) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > end) throw new Error(`Waited too long for ${check}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function connect(first: ClientMessage): Promise<Client> {
	const client = new Client();
	await until(() => client.socket.readyState === WebSocket.OPEN);
	client.send(first);
	return client;
}

async function login(name: string): Promise<Client> {
	const client = await connect({ type: 'login', payload: { name } });
	await until(() => client.token !== '');
	return client;
}

async function makeRoom(...names: string[]): Promise<Client[]> {
	const players = await Promise.all(names.map(login));
	players[0].send({ type: 'createRoom', payload: {} });
	await until(() => players[0].room !== null);
	for (const player of players.slice(1)) {
		player.send({ type: 'joinRoom', payload: { code: players[0].room!.code.toLowerCase() } });
		await until(() => player.room !== null);
	}
	await until(() => players.every((player) => player.room?.players.length === names.length));
	return players;
}

async function startGame(): Promise<Client[]> {
	const players = await makeRoom('Ana', 'Ben', 'Cal');
	players[0].send({ type: 'start', payload: {} });
	await until(() => players.every((player) => player.room?.phase === 'bidding'));
	return players;
}

const bid = (quantity: number, face: 1 | 2 | 3 | 4 | 5 | 6): ClientMessage => ({ type: 'bid', payload: { quantity, face } });

before(async () => {
	port = await startServer({ port: 0, heartbeatMs: HEARTBEAT_MS, graceMs: GRACE_MS });
});

after(() => {
	for (const client of clients) client.socket.terminate();
	setTimeout(() => process.exit(), 100).unref();
});

describe('joining', () => {
	it('needs a login before anything else', async () => {
		const client = await connect({ type: 'createRoom', payload: {} });
		await until(() => client.error !== '');
		assert.equal(client.error, 'Log in first.');
	});

	it('tells everyone in the room when someone joins', async () => {
		const players = await makeRoom('Ana', 'Ben', 'Cal');
		for (const { room } of players) assert.deepEqual(room!.players.map(({ name }) => name), ['Ana', 'Ben', 'Cal']);
	});

	it('refuses a wrong code, a repeated name, a full room and a late player', async () => {
		const players = await makeRoom('Ana', 'Ben', 'Cal');
		const joinRoom: ClientMessage = { type: 'joinRoom', payload: { code: players[0].room!.code } };
		const late = await login('Dan');
		await late.fails({ type: 'joinRoom', payload: { code: '????' } }, /no room/);
		await (await login('ana')).fails(joinRoom, /same name/);
		players[0].send({ type: 'start', payload: {} });
		await until(() => players[0].room?.phase === 'bidding');
		await late.fails(joinRoom, /already started/);

		const full = await makeRoom('A', 'B', 'C', 'D', 'E', 'F');
		await late.fails({ type: 'joinRoom', payload: { code: full[0].room!.code } }, /full/);
	});
});

describe('checking messages', () => {
	it('refuses messages with the wrong shape, and keeps the connection open', async () => {
		const client = await login('Ana');
		const bad = [
			'hello',
			'null',
			'{}',
			'{"type":"iWon","payload":{}}',
			'{"type":"challenge"}',
			'{"type":"bid","payload":{"quantity":1.5,"face":2}}',
			'{"type":"bid","payload":{"quantity":1,"face":7}}',
			'{"type":"start","payload":{"winner":"Ana"}}'
		];
		for (const text of bad) {
			client.error = '';
			client.sendText(text);
			await until(() => client.error !== '');
			assert.match(client.error, /didn't understand/);
		}
		client.send({ type: 'createRoom', payload: {} });
		await until(() => client.room !== null);
	});

	it('refuses moves that break the rules', async () => {
		const players = await startGame();
		const { turn } = players[0].table;
		const current = players[turn];
		const other = players[(turn + 1) % 3];

		await other.fails(bid(1, 2), /not your turn/);
		await current.fails(bid(16, 2), /bid must raise/);
		await current.fails({ type: 'challenge', payload: {} }, /no bid/);
		await current.fails({ type: 'nextRound', payload: {} }, /isn't over/);
		await players[1].fails({ type: 'newGame', payload: {} }, /Only the host/);
		await players[0].fails({ type: 'newGame', payload: {} }, /isn't over/);
	});

	it('only lets the host start, with enough players', async () => {
		const [ana, ben] = await makeRoom('Ana', 'Ben');
		await ben.fails({ type: 'start', payload: {} }, /Only the host/);
		await ana.fails({ type: 'start', payload: {} }, /at least 3/);
	});
});

describe('playing', () => {
	it("never sends another player's dice", async () => {
		const players = await startGame();
		for (const [seat, player] of players.entries()) {
			assert.equal(player.table.you, seat);
			for (const [i, { dice }] of player.table.players.entries()) {
				assert.equal(dice.length, 5);
				assert.equal(dice.every((die) => (i === seat ? typeof die === 'number' : die === null)), true);
			}
		}
	});

	it('plays a whole game, then starts again', async () => {
		const players = await startGame();
		const [watcher] = players;
		const act = async (message: ClientMessage) => {
			const before = watcher.room;
			players[watcher.table.turn].send(message);
			await until(() => watcher.room !== before && players.every((player) => player.room?.phase === watcher.room?.phase));
			await new Promise((resolve) => setTimeout(resolve, 10));
		};
		while (watcher.table.phase !== 'finished') {
			await act(bid(1, 2));
			await act({ type: 'challenge', payload: {} });
			if (watcher.table.phase === 'reveal') await act({ type: 'nextRound', payload: {} });
		}
		assert.equal(watcher.table.players.filter(({ dice }) => dice.length > 0).length, 1);
		watcher.send({ type: 'newGame', payload: {} });
		await until(() => players.every((player) => player.room?.phase === 'setup'));
	});
});

describe('dropped connections', () => {
	it('shows a dropped player as away, and gives them their seat back', async () => {
		const players = await startGame();
		const dice = players[1].table.players[1].dice;
		players[1].socket.terminate();
		await until(() => players[0].table.players[1].connected === false);

		const back = await connect({ type: 'resume', payload: { token: players[1].token } });
		await until(() => back.room !== null && players[0].table.players[1].connected);
		assert.equal(back.table.you, 1);
		assert.deepEqual(back.table.players[1].dice, dice);
	});

	it('stops the game if they stay away too long, and forgets them', async () => {
		const players = await startGame();
		players[1].socket.terminate();
		await until(() => players[0].room?.phase === 'setup');
		assert.equal(players[0].room!.notice, 'Ben left, so the game stopped.');
		assert.equal(players[0].room!.players.length, 2);

		const late = await connect({ type: 'resume', payload: { token: players[1].token } });
		await until(() => late.closeCode !== 0);
		assert.equal(late.closeCode, 4001);
	});

	it('notices a player who goes quiet without closing', async () => {
		const players = await startGame();
		players[2].answersPings = false;
		await until(() => players[0].table.players[2].connected === false);
		assert.equal(players[0].table.players[1].connected, true);
	});

	it('makes someone else the host when the host leaves', async () => {
		const [ana, ben] = await makeRoom('Ana', 'Ben');
		ana.send({ type: 'leaveRoom', payload: {} });
		await until(() => ben.room?.host === 'Ben' && ana.room === null);
		assert.equal(ben.room!.notice, 'Ana left.');
	});

	it('closes the old tab when the same player opens another', async () => {
		const ana = await login('Ana');
		await connect({ type: 'resume', payload: { token: ana.token } });
		await until(() => ana.closeCode === 4001);
	});
});
