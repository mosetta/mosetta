import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mediaStreamWithVerifiedType } from '../src/mediaSignature';

const samples = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'video/mp4', 'video/webm'];

describe('media format signatures', () => {
  it.each(samples)('accepts a complete %s sample and rejects truncated and mismatched input', async (type) => {
    const bytes = readFileSync(new URL(`./fixtures/signature.${type.split('/')[1]}`, import.meta.url));
    const stream = (data: Uint8Array) => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(data.subarray(0, 3)); controller.enqueue(data.subarray(3)); controller.close();
      },
    });
    const read = await mediaStreamWithVerifiedType(stream(bytes), type, bytes.length);
    expect(Buffer.from(await new Response(read).arrayBuffer())).toEqual(bytes);
    await expect(mediaStreamWithVerifiedType(stream(bytes.subarray(0, 5)), type, 5)).rejects.toThrow();
    const text = new TextEncoder().encode('ordinary text fixture');
    await expect(mediaStreamWithVerifiedType(stream(text), type, text.length)).rejects.toThrow();
  });
});
