import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { MongoClient } from 'mongodb';
import { createApp } from '../src/app.ts';
import { connect } from '../src/db.ts';

let mongo: MongoMemoryServer;
let client: MongoClient;
let app: ReturnType<typeof createApp>;
let tokens: string[];
let outsider: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
	const headers: Record<string, string> = { 'Content-Type': 'application/json' };
	if (token) headers.Authorization = `Bearer ${token}`;
	const response = await app.request(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
	return { status: response.status, data: await response.json() };
}

async function signup(username: string, email = username): Promise<string> {
	const body = { email: `${email}@example.com`, username, password: 'correct horse' };
	return (await call('POST', '/api/auth/signup', undefined, body)).data.token;
}

async function makeRoom(): Promise<string> {
	const { status, data } = await call('POST', '/api/liars-dice', tokens[0]);
	assert.equal(status, 201);
	return `/api/liars-dice/${data.room.code}`;
}

async function startGame() {
	const path = await makeRoom();
	await call('POST', `${path}/players`, tokens[1]);
	await call('POST', `${path}/players`, tokens[2]);
	const { status, data } = await call('POST', `${path}/actions`, tokens[0], { type: 'start' });
	assert.equal(status, 200);
	return { path, room: data.room };
}

before(async () => {
	mongo = await MongoMemoryServer.create();
	const connection = await connect(mongo.getUri(), 'dice-test');
	client = connection.client;
	app = createApp(connection.db);
	tokens = [await signup('Ana'), await signup('Ben'), await signup('Cal')];
	outsider = await signup('Dan');
});

after(async () => {
	await client.close();
	await mongo.stop();
});

describe("liar's dice rooms", () => {
	it('needs a login, a real code and a seat', async () => {
		const path = await makeRoom();
		assert.equal((await call('POST', '/api/liars-dice')).status, 401);
		assert.equal((await call('GET', path)).status, 401);
		assert.equal((await call('GET', path, outsider)).status, 403);
		assert.equal((await call('GET', '/api/liars-dice/nope', tokens[0])).status, 400);
		assert.equal((await call('GET', '/api/liars-dice/ZZZZZZ', tokens[0])).status, 404);
		assert.equal((await call('POST', `${path}/actions`, outsider, { type: 'start' })).status, 403);
	});

	it('joins with a lowercase code, once per player', async () => {
		const path = (await makeRoom()).toLowerCase();
		assert.equal((await call('POST', `${path}/players`, tokens[1])).status, 201);
		const again = await call('POST', `${path}/players`, tokens[1]);
		assert.equal(again.status, 200);
		assert.deepEqual(again.data.room.players.map((player: { name: string }) => player.name), ['Ana', 'Ben']);
	});

	it('refuses a seventh player, a repeated username and a late player', async () => {
		const path = await makeRoom();
		assert.equal((await call('POST', `${path}/players`, await signup('ana', 'ana2'))).status, 409);
		for (const name of ['P2', 'P3', 'P4', 'P5', 'P6']) {
			assert.equal((await call('POST', `${path}/players`, await signup(name))).status, 201);
		}
		assert.equal((await call('POST', `${path}/players`, outsider)).status, 409);

		const { path: started } = await startGame();
		assert.equal((await call('POST', `${started}/players`, outsider)).status, 409);
	});

	it('only lets the host start, with enough players', async () => {
		const path = await makeRoom();
		await call('POST', `${path}/players`, tokens[1]);
		assert.equal((await call('POST', `${path}/actions`, tokens[1], { type: 'start' })).status, 409);
		const early = await call('POST', `${path}/actions`, tokens[0], { type: 'start' });
		assert.equal(early.status, 409);
		assert.equal(early.data.error, 'You need at least 3 players.');
	});

	it("never sends another player's dice", async () => {
		const { path } = await startGame();
		for (const [seat, token] of tokens.entries()) {
			const { room } = (await call('GET', path, token)).data;
			assert.equal(room.you, seat);
			for (const [i, player] of room.players.entries()) {
				assert.equal(player.dice.length, 5);
				assert.equal(player.dice.every((die: unknown) => (i === seat ? typeof die === 'number' : die === null)), true);
			}
		}
	});

	it('refuses moves out of turn, bad bids and moves at the wrong time', async () => {
		const { path, room } = await startGame();
		const current = tokens[room.turn];
		const other = tokens[(room.turn + 1) % 3];
		const bid = (quantity: number, face = 3) => ({ type: 'bid', bid: { quantity, face } });

		assert.equal((await call('POST', `${path}/actions`, other, bid(1))).status, 409);
		assert.equal((await call('POST', `${path}/actions`, current, bid(1.5))).status, 400);
		assert.equal((await call('POST', `${path}/actions`, current, bid(1, 7))).status, 400);
		assert.equal((await call('POST', `${path}/actions`, current, { type: 'newGame' })).status, 400);
		assert.equal((await call('POST', `${path}/actions`, current, bid(16))).status, 409);
		assert.equal((await call('POST', `${path}/actions`, current, { type: 'challenge' })).status, 409);
		assert.equal((await call('POST', `${path}/actions`, current, { type: 'nextRound' })).status, 409);
		assert.equal((await call('POST', `${path}/actions`, current, bid(2))).status, 200);
		assert.equal((await call('POST', `${path}/actions`, other, bid(2))).status, 409);
	});

	it('saves only one of two moves sent at the same time', async () => {
		const { path, room } = await startGame();
		const move = { type: 'bid', bid: { quantity: 1, face: 2 } };
		const answers = await Promise.all([1, 2].map(() => call('POST', `${path}/actions`, tokens[room.turn], move)));
		assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);
	});

	it('plays a whole game to a winner', async () => {
		let { path, room } = await startGame();
		const act = async (action: unknown) => {
			const answer = await call('POST', `${path}/actions`, tokens[room.turn], action);
			assert.equal(answer.status, 200);
			room = answer.data.room;
		};
		while (room.phase !== 'finished') {
			await act({ type: 'bid', bid: { quantity: 1, face: 2 } });
			await act({ type: 'challenge' });
			assert.equal(room.result.hands.flat().includes(null), false);
			if (room.phase === 'reveal') await act({ type: 'nextRound' });
		}
		assert.equal(room.players.filter((player: { dice: unknown[] }) => player.dice.length > 0).length, 1);
		const { rooms } = (await call('GET', '/api/liars-dice', tokens[0])).data;
		assert.equal(rooms[0].phase, 'finished');
	});
});
