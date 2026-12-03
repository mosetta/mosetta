import { S3MediaIntegrityError } from './errors';
import { Sha256StreamHasher } from './streamingSha256';
import type { IS3ExpectedObject } from './s3MediaUploadCoordinator';

export interface IVerifyingPipeState {
  readonly stream: TransformStream<Uint8Array, Uint8Array>;
  readonly isVerified: () => boolean;
  readonly bytes: () => number;
  readonly digestHex: () => string | null;
}

export function createVerifyingPipe(expected: IS3ExpectedObject): IVerifyingPipeState {
  let verifiedBytes = 0;
  let streamVerified = false;
  let finalDigest: string | null = null;
  const hasher = Sha256StreamHasher.create();

  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      verifiedBytes += chunk.byteLength;
      if (verifiedBytes > expected.size) {
        controller.error(new S3MediaIntegrityError('Copied payload exceeded expected byte size', {
          code: 'FORBIDDEN',
          details: { expectedSize: expected.size, actualBytes: verifiedBytes },
        }));
        return;
      }
      hasher.update(chunk);
      controller.enqueue(chunk);
    },
    flush(controller) {
      const digest = hasher.digestHex();
      if (verifiedBytes !== expected.size || digest !== expected.sha256) {
        controller.error(new S3MediaIntegrityError('Copied payload failed streaming SHA-256 verification', {
          code: 'FORBIDDEN',
        }));
        return;
      }
      finalDigest = digest;
      streamVerified = true;
    },
  });

  return {
    stream,
    isVerified: () => streamVerified,
    bytes: () => verifiedBytes,
    digestHex: () => finalDigest,
  };
}
