import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { Chat } from './chat/chat.ts';
import { acceptChatSockets } from './chat/sockets.ts';
import type { Db } from './db.ts';
import type { Timing } from './liars-dice/room.ts';
import { Rooms } from './liars-dice/rooms.ts';
import { acceptSockets } from './liars-dice/sockets.ts';
import { createTickets } from './liars-dice/tickets.ts';

interface Options {
	db: Db;
	port: number;
	ticketSecret: string;
	timing?: Partial<Timing>;
}

export function startServer({ db, port, ticketSecret, timing }: Options): Promise<{ port: number; stop: () => void }> {
	const rooms = new Rooms(db, timing);
	const tickets = createTickets(ticketSecret);
	const gameSockets = acceptSockets(rooms, tickets);
	const chatSockets = acceptChatSockets(new Chat(db), tickets);

	return new Promise((resolve) => {
		const server = serve({ fetch: createApp(db, rooms, tickets).fetch, port }, (info) => {
			resolve({
				port: info.port,
				stop() {
					rooms.closeAll();
					gameSockets.close();
					for (const socket of chatSockets.clients) socket.terminate();
					chatSockets.close();
					server.close();
				}
			});
		});

		(server as Server).on('upgrade', (request, socket, head) => {
			const path = request.url?.split('?')[0];
			const sockets = path === '/ws' ? gameSockets : path === '/ws/chat' ? chatSockets : null;
			if (!sockets) return socket.destroy();
			sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws, request));
		});
	});
}
