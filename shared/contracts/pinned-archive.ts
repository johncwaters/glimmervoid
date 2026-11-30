import { z } from 'zod';

export const PinnedAsset = z.strictObject({
  asset: z.string().regex(/^[^/\\]+\.(tar\.gz|tgz|gz|zip)$/),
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

const AdapterHostCommandDeclaration = z.strictObject({
  name: z.string().min(1),
  envName: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
});
export type AdapterHostCommandDeclaration = z.infer<typeof AdapterHostCommandDeclaration>;

export const AdapterArchive = PinnedArchive.extend({
  hostCommand: AdapterHostCommandDeclaration.optional(),
});
export type AdapterArchive = z.infer<typeof AdapterArchive>;

const SCRIPT_EXTENSIONS: readonly string[] = ['.js', '.mjs', '.cjs'];

export function isScriptFileName(fileName: string): boolean {
  const lowerCaseName = fileName.toLowerCase();
  return SCRIPT_EXTENSIONS.some((extension) => lowerCaseName.endsWith(extension));
}
