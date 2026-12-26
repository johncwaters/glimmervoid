import { createHash } from 'node:crypto';
import { z } from 'zod';

function withoutWording(key: string, value: unknown): unknown {
  return key === 'description' && typeof value === 'string' ? undefined : value;
}

function digestOf(schema: z.ZodType): string {
  const wireShape = JSON.stringify(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }), withoutWording);
  return createHash('sha256').update(wireShape).digest('hex').slice(0, 16);
}

export { digestOf };
