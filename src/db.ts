import { MongoClient, type Collection, type ObjectId } from 'mongodb';
import type { BattleshipBoard } from '@jakechen/arcade-core';

export interface UserDoc {
	_id: ObjectId;
	email: string;
	username: string;
	passwordHash: string;
	createdAt: Date;
}

export interface SessionDoc {
	_id: string;
	userId: ObjectId;
	expiresAt: Date;
}

export type GameStatus = 'waiting' | 'placing' | 'playing' | 'finished';

export interface PlayerDoc {
	userId: ObjectId;
	username: string;
	board: BattleshipBoard;
	ready: boolean;
}

export interface GameDoc {
	_id: ObjectId;
	status: GameStatus;
	players: PlayerDoc[];
	spareBoard: BattleshipBoard | null;
	turn: ObjectId | null;
	winner: ObjectId | null;
	version: number;
	createdAt: Date;
	updatedAt: Date;
}

export interface DiceGameDoc {
	_id: string;
	players: { userId: ObjectId; username: string }[];
	rounds: number;
	startedAt: Date;
	finishedAt: Date;
}

export interface ChatMessageDoc {
	_id: ObjectId;
	userId: ObjectId;
	username: string;
	text: string;
	sentAt: Date;
}

export interface Db {
	users: Collection<UserDoc>;
	sessions: Collection<SessionDoc>;
	games: Collection<GameDoc>;
	diceGames: Collection<DiceGameDoc>;
	chatMessages: Collection<ChatMessageDoc>;
}

export async function connect(uri: string, dbName = 'arcade'): Promise<{ client: MongoClient; db: Db }> {
	const client = await new MongoClient(uri).connect();
	const database = client.db(dbName);
	const db: Db = {
		users: database.collection<UserDoc>('users'),
		sessions: database.collection<SessionDoc>('sessions'),
		games: database.collection<GameDoc>('games'),
		diceGames: database.collection<DiceGameDoc>('diceGames'),
		chatMessages: database.collection<ChatMessageDoc>('chatMessages')
	};

	await db.users.createIndex({ email: 1 }, { unique: true });
	await db.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
	await db.games.createIndex({ 'players.userId': 1, updatedAt: -1 });
	await db.games.createIndex({ status: 1, updatedAt: -1 });
	await db.diceGames.createIndex({ finishedAt: -1 });

	return { client, db };
}
