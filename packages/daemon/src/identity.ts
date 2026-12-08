import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  generateKeyPair,
  privateKeyFromProtobuf,
  privateKeyToProtobuf,
} from "@libp2p/crypto/keys";

export async function identity(path: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const key = privateKeyFromProtobuf(await readFile(path));
    if (key.type !== "Ed25519") throw new Error("Ed25519 identity required.");
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const key = await generateKeyPair("Ed25519");
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, privateKeyToProtobuf(key), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      await link(temporary, path);
      return key;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      return identity(path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
