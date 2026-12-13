import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { loadUser, type AppEnv } from './auth.ts';
import type { Db } from './db.ts';
import { authRoutes } from './routes/auth.ts';
import { gameRoutes } from './routes/games.ts';
import { liarsDiceRoutes } from './routes/liars-dice.ts';

export function createApp(db: Db) {
	const app = new Hono<AppEnv>();

	app.use('*', loadUser(db));

	// Lets Render (and you) check that the service is up.
	app.get('/', (c) => c.json({ name: 'arcade-api', ok: true }, 200));

	app.route('/api/auth', authRoutes(db));
	app.route('/api/games', gameRoutes(db));
	app.route('/api/liars-dice', liarsDiceRoutes(db));

	app.notFound((c) => c.json({ error: 'Not found.' }, 404));

	// Errors thrown on purpose keep their status; anything else becomes a 500 without leaking details.
	app.onError((error, c) => {
		if (error instanceof HTTPException) {
			return c.json({ error: error.message }, error.status);
		}
		console.error(error);
		return c.json({ error: 'Something went wrong on the server.' }, 500);
	});

	return app;
}
