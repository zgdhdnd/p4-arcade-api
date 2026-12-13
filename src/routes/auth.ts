import bcrypt from 'bcrypt';
import { Hono } from 'hono';
import { MongoServerError, ObjectId } from 'mongodb';
import { createSession, deleteSession, requireUser, toPublicUser, type AppEnv } from '../auth.ts';
import type { Db } from '../db.ts';
import { loginSchema, signupSchema, validate } from '../validation.ts';

const BCRYPT_ROUNDS = 10;

export function authRoutes(db: Db) {
	const app = new Hono<AppEnv>();

	app.post('/signup', validate('json', signupSchema), async (c) => {
		const { email, username, password } = c.req.valid('json');
		const user = {
			_id: new ObjectId(),
			email,
			username,
			passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS),
			createdAt: new Date()
		};

		try {
			await db.users.insertOne(user);
		} catch (error) {
			// 11000 is MongoDB's duplicate key error, from the unique index on email.
			if (error instanceof MongoServerError && error.code === 11000) {
				return c.json({ error: 'An account with that email already exists.' }, 409);
			}
			throw error;
		}

		const token = await createSession(db, user._id);
		return c.json({ user: toPublicUser(user), token }, 201);
	});

	app.post('/login', validate('json', loginSchema), async (c) => {
		const { email, password } = c.req.valid('json');
		const user = await db.users.findOne({ email });

		if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
			return c.json({ error: 'Email or password is incorrect.' }, 401);
		}

		const token = await createSession(db, user._id);
		return c.json({ user: toPublicUser(user), token }, 200);
	});

	app.post('/logout', async (c) => {
		requireUser(c.var.user);
		await deleteSession(db, c.var.token!);
		return c.json({ ok: true }, 200);
	});

	app.get('/me', (c) => {
		return c.json({ user: requireUser(c.var.user) }, 200);
	});

	return app;
}
