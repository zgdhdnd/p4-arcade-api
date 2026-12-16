import { WebSocket, WebSocketServer } from 'ws';
import { dropDeadSockets } from '../heartbeat.ts';
import type { Tickets, TicketUser } from '../liars-dice/tickets.ts';
import type { Chat, ChatConnection } from './chat.ts';
import { MAX_TEXT, parseChatMessage, type ChatClientMessage } from './messages.ts';

const LOGIN_MS = 10_000;
const MIN_GAP_MS = 300;

export function acceptChatSockets(chat: Chat, tickets: Tickets): WebSocketServer {
	const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
	sockets.on('connection', (socket) => handleSocket(socket, chat, tickets));
	dropDeadSockets(sockets);
	return sockets;
}

function handleSocket(socket: WebSocket, chat: Chat, tickets: Tickets): void {
	let user: TicketUser | null = null;
	let lastSentAt = 0;

	const connection: ChatConnection = {
		send(message) {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
		},
		isOpen: () => socket.readyState === WebSocket.OPEN
	};

	const loginTimer = setTimeout(() => socket.close(4401, 'Took too long to log in'), LOGIN_MS);

	const refuse = (message: string) => connection.send({ type: 'error', payload: { message } });

	async function receive(message: ChatClientMessage): Promise<void> {
		if (message.type === 'authenticate') {
			if (user) return refuse("You're already logged in.");
			user = tickets.redeem(message.payload.ticket);
			if (!user) return socket.close(4401, 'Ticket not valid');
			clearTimeout(loginTimer);
			return chat.join(connection);
		}
		if (!user) return socket.close(4401, 'Send a ticket first');

		switch (message.type) {
			case 'message':
				if (Date.now() - lastSentAt < MIN_GAP_MS) return refuse("You're sending messages too fast. Wait a moment.");
				lastSentAt = Date.now();
				return chat.say(user, message.payload.text);
			case 'older':
				return chat.sendOlder(connection, message.payload.before);
			case 'ping':
				return connection.send({ type: 'pong', payload: {} });
			default:
				return message satisfies never;
		}
	}

	socket.on('message', async (data) => {
		const message = parseChatMessage(data.toString());
		if (!message) return refuse(`That message can't be sent. Write 1 to ${MAX_TEXT} characters.`);
		try {
			await receive(message);
		} catch (error) {
			console.error(error);
			if (message.type === 'authenticate') socket.close(4500, 'Could not load the chat');
			else refuse('Something went wrong on the server. Try again.');
		}
	});

	socket.on('error', () => socket.terminate());

	socket.on('close', () => {
		clearTimeout(loginTimer);
		chat.leave(connection);
	});
}
