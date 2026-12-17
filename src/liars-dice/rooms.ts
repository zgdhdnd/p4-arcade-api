import { randomInt } from 'node:crypto';
import { ObjectId } from 'mongodb';
import type { Db } from '../db.ts';
import { Room, TIMING, type Timing } from './room.ts';

const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

export class Rooms {
	readonly #db: Db;
	readonly #timing: Timing;
	readonly #rooms = new Map<string, Room>();

	constructor(db: Db, timing: Partial<Timing> = {}) {
		this.#db = db;
		this.#timing = { ...TIMING, ...timing };
	}

	async create(): Promise<Room> {
		const id = await this.#unusedCode();
		const events = {
			finished: (room: Room) => void this.#save(room),
			closed: (room: Room) => void this.#rooms.delete(room.id)
		};
		const room = new Room(id, events, this.#timing);
		this.#rooms.set(id, room);
		return room;
	}

	get(id: string): Room | undefined {
		return this.#rooms.get(id);
	}

	playedBy(userId: string): Room[] {
		return [...this.#rooms.values()].filter((room) => room.status !== 'finished' && room.has(userId));
	}

	inProgress(): Room[] {
		return [...this.#rooms.values()].filter((room) => room.status === 'bidding' || room.status === 'reveal').reverse();
	}

	closeAll(): void {
		for (const room of this.#rooms.values()) room.close();
	}

	async #unusedCode(): Promise<string> {
		let code: string;
		do {
			code = Array.from({ length: CODE_LENGTH }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
		} while (this.#rooms.has(code) || (await this.#db.diceGames.findOne({ _id: code })));
		return code;
	}

	async #save(room: Room): Promise<void> {
		const { id, players, rounds } = room.result();
		try {
			await this.#db.diceGames.insertOne({
				_id: id,
				players: players.map((player) => ({ userId: new ObjectId(player.id), username: player.username })),
				rounds,
				startedAt: room.startedAt,
				finishedAt: room.finishedAt
			});
		} catch (error) {
			console.error(`Could not save game ${id}`, error);
		}
	}
}
