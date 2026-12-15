import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';

process.env.TICKET_SECRET ??= randomBytes(32).toString('hex');

if (!process.env.MONGODB_URI) {
	const { MongoMemoryServer } = await import('mongodb-memory-server');
	mkdirSync('.data', { recursive: true });
	const mongo = await MongoMemoryServer.create({ instance: { dbPath: '.data', storageEngine: 'wiredTiger' } });
	process.env.MONGODB_URI = mongo.getUri();
	console.log('Using a local MongoDB with data in .data/');
}

await import('./index.ts');
