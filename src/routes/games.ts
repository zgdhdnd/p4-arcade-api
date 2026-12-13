import {
	createRandomBoard,
	isGameComplete,
	isSunk,
	isValidShot,
	shipAt,
	updateBoard,
	type BattleshipBoard
} from '@jakechen/arcade-core';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ObjectId } from 'mongodb';
import { requireUser, type AppEnv, type PublicUser } from '../auth.ts';
import type { Db, GameDoc, PlayerDoc } from '../db.ts';
import { gameIdSchema, shipsSchema, shotSchema, validate } from '../validation.ts';
import { toGameSummary, toGameView } from '../views.ts';

const LIST_LIMIT = 20;

export function gameRoutes(db: Db) {
	const app = new Hono<AppEnv>();

	async function findGame(id: string): Promise<GameDoc> {
		const game = await db.games.findOne({ _id: new ObjectId(id) });
		if (!game) throw new HTTPException(404, { message: 'Game not found.' });
		return game;
	}

	function playerIndex(game: GameDoc, user: PublicUser): number {
		return game.players.findIndex((player) => player.userId.toHexString() === user.id);
	}

	function requirePlayer(game: GameDoc, user: PublicUser): number {
		const index = playerIndex(game, user);
		if (index === -1) throw new HTTPException(403, { message: "You aren't a player in this game." });
		return index;
	}

	/**
	 * Saves changes only if nobody else changed the game since it was read.
	 * Two requests racing for the same game can't both win.
	 */
	async function saveIfUnchanged(game: GameDoc, changes: Partial<GameDoc>): Promise<GameDoc> {
		const saved = await db.games.findOneAndUpdate(
			{ _id: game._id, version: game.version },
			{ $set: { ...changes, version: game.version + 1, updatedAt: new Date() } },
			{ returnDocument: 'after' }
		);
		if (!saved) throw new HTTPException(409, { message: 'The game changed while you were playing. Refresh and try again.' });
		return saved;
	}

	// Games waiting for a second player, the viewer's own games, and recently finished games to watch.
	app.get('/', async (c) => {
		const user = c.var.user;
		const userId = user ? new ObjectId(user.id) : null;
		const newestFirst = { sort: { updatedAt: -1 as const }, limit: LIST_LIMIT };

		const [waiting, mine, finished] = await Promise.all([
			db.games.find({ status: 'waiting', ...(userId && { 'players.userId': { $ne: userId } }) }, newestFirst).toArray(),
			userId ? db.games.find({ 'players.userId': userId }, newestFirst).toArray() : [],
			db.games.find({ status: 'finished' }, newestFirst).toArray()
		]);

		return c.json(
			{
				waiting: waiting.map(toGameSummary),
				mine: mine.map(toGameSummary),
				finished: finished.map(toGameSummary)
			},
			200
		);
	});

	// Creates a game. Both fleets are placed randomly now; the second one waits for whoever joins.
	app.post('/', async (c) => {
		const user = requireUser(c.var.user);
		const now = new Date();
		const game: GameDoc = {
			_id: new ObjectId(),
			status: 'waiting',
			players: [{ userId: new ObjectId(user.id), username: user.username, board: createRandomBoard(), ready: false }],
			spareBoard: createRandomBoard(),
			turn: null,
			winner: null,
			version: 1,
			createdAt: now,
			updatedAt: now
		};
		await db.games.insertOne(game);
		return c.json({ game: toGameView(game, user.id) }, 201);
	});

	app.get('/:id', validate('param', gameIdSchema), async (c) => {
		const user = c.var.user;
		const game = await findGame(c.req.valid('param').id);

		// Finished games are public. Until then, visitors must log in,
		// and only players may look, except at a game still waiting for an opponent.
		if (game.status !== 'finished') {
			if (!user) throw new HTTPException(401, { message: 'Log in to view a game that is still in progress.' });
			if (playerIndex(game, user) === -1 && game.status !== 'waiting') {
				throw new HTTPException(403, { message: 'Only the two players can view this game until it ends.' });
			}
		}
		return c.json({ game: toGameView(game, user?.id ?? null) }, 200);
	});

	// Joins a waiting game as the second player.
	app.post('/:id/players', validate('param', gameIdSchema), async (c) => {
		const user = requireUser(c.var.user);
		const game = await findGame(c.req.valid('param').id);

		if (playerIndex(game, user) !== -1) {
			return c.json({ error: "You're already in this game." }, 409);
		}
		if (game.status !== 'waiting' || !game.spareBoard) {
			return c.json({ error: 'This game already has two players.' }, 409);
		}

		const joining: PlayerDoc = { userId: new ObjectId(user.id), username: user.username, board: game.spareBoard, ready: false };
		const saved = await saveIfUnchanged(game, {
			players: [...game.players, joining],
			spareBoard: null,
			status: 'placing'
		});
		return c.json({ game: toGameView(saved, user.id) }, 201);
	});

	// Confirms where this player's ships go. The game starts once both players have done this.
	app.post('/:id/ships', validate('param', gameIdSchema), validate('json', shipsSchema), async (c) => {
		const user = requireUser(c.var.user);
		const game = await findGame(c.req.valid('param').id);
		const index = requirePlayer(game, user);

		if (game.status !== 'waiting' && game.status !== 'placing') {
			return c.json({ error: "Ships can't be moved once the game has started." }, 409);
		}
		if (game.players[index].ready) {
			return c.json({ error: 'Your ships are already locked in.' }, 409);
		}

		const board: BattleshipBoard = { ships: c.req.valid('json').ships, shots: [] };
		const players = game.players.map((player, i) => (i === index ? { ...player, board, ready: true } : player));
		const everyoneReady = players.length === 2 && players.every((player) => player.ready);

		const saved = await saveIfUnchanged(game, {
			players,
			...(everyoneReady && { status: 'playing', turn: players[0].userId })
		});
		return c.json({ game: toGameView(saved, user.id) }, 200);
	});

	// Fires at one square of the opponent's board. Turns alternate after every shot.
	app.post('/:id/shots', validate('param', gameIdSchema), validate('json', shotSchema), async (c) => {
		const user = requireUser(c.var.user);
		const game = await findGame(c.req.valid('param').id);
		const index = requirePlayer(game, user);
		const { x, y } = c.req.valid('json');

		if (game.status !== 'playing') {
			return c.json({ error: "The game isn't in progress." }, 409);
		}
		if (game.turn?.toHexString() !== user.id) {
			return c.json({ error: "It's not your turn." }, 409);
		}

		const target = game.players[1 - index];
		if (!isValidShot(target.board, x, y)) {
			return c.json({ error: 'You already fired at that square.' }, 409);
		}

		const board = updateBoard(target.board, x, y);
		const hitShip = shipAt(board, x, y);
		const won = isGameComplete(board);
		const players = game.players.map((player, i) => (i === 1 - index ? { ...player, board } : player));

		const saved = await saveIfUnchanged(game, {
			players,
			turn: won ? null : target.userId,
			...(won && { status: 'finished', winner: game.players[index].userId })
		});

		const shot = { x, y, hit: hitShip !== undefined, sunk: hitShip && isSunk(board, hitShip) ? hitShip.name : null };
		return c.json({ shot, game: toGameView(saved, user.id) }, 201);
	});

	return app;
}
