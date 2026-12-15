import { scrypt } from 'node:crypto';
import { IdentityError, IdentitySecrets } from '@mosetta/identity';

// The native working set is ~32 MiB per worker. Bound concurrent native allocations
// even when the host uses a large UV_THREADPOOL_SIZE. SQL owns the sign-in quotas.
let active = 0;

/** Scrypt v1. The host may expose this operation to its trusted identity service only. */
export async function deriveLocalPassword(password: string, salt: string): Promise<string> {
  if (typeof password !== 'string' || password.length > 256 || !IdentitySecrets.isToken(salt)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (active >= 4) throw new IdentityError('IDENTITY_UNAVAILABLE');
  active += 1;
  try {
    return await new Promise<string>((resolve, reject) => {
      scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 40 * 1024 * 1024 }, (error, key) => {
        if (error) reject(new IdentityError('IDENTITY_UNAVAILABLE'));
        else resolve(key.toString('hex'));
      });
    });
  } finally {
    active -= 1;
  }
}
