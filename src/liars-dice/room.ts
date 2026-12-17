import { randomInt } from 'node:crypto';
import {
	LIARS_DICE,
	isLegalBid,
	resolveChallenge,
	rollDice,
	type Bid,
	type Face,
	type FinishedGame,
	type PlacedBid,
	type RoomState,
	type RoundResult,
	type ServerMessage
} from '@jakechen/arcade-core';
import { GameError } from './messages.ts';
import type { TicketUser } from './tickets.ts';

export interface Timing {
	turnMs: number;
	revealMs: number;
	returnMs: number;
	idleMs: number;
}

export const TIMING: Timing = {
	turnMs: 45_000,
	revealMs: 10_000,
	returnMs: 60_000,
	idleMs: 15 * 60_000
};

export interface Connection {
	send(message: ServerMessage): void;
	close(status: 404 | 409 | 410): void;
}

export interface RoomEvents {
	finished(room: Room): void;
	closed(room: Room): void;
}

interface Seat {
	id: string;
	username: string;
	diceCount: number;
	dice: Face[];
	connections: Set<Connection>;
}

const MAX_WATCHERS = 50;

const secureRandom = () => randomInt(2 ** 32) / 2 ** 32;

export class Room {
	readonly id: string;
	status: 'lobby' | 'bidding' | 'reveal' | 'finished' = 'lobby';
	seats: Seat[] = [];
	startedAt = new Date();
	finishedAt = new Date();

	readonly #events: RoomEvents;
	readonly #timing: Timing;
	readonly #watchers = new Set<Connection>();
	#round = 0;
	#turn: Seat | null = null;
	#bid: PlacedBid | null = null;
	#lastRound: RoundResult | null = null;
	#winner: Seat | null = null;
	#knockedOut: Seat[] = [];
	#paused = false;
	#timer: NodeJS.Timeout | undefined;
	#deadline = 0;

	constructor(id: string, events: RoomEvents, timing: Timing) {
		this.id = id;
		this.#events = events;
		this.#timing = timing;
		this.#startClock(timing.idleMs, () => this.close());
	}

	has(userId: string): boolean {
		return this.seats.some((seat) => seat.id === userId);
	}

	canJoin(userId: string): boolean {
		if (this.has(userId)) return true;
		return this.status === 'lobby' && this.seats.filter(isConnected).length < LIARS_DICE.maxPlayers;
	}

	connect(user: TicketUser, connection: Connection): void {
		if (!this.canJoin(user.id)) {
			throw new GameError(409, this.status === 'lobby' ? 'This room is full.' : 'This game has already started.');
		}

		let seat = this.seats.find(({ id }) => id === user.id);
		if (!seat) {
			if (this.seats.length >= LIARS_DICE.maxPlayers) {
				this.seats.splice(this.seats.findIndex((other) => !isConnected(other)), 1);
			}
			seat = { ...user, diceCount: LIARS_DICE.dicePerPlayer, dice: [], connections: new Set() };
			this.seats.push(seat);
		}
		seat.connections.add(connection);
		this.#presenceChanged();
	}

	disconnect(userId: string, connection: Connection): void {
		const seat = this.seats.find(({ id }) => id === userId);
		if (seat?.connections.delete(connection)) this.#presenceChanged();
	}

	watch(connection: Connection): void {
		if (this.#watchers.size >= MAX_WATCHERS) throw new GameError(409, 'Too many people are watching this game.');
		this.#watchers.add(connection);
		connection.send({ type: 'state', payload: this.stateFor(null) });
	}

	stopWatching(connection: Connection): void {
		this.#watchers.delete(connection);
	}

	start(): void {
		if (this.status !== 'lobby') throw new GameError(409, 'The game has already started.');

		const connected = this.seats.filter(isConnected);
		if (connected.length < LIARS_DICE.minPlayers) {
			throw new GameError(409, `Liar's Dice needs at least ${LIARS_DICE.minPlayers} connected players.`);
		}
		this.seats = connected;
		this.startedAt = new Date();
		this.#startRound(connected[randomInt(connected.length)]);
	}

	placeBid(userId: string, { quantity, face }: Bid): void {
		this.#assertTurn(userId);
		if (!isLegalBid({ quantity, face }, this.#bid, this.#diceInPlay())) {
			throw new GameError(400, 'A bid must raise the last one, and can\'t be more than the dice on the table.');
		}
		this.#bid = { playerId: userId, quantity, face };
		this.#startTurn(this.#seatAfter(this.#turn!));
		this.#broadcast();
	}

	challenge(userId: string): void {
		const challenger = this.#assertTurn(userId);
		const bid = this.#bid;
		if (!bid) throw new GameError(400, 'There is no bid to challenge yet.');

		const hands = this.#inPlay().map((seat) => ({ playerId: seat.id, dice: seat.dice }));
		const { count, loser } = resolveChallenge(bid, hands.flatMap((hand) => hand.dice));
		const loserId = loser === 'challenger' ? challenger.id : bid.playerId;
		this.#endRound({ reason: 'challenge', loserId, challengerId: userId, bid, count, hands }, 1);
	}

	leave(userId: string): void {
		const seat = this.seats.find(({ id }) => id === userId);
		if (!seat) return;

		this.#hangUp(seat);
		if (this.status === 'lobby') {
			this.seats = this.seats.filter((other) => other !== seat);
			this.#presenceChanged();
		} else if (this.status !== 'finished' && seat.diceCount > 0) {
			this.#endRound({ reason: 'left', loserId: userId }, seat.diceCount);
		} else {
			this.#presenceChanged();
		}
	}

	close(): void {
		clearTimeout(this.#timer);
		for (const seat of this.seats) this.#hangUp(seat);
		for (const watcher of this.#watchers) watcher.close(410);
		this.#watchers.clear();
		this.#events.closed(this);
	}

	result(): FinishedGame {
		const survivors = this.#inPlay()
			.filter((seat) => seat !== this.#winner)
			.sort((a, b) => b.diceCount - a.diceCount);
		const ranking = [this.#winner!, ...survivors, ...this.#knockedOut.toReversed()];
		return {
			id: this.id,
			players: ranking.map(({ id, username }) => ({ id, username })),
			rounds: this.#round,
			finishedAt: this.finishedAt.toISOString()
		};
	}

	stateFor(userId: string | null): RoomState {
		const seat = this.seats.find(({ id }) => id === userId);
		const playing = this.status === 'bidding' || this.status === 'reveal';
		return {
			id: this.id,
			status: this.#paused ? 'paused' : this.status,
			players: this.seats.map((seat) => ({
				id: seat.id,
				username: seat.username,
				connected: isConnected(seat),
				diceCount: seat.diceCount
			})),
			you: seat ? { id: seat.id, dice: this.status === 'bidding' ? seat.dice : [] } : null,
			round: this.#round,
			turn: this.#turn?.id ?? null,
			bid: this.#bid,
			lastRound: this.#lastRound,
			winner: this.#winner?.id ?? null,
			msLeft: playing ? Math.max(0, this.#deadline - Date.now()) : null
		};
	}

	#startRound(starter: Seat): void {
		this.#round++;
		this.status = 'bidding';
		this.#bid = null;
		for (const seat of this.seats) seat.dice = rollDice(seat.diceCount, secureRandom);
		this.#startTurn(starter);
		this.#broadcast();
	}

	#startTurn(seat: Seat): void {
		this.#turn = seat;
		this.#startClock(this.#timing.turnMs, () => this.#endRound({ reason: 'timeout', loserId: seat.id }, 1));
	}

	#endRound(result: RoundResult, diceLost: number): void {
		const loser = this.seats.find(({ id }) => id === result.loserId)!;
		loser.diceCount -= diceLost;
		if (loser.diceCount === 0) {
			loser.dice = [];
			this.#knockedOut.push(loser);
		}

		const starter = result.reason === 'left' && this.#turn !== loser ? this.#turn! : loser;
		this.#turn = starter.diceCount > 0 ? starter : this.#seatAfter(starter);
		this.#lastRound = result;
		this.status = 'reveal';

		const remaining = this.#inPlay();
		if (remaining.length === 1) return this.#finish(remaining[0]);

		this.#paused = false;
		this.#startReveal();
		this.#presenceChanged();
	}

	#startReveal(): void {
		this.#startClock(this.#timing.revealMs, () => this.#startRound(this.#turn!));
	}

	#finish(winner: Seat): void {
		this.status = 'finished';
		this.#paused = false;
		this.#turn = null;
		this.#winner = winner;
		this.finishedAt = new Date();
		this.#startClock(this.#timing.idleMs, () => this.close());
		this.#events.finished(this);
		this.#broadcast();
	}

	#presenceChanged(): void {
		if (this.status === 'lobby') {
			this.#startClock(this.#timing.idleMs, () => this.close());
		} else if (this.status !== 'finished') {
			const enough = this.#inPlay().filter(isConnected).length >= 2;
			if (!enough && !this.#paused) {
				this.#paused = true;
				this.#startClock(this.#timing.returnMs, () => this.#stopWaiting());
			} else if (enough && this.#paused) {
				this.#paused = false;
				if (this.status === 'bidding') this.#startTurn(this.#turn!);
				else this.#startReveal();
			}
		}
		this.#broadcast();
	}

	#stopWaiting(): void {
		const stillHere = this.#inPlay().find(isConnected);
		if (stillHere) this.#finish(stillHere);
		else this.close();
	}

	#assertTurn(userId: string): Seat {
		if (this.#paused) throw new GameError(409, 'The game is paused until another player comes back.');
		if (this.status !== 'bidding') throw new GameError(409, 'There is nothing to bid on right now.');
		if (this.#turn?.id !== userId) throw new GameError(409, "It's not your turn.");
		return this.#turn;
	}

	#inPlay(): Seat[] {
		return this.seats.filter((seat) => seat.diceCount > 0);
	}

	#diceInPlay(): number {
		return this.seats.reduce((total, seat) => total + seat.diceCount, 0);
	}

	#seatAfter(seat: Seat): Seat {
		const index = this.seats.indexOf(seat);
		const order = [...this.seats.slice(index + 1), ...this.seats.slice(0, index + 1)];
		return order.find((other) => other.diceCount > 0)!;
	}

	#hangUp(seat: Seat): void {
		for (const connection of seat.connections) connection.close(410);
		seat.connections.clear();
	}

	#startClock(ms: number, onEnd: () => void): void {
		clearTimeout(this.#timer);
		this.#deadline = Date.now() + ms;
		this.#timer = setTimeout(onEnd, ms);
	}

	#broadcast(): void {
		for (const seat of this.seats) {
			const payload = this.stateFor(seat.id);
			for (const connection of seat.connections) connection.send({ type: 'state', payload });
		}
		const payload = this.stateFor(null);
		for (const watcher of this.#watchers) watcher.send({ type: 'state', payload });
	}
}

function isConnected(seat: Seat): boolean {
	return seat.connections.size > 0;
}
