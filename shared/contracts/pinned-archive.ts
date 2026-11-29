import { z } from 'zod';

export const PinnedAsset = z.strictObject({
  asset: z.string().regex(/^[^/\\]+\.(tar\.gz|gz|zip)$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.int().positive().optional(),
});
export type PinnedAsset = z.infer<typeof PinnedAsset>;

export const PinnedArchive = z.object({
  name: z.string().regex(/^[a-z][a-z-]*$/),
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  urlPrefix: z.url(),
  executable: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/),
  assetByHost: z.record(z.string(), PinnedAsset),
});
export type PinnedArchive = z.infer<typeof PinnedArchive>;
