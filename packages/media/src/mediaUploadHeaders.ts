import type { IMediaTicketRecord } from '@mosetta/tenancy';

interface IMediaStagingUploadHeaders {
  readonly headers: Readonly<Record<string, string>>;
  readonly signedHeaders: Readonly<Record<string, string>>;
}

/** S3 checksums encode the ticket's 32 SHA-256 bytes as base64. */
export function mediaUploadChecksum(digest: string): string | null {
  if (!/^[0-9a-f]{64}$/.test(digest)) return null;
  let binary = '';
  for (let offset = 0; offset < digest.length; offset += 2) {
    binary += String.fromCharCode(Number.parseInt(digest.slice(offset, offset + 2), 16));
  }
  return btoa(binary);
}

/** The signed checksum binds the body to the ticket even when a store ignores conditional PUTs. */
export function mediaStagingUploadHeaders(
  ticket: Pick<IMediaTicketRecord, 'type' | 'size' | 'sha256'>,
): IMediaStagingUploadHeaders | null {
  const checksum = mediaUploadChecksum(ticket.sha256);
  if (checksum === null) return null;
  const headers = {
    'content-type': ticket.type,
    'if-none-match': '*',
    'cache-control': 'private, no-store',
    'x-amz-checksum-sha256': checksum,
  };
  // The HTTP client supplies Content-Length rather than setting this forbidden browser header.
  return { headers, signedHeaders: { ...headers, 'content-length': String(ticket.size) } };
}
