import { z } from 'zod';

export const VersionOneEntriesDocument = z.looseObject({
  version: z.literal(1),
  entries: z.array(z.unknown()),
});
export type VersionOneEntriesDocument = z.infer<typeof VersionOneEntriesDocument>;
