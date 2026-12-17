import type { FinishedGame, RoomLists, RoomLookup, RoomSummary } from '@jakechen/arcade-core';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { requireUser, type AppEnv } from '../auth.ts';
import type { Db, DiceGameDoc } from '../db.ts';
import type { Room } from '../liars-dice/room.ts';
import type { Rooms } from '../liars-dice/rooms.ts';
import type { Tickets } from '../liars-dice/tickets.ts';

const LIST_LIMIT = 10;

function toFinishedGame(game: DiceGameDoc): FinishedGame {
	return {
		id: game._id,
		players: game.players.map((player) => ({ id: player.userId.toHexString(), username: player.username })),
		rounds: game.rounds,
		finishedAt: game.finishedAt.toISOString()
	};
}

function toSummary(room: Room): RoomSummary {
	return { id: room.id, status: room.status, players: room.seats.map((seat) => seat.username) };
}

export function liarsDiceRoutes(db: Db, rooms: Rooms, tickets: Tickets) {
	const app = new Hono<AppEnv>();

	app.get('/', async (c) => {
		const user = c.var.user;
		const finished = await db.diceGames.find({}, { sort: { finishedAt: -1 }, limit: LIST_LIMIT }).toArray();
		const mine = user ? rooms.playedBy(user.id) : [];
		const lists: RoomLists = {
			mine: mine.map(toSummary),
			live: rooms
				.inProgress()
				.filter((room) => !mine.includes(room))
				.slice(0, LIST_LIMIT)
				.map(toSummary),
			finished: finished.map(toFinishedGame)
		};
		return c.json(lists, 200);
	});

	app.post('/', async (c) => {
		requireUser(c.var.user);
		const room = await rooms.create();
		return c.json({ id: room.id }, 201);
	});

	app.post('/tickets', (c) => {
		const user = requireUser(c.var.user);
		return c.json({ ticket: tickets.issue(user) }, 201);
	});

	app.get('/:id', async (c) => {
		const id = c.req.param('id').toUpperCase();
		const room = rooms.get(id);
		let lookup: RoomLookup;

		if (room?.status === 'finished') {
			lookup = { status: 'finished', game: room.result() };
		} else if (room) {
			const user = c.var.user;
			lookup = { status: 'active', id, canJoin: user !== null && room.canJoin(user.id) };
		} else {
			const saved = await db.diceGames.findOne({ _id: id });
			if (!saved) throw new HTTPException(404, { message: "There's no room with that code. It may have closed." });
			lookup = { status: 'finished', game: toFinishedGame(saved) };
		}
		return c.json(lookup, 200);
	});

	return app;
}
