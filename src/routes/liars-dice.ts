import { randomInt } from 'node:crypto';
import { LIARS_DICE, play, type Action, type Game } from '@jakechen/arcade-core';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ObjectId } from 'mongodb';
import { requireUser, type AppEnv, type PublicUser } from '../auth.ts';
import type { Db, DiceRoomDoc } from '../db.ts';
import { diceActionSchema, roomCodeSchema, validate } from '../validation.ts';
import { seatOf, toRoomView } from '../views.ts';

const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LIST_LIMIT = 10;

function newCode(): string {
	return Array.from({ length: 6 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
}

function newRoom(user: PublicUser): DiceRoomDoc {
	return {
		_id: newCode(),
		players: [{ userId: new ObjectId(user.id), username: user.username }],
		game: { phase: 'setup' },
		version: 1,
		updatedAt: new Date()
	};
}

function checkTurn(room: DiceRoomDoc, seat: number, action: Action): void {
	const allowed = room.game.phase === 'setup' ? 0 : room.game.turn;
	if (seat !== allowed) {
		const message = action.type === 'start' ? 'Only the player who made the room can start.' : "It's not your turn.";
		throw new HTTPException(409, { message });
	}
}

function playOnline(game: Game, action: Action): Game {
	try {
		const next = play(game, action);
		return next.phase === 'passing' ? play(next, { type: 'look' }) : next;
	} catch (error) {
		throw new HTTPException(409, { message: error instanceof Error ? error.message : 'That move is not allowed.' });
	}
}

export function liarsDiceRoutes(db: Db) {
	const app = new Hono<AppEnv>();

	async function findRoom(code: string): Promise<DiceRoomDoc> {
		const room = await db.diceRooms.findOne({ _id: code });
		if (!room) throw new HTTPException(404, { message: "There's no room with that code." });
		return room;
	}

	async function save(room: DiceRoomDoc, changes: Partial<DiceRoomDoc>): Promise<DiceRoomDoc> {
		const saved = await db.diceRooms.findOneAndUpdate(
			{ _id: room._id, version: room.version },
			{ $set: { ...changes, version: room.version + 1, updatedAt: new Date() } },
			{ returnDocument: 'after' }
		);
		if (!saved) throw new HTTPException(409, { message: 'The room just changed. Please try again.' });
		return saved;
	}

	app.get('/', async (c) => {
		const user = requireUser(c.var.user);
		const rooms = await db.diceRooms
			.find({ 'players.userId': new ObjectId(user.id) }, { sort: { updatedAt: -1 }, limit: LIST_LIMIT })
			.toArray();
		return c.json({ rooms: rooms.map((room) => toRoomView(room, user.id)) }, 200);
	});

	app.post('/', async (c) => {
		const user = requireUser(c.var.user);
		const room = newRoom(user);
		await db.diceRooms.insertOne(room);
		return c.json({ room: toRoomView(room, user.id) }, 201);
	});

	app.get('/:code', validate('param', roomCodeSchema), async (c) => {
		const user = requireUser(c.var.user);
		const room = await findRoom(c.req.valid('param').code);
		if (seatOf(room, user.id) === -1) {
			throw new HTTPException(403, { message: "You aren't in this room. Join it with its code first." });
		}
		return c.json({ room: toRoomView(room, user.id) }, 200);
	});

	app.post('/:code/players', validate('param', roomCodeSchema), async (c) => {
		const user = requireUser(c.var.user);
		const room = await findRoom(c.req.valid('param').code);

		if (seatOf(room, user.id) !== -1) return c.json({ room: toRoomView(room, user.id) }, 200);
		if (room.game.phase !== 'setup') throw new HTTPException(409, { message: 'That game has already started.' });
		if (room.players.length >= LIARS_DICE.maxPlayers) throw new HTTPException(409, { message: 'That room is full.' });
		if (room.players.some((player) => player.username.toLowerCase() === user.username.toLowerCase())) {
			throw new HTTPException(409, { message: 'Someone in that room has the same username as you.' });
		}

		const players = [...room.players, { userId: new ObjectId(user.id), username: user.username }];
		const saved = await save(room, { players });
		return c.json({ room: toRoomView(saved, user.id) }, 201);
	});

	app.post('/:code/actions', validate('param', roomCodeSchema), validate('json', diceActionSchema), async (c) => {
		const user = requireUser(c.var.user);
		const room = await findRoom(c.req.valid('param').code);
		const seat = seatOf(room, user.id);
		if (seat === -1) throw new HTTPException(403, { message: "You aren't in this room." });

		const body = c.req.valid('json');
		const action: Action =
			body.type === 'start' ? { type: 'start', names: room.players.map((player) => player.username) } : body;

		checkTurn(room, seat, action);
		const saved = await save(room, { game: playOnline(room.game, action) });
		return c.json({ room: toRoomView(saved, user.id) }, 200);
	});

	return app;
}
