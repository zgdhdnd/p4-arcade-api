import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { MongoClient } from 'mongodb';
import { WebSocket } from 'ws';
import { lowestRaise, type ClientMessage, type RoomState, type ServerMessage } from '@jakechen/arcade-core';
import { connect, type Db } from '../src/db.ts';
import type { Timing } from '../src/liars-dice/room.ts';
import { startServer } from '../src/server.ts';
import { createTickets } from '../src/liars-dice/tickets.ts';

const SECRET = 'test secret';

interface Account {
	id: string;
	name: string;
	token: string;
}

let mongo: MongoMemoryServer;
let client: MongoClient;
let db: Db;
let accounts: Account[];
const running: { port: number; stop: () => void }[] = [];

async function serverWith(timing: Partial<Timing> = {}) {
	const server = await startServer({ db, port: 0, ticketSecret: SECRET, timing: { revealMs: 30, ...timing } });
	running.push(server);
	return server.port;
}

async function call(port: number, method: string, path: string, token?: string, body?: unknown) {
	const response = await fetch(`http://localhost:${port}${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, data: await response.json() };
}

class Player {
	readonly account: Account;
	readonly socket: WebSocket;
	readonly received: ServerMessage[] = [];
	state: RoomState | null = null;
	closeCode: number | null = null;

	constructor(port: number, account: Account) {
		this.account = account;
		this.socket = new WebSocket(`ws://localhost:${port}/ws`);
		this.socket.on('message', (data) => {
			const message: ServerMessage = JSON.parse(data.toString());
			this.received.push(message);
			if (message.type === 'state') this.state = message.payload;
		});
		this.socket.on('close', (code) => (this.closeCode = code));
	}

	async opened() {
		await until(() => this.socket.readyState === WebSocket.OPEN);
		return this;
	}

	send(message: ClientMessage) {
		this.socket.send(JSON.stringify(message));
	}

	errors() {
		return this.received.filter((message) => message.type === 'error').map((message) => message.payload.status);
	}

	async waitFor(check: (state: RoomState) => boolean) {
		await until(() => this.state !== null && check(this.state));
		return this.state!;
	}
}

async function until(check: () => boolean, ms = 4000) {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting');
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function ticketFor(port: number, account: Account): Promise<string> {
	const { status, data } = await call(port, 'POST', '/api/liars-dice/tickets', account.token);
	assert.equal(status, 201);
	return data.ticket;
}

async function newRoom(port: number): Promise<string> {
	const { status, data } = await call(port, 'POST', '/api/liars-dice', accounts[0].token);
	assert.equal(status, 201);
	assert.match(data.id, /^[A-Z2-9]{6}$/);
	return data.id;
}

async function enter(port: number, roomId: string, account: Account) {
	const player = await new Player(port, account).opened();
	player.send({ type: 'authenticate', payload: { ticket: await ticketFor(port, account) } });
	player.send({ type: 'join', payload: { roomId } });
	return player;
}

async function startGame(port: number, count = 3) {
	const roomId = await newRoom(port);
	const players: Player[] = [];
	for (const account of accounts.slice(0, count)) {
		const player = await enter(port, roomId, account);
		await player.waitFor(() => true);
		players.push(player);
	}
	await players[0].waitFor((state) => state.players.length === count);
	players[1].send({ type: 'start', payload: {} });
	for (const player of players) await player.waitFor((state) => state.status === 'bidding');
	return { roomId, players };
}

const playerOn = (players: Player[], id: string | null) => players.find((player) => player.account.id === id)!;
const onTurn = (players: Player[]) => playerOn(players, players.find((p) => p.closeCode === null)!.state!.turn);

async function bidAndChallenge(players: Player[]) {
	const bidder = onTurn(players);
	bidder.send({ type: 'bid', payload: { quantity: 1, face: 2 } });
	for (const player of players) await player.waitFor((state) => state.bid !== null);
	onTurn(players).send({ type: 'challenge', payload: {} });
	for (const player of players) await player.waitFor((state) => state.status !== 'bidding');
}

before(async () => {
	mongo = await MongoMemoryServer.create();
	({ client, db } = await connect(mongo.getUri(), 'dice-test'));
	const port = await serverWith();
	accounts = [];
	for (const name of ['Ann', 'Ben', 'Cat', 'Dan', 'Eve', 'Fay', 'Gus']) {
		const { data } = await call(port, 'POST', '/api/auth/signup', undefined, {
			email: `${name}@example.com`,
			username: name,
			password: 'correct horse'
		});
		accounts.push({ id: data.user.id, name, token: data.token });
	}
});

after(async () => {
	for (const server of running) server.stop();
	await client.close();
	await mongo.stop();
});

describe('tickets', () => {
	it('need a session, and work once', async () => {
		const port = await serverWith();
		assert.equal((await call(port, 'POST', '/api/liars-dice/tickets')).status, 401);

		const ticket = await ticketFor(port, accounts[0]);
		const first = await new Player(port, accounts[0]).opened();
		first.send({ type: 'authenticate', payload: { ticket } });
		await until(() => first.received.length === 1);
		assert.deepEqual(first.received[0], { type: 'authenticated', payload: { userId: accounts[0].id } });

		const second = await new Player(port, accounts[0]).opened();
		second.send({ type: 'authenticate', payload: { ticket } });
		await until(() => second.closeCode !== null);
		assert.equal(second.closeCode, 4401);
	});

	it('are refused when expired, forged or changed', () => {
		const user = { id: accounts[0].id, username: 'Ann' };
		assert.equal(createTickets(SECRET, -1).redeem(createTickets(SECRET, -1).issue(user)), null);
		assert.equal(createTickets(SECRET).redeem(createTickets('other secret').issue(user)), null);

		const [body, signature] = createTickets(SECRET).issue(user).split('.');
		const changed = Buffer.from(body, 'base64url').toString().replace(user.id, accounts[1].id);
		assert.equal(createTickets(SECRET).redeem(`${Buffer.from(changed).toString('base64url')}.${signature}`), null);
		assert.equal(createTickets(SECRET).redeem('nonsense'), null);

		const notJson = Buffer.from('x').toString('base64url');
		assert.equal(createTickets(SECRET).redeem(`${notJson}.${createHmac('sha256', 'wrong').update(notJson).digest('base64url')}`), null);
	});
});

describe('messages', () => {
	it('must authenticate first', async () => {
		const port = await serverWith();
		const roomId = await newRoom(port);
		const player = await new Player(port, accounts[0]).opened();
		player.send({ type: 'join', payload: { roomId } });
		await until(() => player.closeCode !== null);
		assert.deepEqual(player.errors(), [401]);
	});

	it('are refused when malformed, without breaking the game', async () => {
		const port = await serverWith();
		const { players } = await startGame(port);
		const [player] = players;
		const bad = [
			'not json',
			'null',
			'{"type":"win","payload":{}}',
			'{"type":"toString","payload":{}}',
			'{"type":"bid"}',
			'{"type":"bid","payload":{"quantity":"9","face":2}}',
			'{"type":"bid","payload":{"quantity":1,"face":7}}',
			'{"type":"start","payload":{"winner":"me"}}'
		];
		for (const text of bad) player.socket.send(text);
		await until(() => player.errors().length === bad.length);
		assert.deepEqual(new Set(player.errors()), new Set([400]));
		assert.equal(player.closeCode, null);
		player.send({ type: 'ping', payload: {} });
		await until(() => player.received.at(-1)!.type === 'pong');
	});
});

describe('rooms', () => {
	it('need a login to create, and a real code to find', async () => {
		const port = await serverWith();
		assert.equal((await call(port, 'POST', '/api/liars-dice')).status, 401);
		assert.equal((await call(port, 'GET', '/api/liars-dice/NOROOM', accounts[0].token)).status, 404);

		const roomId = await newRoom(port);
		const loggedOut = await call(port, 'GET', `/api/liars-dice/${roomId}`);
		assert.deepEqual(loggedOut, { status: 200, data: { status: 'active', id: roomId, canJoin: false } });
		const found = await call(port, 'GET', `/api/liars-dice/${roomId.toLowerCase()}`, accounts[1].token);
		assert.deepEqual(found, { status: 200, data: { status: 'active', id: roomId, canJoin: true } });

		const lost = await enter(port, 'NOROOM', accounts[0]);
		await until(() => lost.closeCode !== null);
		assert.equal(lost.closeCode, 4404);
	});

	it('only start with three connected players', async () => {
		const port = await serverWith();
		const roomId = await newRoom(port);
		const ann = await enter(port, roomId, accounts[0]);
		const ben = await enter(port, roomId, accounts[1]);
		const cat = await enter(port, roomId, accounts[2]);
		await ann.waitFor((state) => state.players.length === 3);

		cat.socket.close();
		await ann.waitFor((state) => state.players.some((player) => !player.connected));
		ann.send({ type: 'start', payload: {} });
		await until(() => ann.errors().length === 1);
		assert.deepEqual(ann.errors(), [409]);
		assert.equal(ben.state!.status, 'lobby');
	});

	it('let nobody else join once the game has started', async () => {
		const port = await serverWith();
		const { roomId } = await startGame(port);
		assert.equal((await call(port, 'GET', `/api/liars-dice/${roomId}`, accounts[3].token)).data.canJoin, false);
		assert.equal((await call(port, 'GET', `/api/liars-dice/${roomId}`, accounts[0].token)).data.canJoin, true);

		const late = await enter(port, roomId, accounts[3]);
		await until(() => late.closeCode !== null);
		assert.equal(late.closeCode, 4409);
		assert.equal(late.state, null);
	});

	it('hold six players', async () => {
		const port = await serverWith();
		const roomId = await newRoom(port);
		const players = [];
		for (const account of accounts.slice(0, 6)) players.push(await enter(port, roomId, account));
		await players[0].waitFor((state) => state.players.length === 6);
		const seventh = await enter(port, roomId, accounts[6]);
		await until(() => seventh.closeCode !== null);
		assert.equal(seventh.closeCode, 4409);

		players[5].socket.close();
		await players[0].waitFor((state) => state.players.some((player) => !player.connected));
		const replacement = await enter(port, roomId, accounts[6]);
		await replacement.waitFor((state) => state.players.length === 6);
	});

	it('do not leak into each other', async () => {
		const port = await serverWith();
		const one = await startGame(port);
		const two = await startGame(port);
		const before = JSON.stringify(two.players.map((player) => player.received.length));
		const bidder = onTurn(one.players);
		bidder.send({ type: 'bid', payload: { quantity: 2, face: 3 } });
		await one.players[0].waitFor((state) => state.bid !== null);
		assert.equal(JSON.stringify(two.players.map((player) => player.received.length)), before);
		assert.equal(two.players[0].state!.bid, null);

		const mine = await call(port, 'GET', '/api/liars-dice', accounts[0].token);
		assert.deepEqual(mine.data.mine.map((room: { id: string }) => room.id).sort(), [one.roomId, two.roomId].sort());
	});

	it('close after sitting idle', async () => {
		const port = await serverWith({ idleMs: 80 });
		const roomId = await newRoom(port);
		const ann = await enter(port, roomId, accounts[0]);
		await until(() => ann.closeCode !== null);
		assert.equal(ann.closeCode, 4410);
		assert.equal((await call(port, 'GET', `/api/liars-dice/${roomId}`, accounts[0].token)).status, 404);
	});
});

describe('the game', () => {
	it('shows each player only their own dice', async () => {
		const port = await serverWith();
		const { players } = await startGame(port);
		for (const player of players) {
			assert.equal(player.state!.you!.dice.length, 5);
			assert.deepEqual(Object.keys(player.state!.players[0]).sort(), ['connected', 'diceCount', 'id', 'username']);
			assert.equal(JSON.stringify(player.state).match(/"dice":/g)!.length, 1);
			assert.equal(JSON.stringify(player.received).includes('@example.com'), false);
		}
	});

	it('refuses moves out of turn and bids that do not raise', async () => {
		const port = await serverWith();
		const { players } = await startGame(port);
		const first = onTurn(players);
		const other = players.find((player) => player !== first)!;

		other.send({ type: 'bid', payload: { quantity: 1, face: 2 } });
		first.send({ type: 'challenge', payload: {} });
		first.send({ type: 'bid', payload: { quantity: 16, face: 2 } });
		await until(() => other.errors().length === 1 && first.errors().length === 2);
		assert.deepEqual(other.errors(), [409]);
		assert.deepEqual(first.errors(), [400, 400]);

		first.send({ type: 'bid', payload: { quantity: 3, face: 4 } });
		await first.waitFor((state) => state.bid !== null);
		const second = onTurn(players);
		await second.waitFor((state) => state.turn === second.account.id);
		second.send({ type: 'bid', payload: { quantity: 3, face: 4 } });
		second.send({ type: 'bid', payload: { quantity: 2, face: 6 } });
		await until(() => second.errors().filter((status) => status === 400).length === 2);
		assert.deepEqual(first.state!.bid, { playerId: first.account.id, quantity: 3, face: 4 });
	});

	it('reveals every hand on a challenge, takes a die, and the loser starts', async () => {
		const port = await serverWith();
		const { players } = await startGame(port);
		const hands = new Map(players.map((player) => [player.account.id, player.state!.you!.dice]));
		await bidAndChallenge(players);

		const result = players[0].state!.lastRound!;
		assert.ok(result.reason === 'challenge');
		for (const hand of result.hands) assert.deepEqual(hand.dice, hands.get(hand.playerId));
		const count = result.hands.flatMap((hand) => hand.dice).filter((die) => die === 1 || die === 2).length;
		assert.equal(result.count, count);
		assert.equal(result.loserId, count >= 1 ? result.challengerId : result.bid.playerId);

		const next = await players[0].waitFor((state) => state.round === 2);
		assert.equal(next.turn, result.loserId);
		assert.deepEqual(next.players.map((player) => player.diceCount).sort(), [4, 5, 5]);
	});

	it('plays to a winner and saves the result', async () => {
		const port = await serverWith({ revealMs: 1 });
		const { roomId, players } = await startGame(port);
		const seen = new Set<string>();
		while (players[0].state!.status !== 'finished') {
			const state = players[0].state!;
			const mover = onTurn(players);
			const key = `${state.round}:${state.turn}:${JSON.stringify(state.bid)}`;
			if (state.status === 'bidding' && mover.state!.round === state.round && !seen.has(key)) {
				seen.add(key);
				const raise = lowestRaise(state.bid, state.players.reduce((sum, player) => sum + player.diceCount, 0));
				if (state.bid && (state.bid.quantity >= 2 || !raise)) mover.send({ type: 'challenge', payload: {} });
				else mover.send({ type: 'bid', payload: state.bid ? { quantity: state.bid.quantity + 1, face: 3 } : raise! });
			}
			await new Promise((resolve) => setTimeout(resolve, 2));
		}

		const final = players[0].state!;
		const alive = final.players.filter((player) => player.diceCount > 0);
		assert.deepEqual(alive.map((player) => player.id), [final.winner]);

		const otherServer = await serverWith();
		const saved = await call(otherServer, 'GET', `/api/liars-dice/${roomId}`);
		assert.equal(saved.status, 200);
		assert.equal(saved.data.status, 'finished');
		assert.equal(saved.data.game.players[0].id, final.winner);
		assert.equal(saved.data.game.players.length, 3);
		const listed = await call(otherServer, 'GET', '/api/liars-dice');
		assert.equal(listed.data.finished.some((game: { id: string }) => game.id === roomId), true);
	});
});

describe('spectators', () => {
	async function watch(port: number, roomId: string) {
		const spectator = await new Player(port, { id: '', name: 'Spectator', token: '' }).opened();
		spectator.send({ type: 'watch', payload: { roomId } });
		return spectator;
	}

	it('see the game live without a ticket, but never any hidden dice', async () => {
		const port = await serverWith({ revealMs: 200 });
		const { roomId, players } = await startGame(port);
		const spectator = await watch(port, roomId);
		const first = await spectator.waitFor(() => true);
		assert.equal(first.you, null);
		assert.equal(first.players.length, 3);
		assert.equal(JSON.stringify(spectator.received).includes('"dice"'), false);

		const bidder = onTurn(players);
		bidder.send({ type: 'bid', payload: { quantity: 1, face: 2 } });
		const state = await spectator.waitFor((room) => room.bid !== null);
		assert.equal(state.bid!.playerId, bidder.account.id);
		assert.equal(JSON.stringify(spectator.received).includes('"dice"'), false);

		await players[0].waitFor((room) => room.bid !== null);
		onTurn(players).send({ type: 'challenge', payload: {} });
		const reveal = await spectator.waitFor((room) => room.status === 'reveal');
		assert.ok(reveal.lastRound?.reason === 'challenge');
		assert.equal(reveal.lastRound.hands.length, 3);
		assert.equal((await spectator.waitFor((room) => room.round === 2)).you, null);
	});

	it('can only watch', async () => {
		const port = await serverWith();
		const { roomId, players } = await startGame(port);
		const spectator = await watch(port, roomId);
		await spectator.waitFor(() => true);
		const before = JSON.stringify(players[0].state!.players);

		spectator.send({ type: 'bid', payload: { quantity: 1, face: 2 } });
		spectator.send({ type: 'challenge', payload: {} });
		spectator.send({ type: 'start', payload: {} });
		spectator.send({ type: 'leave', payload: {} });
		spectator.send({ type: 'join', payload: { roomId } });
		spectator.send({ type: 'authenticate', payload: { ticket: await ticketFor(port, players[0].account) } });
		await until(() => spectator.errors().length === 6);
		assert.deepEqual(new Set(spectator.errors()), new Set([403]));
		spectator.send({ type: 'ping', payload: {} });
		await until(() => spectator.received.at(-1)!.type === 'pong');
		assert.equal(players[0].state!.bid, null);
		assert.equal(JSON.stringify(players[0].state!.players), before);
	});

	it('do not count as players', async () => {
		const port = await serverWith();
		const roomId = await newRoom(port);
		const ann = await enter(port, roomId, accounts[0]);
		await enter(port, roomId, accounts[1]);
		await ann.waitFor((state) => state.players.length === 2);
		const spectator = await watch(port, roomId);
		await spectator.waitFor(() => true);
		ann.send({ type: 'start', payload: {} });
		await until(() => ann.errors().length === 1);
		assert.deepEqual(ann.errors(), [409]);

		spectator.socket.close();
		await until(() => spectator.closeCode !== null);
		const cat = await enter(port, roomId, accounts[2]);
		assert.equal((await cat.waitFor(() => true)).players.length, 3);
	});

	it('are told when a room is missing, and when it closes', async () => {
		const port = await serverWith({ idleMs: 300 });
		const lost = await watch(port, 'NOROOM');
		await until(() => lost.closeCode !== null);
		assert.equal(lost.closeCode, 4404);

		const spectator = await watch(port, await newRoom(port));
		await spectator.waitFor(() => true);
		await until(() => spectator.closeCode !== null);
		assert.equal(spectator.closeCode, 4410);
	});

	it('are limited to 50 in each room', async () => {
		const port = await serverWith();
		const roomId = await newRoom(port);
		const spectators = await Promise.all(Array.from({ length: 50 }, () => watch(port, roomId)));
		for (const spectator of spectators) await spectator.waitFor(() => true);
		const extra = await watch(port, roomId);
		await until(() => extra.closeCode !== null);
		assert.equal(extra.closeCode, 4409);

		spectators[0].socket.close();
		await until(() => spectators[0].closeCode !== null);
		await (await watch(port, roomId)).waitFor(() => true);
	});

	it('find games in progress in the lobby list, but not waiting rooms', async () => {
		const port = await serverWith();
		const { roomId } = await startGame(port);
		await newRoom(port);
		const { data } = await call(port, 'GET', '/api/liars-dice');
		assert.deepEqual(data.live, [{ id: roomId, status: 'bidding', players: ['Ann', 'Ben', 'Cat'] }]);
		assert.deepEqual((await call(port, 'GET', '/api/liars-dice', accounts[0].token)).data.live, []);
	});
});

describe('dropped connections', () => {
	it('show at once, and coming back restores the same dice', async () => {
		const port = await serverWith();
		const { roomId, players } = await startGame(port);
		const [ann, ben] = players;
		const dice = ben.state!.you!.dice;

		ben.socket.terminate();
		await ann.waitFor((state) => state.players.some((player) => player.id === ben.account.id && !player.connected));
		const back = await enter(port, roomId, ben.account);
		const state = await back.waitFor(() => true);
		assert.deepEqual(state.you!.dice, dice);
		assert.equal(state.status, 'bidding');
		await ann.waitFor((room) => room.players.every((player) => player.connected));
	});

	it('keep a player connected while another of their tabs is open', async () => {
		const port = await serverWith();
		const { roomId, players } = await startGame(port);
		const secondTab = await enter(port, roomId, players[1].account);
		await secondTab.waitFor(() => true);
		players[1].socket.close();
		await until(() => players[1].closeCode !== null);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(players[0].state!.players.every((player) => player.connected), true);
	});

	it('never block the game: running out of time costs a die', async () => {
		const port = await serverWith({ turnMs: 80 });
		const { players } = await startGame(port);
		const away = onTurn(players);
		const watcher = players.find((player) => player !== away)!;
		away.socket.terminate();
		const state = await watcher.waitFor((room) => room.lastRound?.reason === 'timeout');
		assert.equal(state.lastRound!.loserId, away.account.id);
		assert.equal(state.players.find((player) => player.id === away.account.id)!.diceCount, 4);
		await watcher.waitFor((room) => room.round === 2);
	});

	it('pause the game below two connected players, and resume when one returns', async () => {
		const port = await serverWith();
		const { roomId, players } = await startGame(port);
		const [ann, ben, cat] = players;
		ben.socket.terminate();
		cat.socket.terminate();
		await ann.waitFor((state) => state.status === 'paused');
		ann.send({ type: 'bid', payload: { quantity: 1, face: 2 } });
		await until(() => ann.errors().length === 1);
		assert.deepEqual(ann.errors(), [409]);
		assert.equal(ann.state!.you!.dice.length, 5);

		await enter(port, roomId, ben.account);
		await ann.waitFor((state) => state.status === 'bidding');
	});

	it('give the win to the last connected player if nobody returns', async () => {
		const port = await serverWith({ returnMs: 60 });
		const { players } = await startGame(port);
		const [ann, ben, cat] = players;
		ben.socket.terminate();
		cat.socket.terminate();
		const state = await ann.waitFor((room) => room.status === 'finished');
		assert.equal(state.winner, ann.account.id);
	});

	it('close the room without a winner if everyone goes', async () => {
		const port = await serverWith({ returnMs: 60 });
		const { roomId, players } = await startGame(port);
		for (const player of players) player.socket.terminate();
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal((await call(port, 'GET', `/api/liars-dice/${roomId}`, accounts[0].token)).status, 404);
	});

	it('leaving on purpose gives up all your dice, and the game goes on', async () => {
		const port = await serverWith();
		const { players } = await startGame(port);
		const leaver = onTurn(players);
		const [one, two] = players.filter((player) => player !== leaver);
		leaver.send({ type: 'leave', payload: {} });
		const state = await one.waitFor((room) => room.lastRound?.reason === 'left' && room.status === 'bidding');
		assert.equal(state.players.find((player) => player.id === leaver.account.id)!.diceCount, 0);
		assert.notEqual(state.turn, leaver.account.id);

		two.send({ type: 'leave', payload: {} });
		const end = await one.waitFor((room) => room.status === 'finished');
		assert.equal(end.winner, one.account.id);
	});
});
