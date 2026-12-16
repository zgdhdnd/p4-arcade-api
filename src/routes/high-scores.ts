import { Hono } from 'hono';
import type { AppEnv } from '../auth.ts';
import type { Db } from '../db.ts';

const LIST_LIMIT = 10;

interface HighScore {
	id: string;
	username: string;
	wins: number;
}

export function highScoreRoutes(db: Db) {
	const app = new Hono<AppEnv>();

	app.get('/', async (c) => {
		const scores = await db.games
			.aggregate<HighScore>([
				{ $match: { status: 'finished' } },
				{ $project: { winner: 1 } },
				{
					$unionWith: {
						coll: db.diceGames.collectionName,
						pipeline: [{ $project: { winner: { $first: '$players.userId' } } }]
					}
				},
				{ $group: { _id: '$winner', wins: { $sum: 1 } } },
				{ $lookup: { from: db.users.collectionName, localField: '_id', foreignField: '_id', as: 'user' } },
				{ $unwind: '$user' },
				{ $project: { _id: 0, id: { $toString: '$_id' }, username: '$user.username', wins: 1 } },
				{ $sort: { wins: -1, username: 1, id: 1 } },
				{ $limit: LIST_LIMIT }
			])
			.toArray();
		return c.json({ scores }, 200);
	});

	return app;
}
