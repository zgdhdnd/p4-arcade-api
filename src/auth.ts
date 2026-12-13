import { createHash, randomBytes } from 'node:crypto';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import type { ObjectId } from 'mongodb';
import type { Db, UserDoc } from './db.ts';

const SESSION_DAYS = 7;

/** The only user fields that ever leave the API. The password hash never does. */
export interface PublicUser {
	id: string;
	email: string;
	username: string;
}

export type AppEnv = {
	Variables: {
		user: PublicUser | null;
		/** The raw session token from the request, kept so logout can delete it. */
		token: string | null;
	};
};

export function toPublicUser(user: UserDoc): PublicUser {
	return { id: user._id.toHexString(), email: user.email, username: user.username };
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Creates a session and returns its token. Only a hash of the token is stored. */
export async function createSession(db: Db, userId: ObjectId): Promise<string> {
	const token = randomBytes(32).toString('base64url');
	await db.sessions.insertOne({
		_id: hashToken(token),
		userId,
		expiresAt: new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000)
	});
	return token;
}

export async function deleteSession(db: Db, token: string): Promise<void> {
	await db.sessions.deleteOne({ _id: hashToken(token) });
}

/** Reads the `Authorization: Bearer <token>` header and sets c.var.user (or null). */
export function loadUser(db: Db) {
	return createMiddleware<AppEnv>(async (c, next) => {
		const header = c.req.header('Authorization');
		const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
		c.set('token', token);
		c.set('user', null);

		if (token) {
			const session = await db.sessions.findOne({ _id: hashToken(token), expiresAt: { $gt: new Date() } });
			const user = session && (await db.users.findOne({ _id: session.userId }));
			if (user) c.set('user', toPublicUser(user));
		}
		await next();
	});
}

/** Returns the logged-in user, or stops the request with a 401. */
export function requireUser(user: PublicUser | null): PublicUser {
	if (!user) throw new HTTPException(401, { message: 'You need to log in first.' });
	return user;
}
