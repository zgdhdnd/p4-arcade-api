import { WebSocket, type WebSocketServer } from 'ws';

const HEARTBEAT_MS = 5_000;

export function dropDeadSockets(sockets: WebSocketServer): void {
	const answered = new WeakSet<WebSocket>();

	sockets.on('connection', (socket) => {
		answered.add(socket);
		socket.on('pong', () => answered.add(socket));
	});

	const heartbeat = setInterval(() => {
		for (const socket of sockets.clients) {
			if (!answered.delete(socket)) socket.terminate();
			else socket.ping();
		}
	}, HEARTBEAT_MS);
	sockets.on('close', () => clearInterval(heartbeat));
}
