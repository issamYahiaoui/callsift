// R2 adapter for the AudioStorage port.
import type { AudioStorage } from "@callsift/core";

export class R2AudioStorage implements AudioStorage {
  constructor(private readonly bucket: R2Bucket) {}

  async put(key: string, body: ReadableStream | null): Promise<void> {
    await this.bucket.put(key, body, { httpMetadata: { contentType: "application/octet-stream" } });
  }

  async get(key: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(key);
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }

  async delete(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 100) await this.bucket.delete(keys.slice(i, i + 100));
  }
}
