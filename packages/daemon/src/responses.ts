import type { Stream } from "@libp2p/interface";
import { frames } from "./protocol.js";

// A validated terminal frame completes the RPC, independently of transport EOF.
export async function* readResponses(
  stream: Stream,
  requestId: string,
  generation: string | undefined,
): AsyncGenerator<Record<string, unknown>> {
  const reader = frames(stream);
  try {
    for (;;) {
      let frame: Record<string, unknown>;
      try {
        const next = await reader.next();
        if (next.done) throw new Error("Missing terminal response.");
        frame = next.value;
        if (frame.id !== requestId && (frame.id !== undefined || frame.type !== "error"))
          throw new Error("Invalid response ID.");
        if (frame.generation !== undefined && frame.generation !== generation)
          throw new Error("Stale response.");
      } catch (cause) {
        throw new Error(
          `Result unknown; reconcile using request ID ${requestId}.`,
          { cause },
        );
      }
      yield frame;
      if (frame.terminal === true) return;
    }
  } finally {
    // Cleanup must not replace a confirmed result or the original failure.
    try {
      await reader.return(undefined);
    } catch {
      /* The peer may have reset the stream during iterator cleanup. */
    }
    try {
      stream.abort(new Error("Request ended."));
    } catch {
      /* The stream may already be closed. */
    }
  }
}
