import type { Stream } from "@libp2p/interface";

export const PAIR = "/my-superagent/node/pair/1";
export const RPC = "/my-superagent/node/rpc/1";
export const HEARTBEAT = "/my-superagent/node/heartbeat/1";
export const MAX_FRAME = 1024 * 1024;
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HttpError(400, "Expected object.");
  return value as Record<string, unknown>;
}
export function exact(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    throw new HttpError(400, "Unknown field.");
}
export function id(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
    throw new HttpError(400, "Invalid request or resource ID.");
  return value;
}
export async function send(stream: Stream, value: unknown): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > MAX_FRAME) throw new HttpError(413, "Frame too large.");
  const frame = Buffer.allocUnsafe(bytes.length + 4);
  frame.writeUInt32BE(bytes.length);
  bytes.copy(frame, 4);
  if (!stream.send(frame))
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        stream.removeEventListener("drain", drained);
        stream.removeEventListener("close", closed);
      };
      const drained = () => {
        cleanup();
        resolve();
      };
      const closed = () => {
        cleanup();
        reject(new Error("Stream closed."));
      };
      stream.addEventListener("drain", drained, { once: true });
      stream.addEventListener("close", closed, { once: true });
      if (stream.status !== "open") closed();
      else if (!stream.writableNeedsDrain) drained();
    });
}
export async function* frames(
  stream: Stream,
): AsyncGenerator<Record<string, unknown>> {
  stream.maxReadBufferLength = MAX_FRAME * 2;
  stream.inactivityTimeout = 45_000;
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray();
    buffer = Buffer.concat([buffer, bytes]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32BE(0);
      if (size === 0 || size > MAX_FRAME)
        throw new HttpError(413, "Invalid frame length.");
      if (buffer.length < size + 4) break;
      const json = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(4, size + 4),
      );
      yield object(JSON.parse(json));
      buffer = buffer.subarray(size + 4);
    }
  }
  if (buffer.length) throw new HttpError(400, "Truncated frame.");
}
export async function one(stream: Stream): Promise<Record<string, unknown>> {
  const reader = frames(stream);
  const result = await reader.next();
  if (result.done) throw new HttpError(400, "Missing frame.");
  await reader.return(undefined);
  return result.value;
}
