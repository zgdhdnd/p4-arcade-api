import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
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

	return new Promise((resolve) => {
		const server = serve({ fetch: createApp(db, rooms, tickets).fetch, port }, (info) => {
			resolve({
				port: info.port,
				stop() {
					rooms.closeAll();
					sockets.close();
					server.close();
				}
			});
		});
		const sockets = acceptSockets(server as Server, rooms, tickets);
	});
}
