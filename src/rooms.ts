import { randomBytes, randomInt } from 'node:crypto';
import {
	LIARS_DICE,
	play,
	type Action,
	type ClientMessage,
	type Game,
	type RoomView,
	type ServerMessage
} from '@jakechen/arcade-core';
import { GameError } from './messages.ts';

const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

export interface Connection {
	send(message: ServerMessage): void;
	close(reason: string): void;
}

export interface Player {
	name: string;
	token: string;
	connection: Connection | null;
	room: Room | null;
	timer?: NodeJS.Timeout;
}

interface Room {
	code: string;
	players: Player[];
	game: Game;
	notice: string;
}

type RoomMessage = Exclude<ClientMessage, { type: 'login' | 'resume' | 'pong' }>;

export class Rooms {
	readonly #players = new Map<string, Player>();
	readonly #rooms = new Map<string, Room>();
	readonly #graceMs: number;

	constructor(graceMs: number) {
		this.#graceMs = graceMs;
	}

	login(name: string, connection: Connection): Player {
		const player: Player = { name, token: randomBytes(24).toString('base64url'), connection, room: null };
		this.#players.set(player.token, player);
		this.#welcome(player);
		return player;
	}

	resume(token: string, connection: Connection): Player | null {
		const player = this.#players.get(token);
		if (!player) return null;

		clearTimeout(player.timer);
		player.connection?.close('You opened this game in another tab.');
		player.connection = connection;
		this.#welcome(player);
		if (player.room) broadcast(player.room);
		return player;
	}

	disconnect(player: Player, connection: Connection): void {
		if (player.connection !== connection) return;
		player.connection = null;
		player.timer = setTimeout(() => {
			this.#leave(player);
			this.#players.delete(player.token);
		}, this.#graceMs);
		if (player.room) broadcast(player.room);
	}

	receive(player: Player, message: RoomMessage): void {
		switch (message.type) {
			case 'createRoom':
				return this.#create(player);
			case 'joinRoom':
				return this.#join(player, message.payload.code);
			case 'leaveRoom':
				return this.#leave(player);
			case 'start':
				return act(player, { type: 'start', names: roomOf(player).players.map(({ name }) => name) });
			case 'bid':
				return act(player, { type: 'bid', bid: message.payload });
			case 'challenge':
			case 'nextRound':
			case 'newGame':
				return act(player, { type: message.type });
			default:
				return message satisfies never;
		}
	}

	#welcome(player: Player): void {
		player.connection?.send({ type: 'welcome', payload: { name: player.name, token: player.token } });
		if (!player.room) player.connection?.send({ type: 'room', payload: { room: null } });
	}

	#create(player: Player): void {
		if (player.room) throw new GameError("You're already in a room.");
		const room: Room = { code: this.#unusedCode(), players: [player], game: { phase: 'setup' }, notice: '' };
		this.#rooms.set(room.code, room);
		player.room = room;
		broadcast(room);
	}

	#join(player: Player, code: string): void {
		if (player.room) throw new GameError("You're already in a room.");
		const room = this.#rooms.get(code);
		if (!room) throw new GameError("There's no room with that code.");
		if (room.game.phase !== 'setup') throw new GameError('That game has already started.');
		if (room.players.length >= LIARS_DICE.maxPlayers) throw new GameError('That room is full.');
		if (room.players.some(({ name }) => name.toLowerCase() === player.name.toLowerCase())) {
			throw new GameError('Someone in that room has the same name as you.');
		}
		room.players.push(player);
		room.notice = '';
		player.room = room;
		broadcast(room);
	}

	#leave(player: Player): void {
		const room = player.room;
		if (!room) return;

		player.room = null;
		room.players = room.players.filter((other) => other !== player);
		player.connection?.send({ type: 'room', payload: { room: null } });
		if (room.players.length === 0) {
			this.#rooms.delete(room.code);
			return;
		}

		const { game } = room;
		const stopped =
			game.phase !== 'setup' &&
			game.phase !== 'finished' &&
			game.players.some(({ name, dice }) => name === player.name && dice.length > 0);
		if (stopped) room.game = { phase: 'setup' };
		room.notice = `${player.name} left${stopped ? ', so the game stopped' : ''}.`;
		broadcast(room);
	}

	#unusedCode(): string {
		let code: string;
		do {
			code = Array.from({ length: 4 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
		} while (this.#rooms.has(code));
		return code;
	}
}

function roomOf(player: Player): Room {
	if (!player.room) throw new GameError('Join a room first.');
	return player.room;
}

function act(player: Player, action: Action): void {
	const room = roomOf(player);
	const { game } = room;

	if (action.type === 'start' || action.type === 'newGame') {
		if (player !== room.players[0]) throw new GameError('Only the host can do that.');
		if (action.type === 'newGame' && game.phase !== 'finished') throw new GameError("The game isn't over yet.");
	} else if (game.phase === 'setup' || game.players[game.turn].name !== player.name) {
		throw new GameError("It's not your turn.");
	}

	room.game = nextGame(game, action);
	room.notice = '';
	broadcast(room);
}

function nextGame(game: Game, action: Action): Game {
	try {
		const next = play(game, action);
		return next.phase === 'passing' ? play(next, { type: 'look' }) : next;
	} catch (error) {
		throw new GameError(error instanceof Error ? error.message : 'That move is not allowed.');
	}
}

function broadcast(room: Room): void {
	for (const player of room.players) {
		player.connection?.send({ type: 'room', payload: { room: viewFor(room, player) } });
	}
}

function viewFor(room: Room, viewer: Player): RoomView {
	const { code, notice, game } = room;
	const isConnected = (name: string) => room.players.some((player) => player.name === name && player.connection !== null);
	const shared = { code, notice, host: room.players[0].name };

	if (game.phase === 'setup') {
		const players = room.players.map(({ name }) => ({ name, dice: [], connected: isConnected(name) }));
		return { ...shared, phase: 'setup', you: room.players.indexOf(viewer), players };
	}

	const you = game.players.findIndex(({ name }) => name === viewer.name);
	const players = game.players.map(({ name, dice }, seat) => ({
		name,
		dice: seat === you ? dice : dice.map(() => null),
		connected: isConnected(name)
	}));
	const table = { ...shared, you, players, round: game.round, turn: game.turn, bid: game.bid };

	return game.phase === 'reveal' || game.phase === 'finished'
		? { ...table, phase: game.phase, result: game.result }
		: { ...table, phase: 'bidding' };
}
