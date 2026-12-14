import { startServer } from './server.ts';

const port = await startServer({ port: Number(process.env.PORT ?? 3001) });
console.log(`arcade-api is listening on ws://localhost:${port}/ws`);
