import { opponentView, type BattleshipBoard } from '@jakechen/arcade-core';
import type { ObjectId } from 'mongodb';
import type { GameDoc } from './db.ts';

const idOf = (id: ObjectId | null) => id?.toHexString() ?? null;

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
