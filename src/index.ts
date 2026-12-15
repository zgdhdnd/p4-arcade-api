import { connect } from './db.ts';
import { startServer } from './server.ts';

function requireEnv(name: string): string {
	const value = process.env[name];
	if (!value) {
		console.error(`${name} is not set. Copy .env.example to .env, or use \`npm run dev\`.`);
		process.exit(1);
	}
	return value;
}

const uri = requireEnv('MONGODB_URI');
const ticketSecret = requireEnv('TICKET_SECRET');

const { db } = await connect(uri, process.env.MONGODB_DB ?? 'arcade');
const { port } = await startServer({ db, ticketSecret, port: Number(process.env.PORT ?? 3000) });
console.log(`arcade-api listening on http://localhost:${port}`);
