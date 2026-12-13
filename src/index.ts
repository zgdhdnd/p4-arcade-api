import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { connect } from './db.ts';

const uri = process.env.MONGODB_URI;
if (!uri) {
	console.error('MONGODB_URI is not set. Copy .env.example to .env, or use `npm run dev` for a local database.');
	process.exit(1);
}

const { db } = await connect(uri, process.env.MONGODB_DB ?? 'arcade');
const port = Number(process.env.PORT ?? 3000);

serve({ fetch: createApp(db).fetch, port }, (info) => {
	console.log(`arcade-api listening on http://localhost:${info.port}`);
});
