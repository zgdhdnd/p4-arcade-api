import { mkdirSync } from 'node:fs';

// For local development only: without a MONGODB_URI, start a MongoDB server
// on this machine that keeps its data in .data/ between restarts.
if (!process.env.MONGODB_URI) {
	const { MongoMemoryServer } = await import('mongodb-memory-server');
	mkdirSync('.data', { recursive: true });
	const mongo = await MongoMemoryServer.create({ instance: { dbPath: '.data', storageEngine: 'wiredTiger' } });
	process.env.MONGODB_URI = mongo.getUri();
	console.log('Using a local MongoDB with data in .data/');
}

await import('./index.ts');
