import { z } from 'zod';

export const LINK_BACK_MIN_PROTOCOL = 31;
export const MACHINE_LINK_BACK_ROUTE = '/machine-link/link-back';

export const MachinePairingOffer = z.object({ name: z.string(), address: z.string(), pairingLink: z.string() });
export type MachinePairingOffer = z.infer<typeof MachinePairingOffer>;
export const MachineLinkBackRequest = z.object({
  activeDeviceIds: z.array(z.string()),
  endedDeviceIds: z.array(z.string()),
  offer: MachinePairingOffer.optional(),
});
export type MachineLinkBackRequest = z.infer<typeof MachineLinkBackRequest>;
export const MachineLinkBackReply = z.object({ isLinked: z.boolean(), isFirstLinker: z.boolean(), problem: z.string().nullable() });
export type MachineLinkBackReply = z.infer<typeof MachineLinkBackReply>;
export const MachineLinkBackOutcome = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), problem: z.string() }),
]);
export type MachineLinkBackOutcome = z.infer<typeof MachineLinkBackOutcome>;
