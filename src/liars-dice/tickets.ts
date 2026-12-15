import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const TICKET_SECONDS = 15;

export interface TicketUser {
	id: string;
	username: string;
}

interface TicketPayload extends TicketUser {
	nonce: string;
	expiresAt: number;
}

export type Tickets = ReturnType<typeof createTickets>;

export function createTickets(secret: string, lifetimeMs = TICKET_SECONDS * 1000) {
	const used = new Set<string>();

	const sign = (body: string) => createHmac('sha256', secret).update(body).digest();

	function issue({ id, username }: TicketUser): string {
		const payload: TicketPayload = { id, username, nonce: randomUUID(), expiresAt: Date.now() + lifetimeMs };
		const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
		return `${body}.${sign(body).toString('base64url')}`;
	}

	function redeem(ticket: string): TicketUser | null {
		const [body, signature] = ticket.split('.');
		if (!body || !signature) return null;

		const expected = sign(body);
		const actual = Buffer.from(signature, 'base64url');
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

		const payload: TicketPayload = JSON.parse(Buffer.from(body, 'base64url').toString());
		if (payload.expiresAt <= Date.now() || used.has(payload.nonce)) return null;

		used.add(payload.nonce);
		setTimeout(() => used.delete(payload.nonce), lifetimeMs).unref();
		return { id: payload.id, username: payload.username };
	}

	return { issue, redeem };
}
