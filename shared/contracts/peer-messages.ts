import { z } from 'zod';

import { StoredMailbox } from './spawned-children.ts';

export const PeerInboxFile = z.strictObject({ version: z.literal(1), recipientId: z.string().min(1), inbox: StoredMailbox });
export type PeerInboxFile = z.infer<typeof PeerInboxFile>;
