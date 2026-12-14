import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ClientMessage } from '@jakechen/arcade-core';
import { WebSocketServer, type WebSocket } from 'ws';
import { GameError, parseMessage } from './messages.ts';
import { Rooms, type Connection, type Player } from './rooms.ts';

const SESSION_OVER = 4001;

interface Options {
	port: number;
	heartbeatMs?: number;
	graceMs?: number;
}

export async function startServer({ port, heartbeatMs = 5_000, graceMs = 30_000 }: Options): Promise<number> {
	const server = createServer((_request, response) => {
		response.setHeader('Content-Type', 'application/json').end(JSON.stringify({ name: 'arcade-api', ok: true }));
	});
	const sockets = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 });
	const rooms = new Rooms(graceMs);
	const heard = new WeakSet<WebSocket>();

	sockets.on('connection', (socket) => {
		heard.add(socket);
		socket.on('message', () => heard.add(socket));
		talkTo(socket, rooms);
	});

	setInterval(() => {
		for (const socket of sockets.clients) {
			if (heard.delete(socket)) socket.send(JSON.stringify({ type: 'ping', payload: {} }));
			else socket.terminate();
		}
	}, heartbeatMs).unref();

	await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
	return (server.address() as AddressInfo).port;
}

function talkTo(socket: WebSocket, rooms: Rooms): void {
	let player: Player | null = null;

	const connection: Connection = {
		send(message) {
			if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
		},
		close(reason) {
			socket.close(SESSION_OVER, reason);
		}
	};

	function handle(message: ClientMessage): void {
		switch (message.type) {
			case 'pong':
				return;
			case 'login':
			case 'resume':
				if (player) throw new GameError("You're already logged in.");
				player =
					message.type === 'login'
						? rooms.login(message.payload.name, connection)
						: rooms.resume(message.payload.token, connection);
				if (!player) connection.close('The server no longer has your game. Please enter your name again.');
				return;
			default:
				if (!player) throw new GameError('Log in first.');
				return rooms.receive(player, message);
		}
	}

	socket.on('message', (data) => {
		try {
			handle(parseMessage(data.toString()));
		} catch (error) {
			const known = error instanceof GameError;
			if (!known) console.error(error);
			connection.send({ type: 'error', payload: { message: known ? error.message : 'Something went wrong on the server.' } });
		}
	});

	socket.on('error', () => socket.terminate());

	socket.on('close', () => {
		if (player) rooms.disconnect(player, connection);
	});
}
