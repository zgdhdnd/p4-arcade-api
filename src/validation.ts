import { zValidator } from '@hono/zod-validator';
import { FLEET, isValidFleet, type ShipName } from '@jakechen/arcade-core';
import { z } from 'zod';

export function validate<T extends z.ZodType>(target: 'json' | 'param', schema: T) {
	return zValidator(target, schema, (result, c) => {
		if (!result.success) {
			const issues = result.error.issues.map((issue) => ({
				field: issue.path.join('.'),
				message: issue.message
			}));
			return c.json({ error: 'Invalid input.', issues }, 400);
		}
	});
}

const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address.').max(254));

export const signupSchema = z.object({
	email,
	username: z
		.string()
		.trim()
		.min(2, 'Username must be at least 2 characters.')
		.max(20, 'Username must be at most 20 characters.')
		.regex(/^[\w .-]+$/, 'Use letters, numbers, spaces, dots, dashes or underscores.'),
	password: z.string().min(8, 'Password must be at least 8 characters.').max(72, 'Password is too long.')
});

export const loginSchema = z.object({
	email,
	password: z.string().min(1, 'Enter your password.').max(72)
});

export const gameIdSchema = z.object({
	id: z.string().regex(/^[a-f\d]{24}$/i, 'Not a valid game id.')
});

const coordinate = z.int().min(0).max(9);

export const shotSchema = z.object({ x: coordinate, y: coordinate });

const shipNames = FLEET.map((ship) => ship.name) as [ShipName, ...ShipName[]];

export const shipsSchema = z
	.object({
		ships: z.array(
			z.object({
				name: z.enum(shipNames),
				size: z.int(),
				x: coordinate,
				y: coordinate,
				horizontal: z.boolean()
			})
		)
	})
	.refine((body) => isValidFleet(body.ships), {
		message: 'Place all five ships once each, inside the board and without overlapping.',
		path: ['ships']
	});
