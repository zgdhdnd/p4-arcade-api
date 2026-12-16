import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectId, type MongoClient } from 'mongodb';
import { FLEET, shipCells, type Ship } from '@jakechen/arcade-core';
import { createApp } from '../src/app.ts';
import { connect, type Db } from '../src/db.ts';
import { Rooms } from '../src/liars-dice/rooms.ts';
import { createTickets } from '../src/liars-dice/tickets.ts';

let mongo: MongoMemoryServer;
let client: MongoClient;
let db: Db;
let app: ReturnType<typeof createApp>;

before(async () => {
	mongo = await MongoMemoryServer.create();
	({ client, db } = await connect(mongo.getUri(), 'arcade-test'));
	app = createApp(db, new Rooms(db), createTickets('test secret'));
});

after(async () => {
	await client.close();
	await mongo.stop();
});

async function call(method: string, path: string, { token, body }: { token?: string; body?: unknown } = {}) {
	const headers: Record<string, string> = {};
	if (token) headers.Authorization = `Bearer ${token}`;
	if (body !== undefined) headers['Content-Type'] = 'application/json';
	const response = await app.request(path, {
		method,
		headers,
		body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
	});
	return { status: response.status, data: await response.json() };
}

async function signup(name: string) {
	const { status, data } = await call('POST', '/api/auth/signup', {
		body: { email: `${name}@example.com`, username: name, password: 'correct horse' }
	});
	assert.equal(status, 201);
	return data as { token: string; user: { id: string } };
}

const cornerFleet: Ship[] = FLEET.map(({ name, size }, row) => ({ name, size, x: 0, y: row, horizontal: true }));

describe('auth', () => {
	it('signs up, stores a bcrypt hash and never returns it', async () => {
		const { status, data } = await call('POST', '/api/auth/signup', {
			body: { email: '  Ada@Example.com ', username: 'ada', password: 'correct horse' }
		});
		assert.equal(status, 201);
		assert.equal(data.user.email, 'ada@example.com');
		assert.equal(typeof data.token, 'string');
		assert.equal(JSON.stringify(data).includes('password'), false);

		const stored = await db.users.findOne({ email: 'ada@example.com' });
		assert.match(stored!.passwordHash, /^\$2b\$10\$/);
	});

	it('rejects a duplicate email with 409 and bad input with 400', async () => {
		const duplicate = await call('POST', '/api/auth/signup', {
			body: { email: 'ada@example.com', username: 'other', password: 'correct horse' }
		});
		assert.equal(duplicate.status, 409);

		const bad = await call('POST', '/api/auth/signup', { body: { email: 'nope', username: 'x', password: 'short' } });
		assert.equal(bad.status, 400);
		assert.deepEqual(bad.data.issues.map((issue: { field: string }) => issue.field).sort(), ['email', 'password', 'username']);

		const malformed = await call('POST', '/api/auth/signup', { body: '{not json' });
		assert.equal(malformed.status, 400);
	});

	it('logs in, reports the user, and logs out', async () => {
		const wrong = await call('POST', '/api/auth/login', { body: { email: 'ada@example.com', password: 'wrong password' } });
		assert.equal(wrong.status, 401);

		const login = await call('POST', '/api/auth/login', { body: { email: 'ADA@example.com', password: 'correct horse' } });
		assert.equal(login.status, 200);
		const token = login.data.token;

		assert.equal((await call('GET', '/api/auth/me')).status, 401);
		const me = await call('GET', '/api/auth/me', { token });
		assert.equal(me.status, 200);
		assert.equal(me.data.user.username, 'ada');

		assert.equal((await call('POST', '/api/auth/logout', { token })).status, 200);
		assert.equal((await call('GET', '/api/auth/me', { token })).status, 401);
		assert.equal((await call('POST', '/api/auth/logout', { token })).status, 401);
	});
});

describe('games', () => {
	let alice: { token: string; user: { id: string } };
	let bob: { token: string; user: { id: string } };
	let carol: { token: string; user: { id: string } };
	let gameId: string;

	before(async () => {
		[alice, bob, carol] = await Promise.all([signup('alice'), signup('bob'), signup('carol')]);
	});

	it('creates a game with both fleets placed randomly', async () => {
		assert.equal((await call('POST', '/api/games')).status, 401);

		const { status, data } = await call('POST', '/api/games', { token: alice.token });
		assert.equal(status, 201);
		gameId = data.game.id;
		assert.equal(data.game.status, 'waiting');
		assert.equal(data.game.boards[alice.user.id].ships.length, 5);

		const stored = await db.games.findOne({ _id: new ObjectId(gameId) });
		assert.equal(stored!.spareBoard!.ships.length, 5);
	});

	it('lists waiting games for others and own games for the creator', async () => {
		const forBob = await call('GET', '/api/games', { token: bob.token });
		assert.equal(forBob.status, 200);
		assert.ok(forBob.data.waiting.some((game: { id: string }) => game.id === gameId));

		const forAlice = await call('GET', '/api/games', { token: alice.token });
		assert.ok(forAlice.data.mine.some((game: { id: string }) => game.id === gameId));
		assert.ok(!forAlice.data.waiting.some((game: { id: string }) => game.id === gameId));
		assert.equal(JSON.stringify(forAlice.data).includes('ships'), false);
	});

	it('guards a game in progress: 401 logged out, 404 unknown, 400 malformed id', async () => {
		assert.equal((await call('GET', `/api/games/${gameId}`)).status, 401);
		assert.equal((await call('GET', `/api/games/${new ObjectId().toHexString()}`, { token: bob.token })).status, 404);
		assert.equal((await call('GET', '/api/games/not-an-id', { token: bob.token })).status, 400);

		const peek = await call('GET', `/api/games/${gameId}`, { token: bob.token });
		assert.equal(peek.status, 200);
		assert.deepEqual(peek.data.game.boards, {});
	});

	it('lets a second player join once, and nobody else', async () => {
		assert.equal((await call('POST', `/api/games/${gameId}/players`, { token: alice.token })).status, 409);

		const join = await call('POST', `/api/games/${gameId}/players`, { token: bob.token });
		assert.equal(join.status, 201);
		assert.equal(join.data.game.status, 'placing');

		assert.equal((await call('POST', `/api/games/${gameId}/players`, { token: carol.token })).status, 409);
		assert.equal((await call('GET', `/api/games/${gameId}`, { token: carol.token })).status, 403);
	});

	it("never sends the opponent's unsunk ships", async () => {
		const { data } = await call('GET', `/api/games/${gameId}`, { token: alice.token });
		assert.equal(data.game.boards[alice.user.id].ships.length, 5);
		assert.deepEqual(data.game.boards[bob.user.id].ships, []);
	});

	it('checks ship placement before the game starts', async () => {
		const overlapping = cornerFleet.map((ship) => ({ ...ship, y: 0 }));
		assert.equal((await call('POST', `/api/games/${gameId}/ships`, { token: alice.token, body: { ships: overlapping } })).status, 400);
		assert.equal((await call('POST', `/api/games/${gameId}/ships`, { token: carol.token, body: { ships: cornerFleet } })).status, 403);

		assert.equal((await call('POST', `/api/games/${gameId}/shots`, { token: alice.token, body: { x: 0, y: 0 } })).status, 409);

		const aliceReady = await call('POST', `/api/games/${gameId}/ships`, { token: alice.token, body: { ships: cornerFleet } });
		assert.equal(aliceReady.status, 200);
		assert.equal(aliceReady.data.game.status, 'placing');
		assert.equal((await call('POST', `/api/games/${gameId}/ships`, { token: alice.token, body: { ships: cornerFleet } })).status, 409);

		const bobReady = await call('POST', `/api/games/${gameId}/ships`, { token: bob.token, body: { ships: cornerFleet } });
		assert.equal(bobReady.data.game.status, 'playing');
		assert.equal(bobReady.data.game.turn, alice.user.id);
	});

	it('enforces turns, bounds and repeats', async () => {
		assert.equal((await call('POST', `/api/games/${gameId}/shots`, { token: bob.token, body: { x: 9, y: 9 } })).status, 409);
		assert.equal((await call('POST', `/api/games/${gameId}/shots`, { token: alice.token, body: { x: 10, y: 0 } })).status, 400);

		const hit = await call('POST', `/api/games/${gameId}/shots`, { token: alice.token, body: { x: 0, y: 4 } });
		assert.equal(hit.status, 201);
		assert.deepEqual(hit.data.shot, { x: 0, y: 4, hit: true, sunk: null });
		assert.equal(hit.data.game.turn, bob.user.id);

		assert.equal((await call('POST', `/api/games/${gameId}/shots`, { token: bob.token, body: { x: 9, y: 9 } })).status, 201);
		assert.equal((await call('POST', `/api/games/${gameId}/shots`, { token: alice.token, body: { x: 0, y: 4 } })).status, 409);
	});

	it('plays to the end and then shows everything to everyone', async () => {
		const targets = cornerFleet.flatMap(shipCells).filter(([x, y]) => !(x === 0 && y === 4));
		const misses = [8, 9]
			.flatMap((y) => Array.from({ length: 10 }, (_, x) => [x, y]))
			.filter(([x, y]) => !(x === 9 && y === 9));
		let missIndex = 0;

		let last;
		for (const [x, y] of targets) {
			last = await call('POST', `/api/games/${gameId}/shots`, { token: alice.token, body: { x, y } });
			assert.equal(last.status, 201);
			if (last.data.game.status === 'finished') break;
			const [mx, my] = misses[missIndex++];
			assert.equal((await call('POST', `/api/games/${gameId}/shots`, { token: bob.token, body: { x: mx, y: my } })).status, 201);
		}

		assert.equal(last!.data.game.status, 'finished');
		assert.equal(last!.data.game.winner, alice.user.id);
		assert.equal(last!.data.shot.sunk, 'destroyer');

		const visitor = await call('GET', `/api/games/${gameId}`);
		assert.equal(visitor.status, 200);
		assert.equal(visitor.data.game.boards[bob.user.id].ships.length, 5);

		assert.equal((await call('POST', `/api/games/${gameId}/shots`, { token: bob.token, body: { x: 5, y: 5 } })).status, 409);
	});

	it('ranks players by games won across Battleship and Liar\'s Dice', async () => {
		const diceGame = (id: string, ...players: (typeof bob)[]) => ({
			_id: id,
			players: players.map(({ user }) => ({ userId: new ObjectId(user.id), username: 'old name' })),
			rounds: 3,
			startedAt: new Date(),
			finishedAt: new Date()
		});
		await db.diceGames.insertMany([diceGame('AAAAAA', bob, alice, carol), diceGame('BBBBBB', bob, carol, alice)]);
		await call('POST', '/api/games', { token: carol.token });

		const { status, data } = await call('GET', '/api/high-scores');
		assert.equal(status, 200);
		assert.deepEqual(data.scores, [
			{ id: bob.user.id, username: 'bob', wins: 2 },
			{ id: alice.user.id, username: 'alice', wins: 1 }
		]);
	});

	it('answers unknown routes with a JSON 404', async () => {
		const { status, data } = await call('GET', '/api/nothing-here');
		assert.equal(status, 404);
		assert.equal(data.error, 'Not found.');
	});
});
