import { z } from 'zod';
import { BOARD_PICTURE_FILENAME_PATTERN } from './whiteboard.ts';

export const TRANSFER_PATH = '/transfer';
export const TRANSFER_CHUNK_BYTES = 64 * 1024;
export const TRANSFER_COMPLETE_CLOSE_CODE = 1000;

const PictureTransferRequest = z.strictObject({
  kind: z.literal('picture'),
  filename: z.string().regex(BOARD_PICTURE_FILENAME_PATTERN),
});

const UploadTransferRequest = z.strictObject({
  kind: z.literal('upload'),
  sessionId: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/),
  encodedFileName: z.string().max(4096).regex(/^[\x21-\x7e]*$/),
  contentType: z.string().max(256).regex(/^[\x20-\x7e]*$/),
  sizeBytes: z.number().int().nonnegative(),
});

export const TransferRequest = z.discriminatedUnion('kind', [PictureTransferRequest, UploadTransferRequest]);
export type TransferRequest = z.infer<typeof TransferRequest>;

export const TransferReply = z.strictObject({ status: z.number().int(), contentType: z.string() });
export type TransferReply = z.infer<typeof TransferReply>;

export function parseTransferFrame<Frame>(schema: z.ZodType<Frame>, rawFrame: string): Frame | null {
  try {
    const parsed = schema.safeParse(JSON.parse(rawFrame));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
