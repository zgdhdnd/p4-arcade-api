import { opponentView, type BattleshipBoard } from '@jakechen/arcade-core';
import type { ObjectId } from 'mongodb';
import type { DiceRoomDoc, GameDoc } from './db.ts';

/**
 * Turns a game from the database into what one viewer is allowed to see.
 * This is the only place games are shaped for responses, so hidden ships
 * can't leak by accident.
 */

const idOf = (id: ObjectId | null) => id?.toHexString() ?? null;

/** A game in a list: who is in it and where it stands, but no boards. */
export function toGameSummary(game: GameDoc) {
	return {
		id: game._id.toHexString(),
		status: game.status,
		players: game.players.map((player) => ({ id: player.userId.toHexString(), username: player.username })),
		turn: idOf(game.turn),
		winner: idOf(game.winner),
		version: game.version,
		createdAt: game.createdAt,
		updatedAt: game.updatedAt
	};
}

/**
 * One game for one viewer. Boards are keyed by player id:
 * - a player gets their own full board and only the sunk ships on the opponent's board;
 * - once the game is finished, everyone gets both full boards;
 * - anyone else gets no boards at all.
 */
export function toGameView(game: GameDoc, viewerId: string | null) {
	const isPlayer = game.players.some((player) => player.userId.toHexString() === viewerId);
	const boards: Record<string, BattleshipBoard> = {};

	for (const player of game.players) {
		const id = player.userId.toHexString();
		if (game.status === 'finished' || id === viewerId) {
			boards[id] = player.board;
		} else if (isPlayer) {
			boards[id] = opponentView(player.board);
		}
	}

	return {
		...toGameSummary(game),
		players: game.players.map((player) => ({
			id: player.userId.toHexString(),
			username: player.username,
			ready: player.ready
		})),
		you: isPlayer ? viewerId : null,
		boards
	};
}

export function seatOf(room: DiceRoomDoc, userId: string): number {
	return room.players.findIndex((player) => player.userId.toHexString() === userId);
}

export function toRoomView(room: DiceRoomDoc, userId: string) {
	const you = seatOf(room, userId);
	const { game } = room;
	const shared = { code: room._id, version: room.version, you };

	if (game.phase === 'setup') {
		return { ...shared, phase: game.phase, players: room.players.map((player) => ({ name: player.username, dice: [] })) };
	}
	return {
		...shared,
		...game,
		players: game.players.map(({ name, dice }, seat) => ({ name, dice: seat === you ? dice : dice.map(() => null) }))
	};
}
