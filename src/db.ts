import { MongoClient, type Collection, type ObjectId } from 'mongodb';
import type { BattleshipBoard, Game } from '@jakechen/arcade-core';

export interface UserDoc {
	_id: ObjectId;
	email: string;
	username: string;
	passwordHash: string;
	createdAt: Date;
}

/** The _id is a SHA-256 hash of the session token, so a leaked database can't be used to log in. */
export interface SessionDoc {
	_id: string;
	userId: ObjectId;
	expiresAt: Date;
}

export type GameStatus = 'waiting' | 'placing' | 'playing' | 'finished';

export interface PlayerDoc {
	userId: ObjectId;
	username: string;
	/** This player's ships, plus every shot the opponent has fired at them. */
	board: BattleshipBoard;
	/** True once the player has confirmed where their ships go. */
	ready: boolean;
}

export interface GameDoc {
	_id: ObjectId;
	status: GameStatus;
	players: PlayerDoc[];
	/** The second player's randomly placed fleet, made when the game is created. */
	spareBoard: BattleshipBoard | null;
	turn: ObjectId | null;
	winner: ObjectId | null;
	/** Goes up by one on every change, so stale writes can be rejected and pages can tell when to refresh. */
	version: number;
	createdAt: Date;
	updatedAt: Date;
}

export interface DiceRoomDoc {
	_id: string;
	players: { userId: ObjectId; username: string }[];
	game: Game;
	version: number;
	updatedAt: Date;
}

export interface Db {
	users: Collection<UserDoc>;
	sessions: Collection<SessionDoc>;
	games: Collection<GameDoc>;
	diceRooms: Collection<DiceRoomDoc>;
}

export async function connect(uri: string, dbName = 'arcade'): Promise<{ client: MongoClient; db: Db }> {
	const client = await new MongoClient(uri).connect();
	const database = client.db(dbName);
	const db: Db = {
		users: database.collection<UserDoc>('users'),
		sessions: database.collection<SessionDoc>('sessions'),
		games: database.collection<GameDoc>('games'),
		diceRooms: database.collection<DiceRoomDoc>('diceRooms')
	};

	// Emails are unique at the database level, and MongoDB deletes expired sessions by itself.
	await db.users.createIndex({ email: 1 }, { unique: true });
	await db.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
	await db.games.createIndex({ 'players.userId': 1, updatedAt: -1 });
	await db.games.createIndex({ status: 1, updatedAt: -1 });
	await db.diceRooms.createIndex({ 'players.userId': 1, updatedAt: -1 });

	return { client, db };
}
