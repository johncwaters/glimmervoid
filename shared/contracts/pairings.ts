import { z } from 'zod';

export const PairingsFile = z.looseObject({
  version: z.literal(1),
  pending: z.array(z.unknown()),
  devices: z.array(z.unknown()),
});
export type PairingsFile = z.infer<typeof PairingsFile>;
