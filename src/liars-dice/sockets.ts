import type { Server } from 'node:http';
import type { ClientMessage } from '@jakechen/arcade-core';
import { WebSocket, WebSocketServer } from 'ws';
import { GameError, parseClientMessage } from './messages.ts';
import type { Connection, Room } from './room.ts';
import type { Rooms } from './rooms.ts';
import type { Tickets, TicketUser } from './tickets.ts';

const JOIN_MS = 10_000;
const HEARTBEAT_MS = 5_000;

export function acceptSockets(server: Server, rooms: Rooms, tickets: Tickets): WebSocketServer {
	const sockets = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
	const answered = new WeakSet<WebSocket>();

	sockets.on('connection', (socket) => {
		answered.add(socket);
		socket.on('pong', () => answered.add(socket));
		handleSocket(socket, rooms, tickets);
	});

	const heartbeat = setInterval(() => {
		for (const socket of sockets.clients) {
			if (!answered.delete(socket)) socket.terminate();
			else socket.ping();
		}
	}, HEARTBEAT_MS);
	sockets.on('close', () => clearInterval(heartbeat));

	return sockets;
}

function handleSocket(socket: WebSocket, rooms: Rooms, tickets: Tickets): void {
	let user: TicketUser | null = null;
	let room: Room | null = null;

	const connection: Connection = {
		send(message) {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
		},
		close(status) {
			socket.close(4000 + status);
		}
	};

	const joinTimer = setTimeout(() => socket.close(4401, 'Took too long to join'), JOIN_MS);

	function refuse(error: GameError): void {
		connection.send({ type: 'error', payload: { status: error.status, message: error.message } });
		if (!room) socket.close(4000 + error.status);
	}

	function join(player: TicketUser, roomId: string): void {
		if (room) throw new GameError(409, "You're already in a room.");
		const found = rooms.get(roomId);
		if (!found || found.status === 'finished') throw new GameError(404, "That room doesn't exist any more.");
		found.connect(player, connection);
		room = found;
		clearTimeout(joinTimer);
	}

	function receive(message: ClientMessage): void {
		if (message.type === 'authenticate') {
			if (user) throw new GameError(409, "You're already logged in.");
			user = tickets.redeem(message.payload.ticket);
			if (!user) throw new GameError(401, 'That ticket is not valid any more.');
			return connection.send({ type: 'authenticated', payload: { userId: user.id } });
		}
		if (!user) throw new GameError(401, 'Send a ticket first.');
		if (message.type === 'join') return join(user, message.payload.roomId);
		if (!room) throw new GameError(400, 'Join a room first.');

		switch (message.type) {
			case 'start':
				return room.start();
			case 'bid':
				return room.placeBid(user.id, message.payload);
			case 'challenge':
				return room.challenge(user.id);
			case 'leave':
				return room.leave(user.id);
			case 'ping':
				return connection.send({ type: 'pong', payload: {} });
			default:
				return message satisfies never;
		}
	}

	socket.on('message', (data) => {
		try {
			receive(parseClientMessage(data.toString()));
		} catch (error) {
			if (error instanceof GameError) return refuse(error);
			console.error(error);
			refuse(new GameError(500, 'Something went wrong on the server.'));
		}
	});

	socket.on('error', () => socket.terminate());

	socket.on('close', () => {
		clearTimeout(joinTimer);
		if (user) room?.disconnect(user.id, connection);
	});
}
