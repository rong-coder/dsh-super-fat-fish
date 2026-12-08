import { mkdir, readFile, writeFile } from "node:fs/promises";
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
    try {
      await writeFile(path, privateKeyToProtobuf(key), {
        mode: 0o600,
        flag: "wx",
      });
      return key;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      return identity(path);
    }
  }
}
