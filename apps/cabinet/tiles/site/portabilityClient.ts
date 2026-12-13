export interface ISiteImportResultJson {
  readonly ok?: boolean;
  readonly targetProjectId: string;
  readonly sourceSubdomain: string;
  readonly contentFilesRestored: number;
  readonly mediaFilesRestored: number;
  readonly appDatabaseRestored: boolean;
}

export type TSiteImportActionResult
  = | { readonly ok: true; readonly summary: ISiteImportResultJson }
    | { readonly ok: false; readonly message: string };

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } } | null;
    if (body?.error?.message) return body.error.message;
  } catch {
    // fallback: non-JSON error body falls through to HTTP status text
  }
  return `The server answered HTTP ${response.status}`;
}

/** Browser HTTP client for exporting and importing `.tar.gz` site archives from the cabinet. */
export class SitePortabilityClient {
  private readonly base: string;

  constructor(subdomain: string) {
    this.base = `/__mosetta__/sites/${encodeURIComponent(subdomain)}`;
  }

  get exportUrl(): string {
    return `${this.base}/site-export`;
  }

  async importArchive(file: File): Promise<TSiteImportActionResult> {
    try {
      const res = await fetch(`${this.base}/site-import`, {
        method: 'POST',
        headers: { 'content-type': 'application/gzip', accept: 'application/json' },
        body: file,
      });
      if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
      const summary = (await res.json()) as ISiteImportResultJson;
      return { ok: true, summary };
    } catch {
      // fallback: surface network failure cleanly in UI
      return { ok: false, message: 'Could not reach the platform to import this archive' };
    }
  }
}
