import type { ISqlDatabase } from '@mosetta/sqlite-http';
import { mutableObjectResponse, SqlMutableObjects } from '@mosetta/sqlite-http/mutableObjects';
import { S3BackupBucketClient } from './s3BucketClient';
import type { IS3BackupEndpointConfig, IS3SiteFile } from './s3BucketClient';

/** The standalone backup CLI has no VPS loopback. Use the same primary SQL object store directly. */
export class SqlSiteArchiveBucket extends S3BackupBucketClient {
  private readonly objects: SqlMutableObjects;

  constructor(config: IS3BackupEndpointConfig, db: ISqlDatabase, private readonly projectsBucket: string) {
    super(config);
    this.objects = new SqlMutableObjects(db);
  }

  private isManifest(bucket: string, key: string): boolean {
    return bucket === this.projectsBucket && /^projects\/[^/]+\/manifest\.json$/.test(key);
  }

  protected override async readObject(bucket: string, key: string, ifMatch?: string): Promise<Response> {
    if (!this.isManifest(bucket, key)) return super.readObject(bucket, key, ifMatch);
    const object = await this.objects.read(bucket, key, () => super.readObject(bucket, key));
    const request = new Request(this.endpoint, { headers: ifMatch ? { 'If-Match': ifMatch } : undefined });
    return mutableObjectResponse(object, request);
  }

  protected override async createSiteFile(file: IS3SiteFile): Promise<Response> {
    if (!this.isManifest(file.bucket, file.key)) return super.createSiteFile(file);
    return this.writeManifest(file, null);
  }

  protected override async updateSiteFile(file: IS3SiteFile, expectedEtag: string): Promise<Response> {
    if (!this.isManifest(file.bucket, file.key)) return super.updateSiteFile(file, expectedEtag);
    return this.writeManifest(file, expectedEtag);
  }

  private async writeManifest(file: IS3SiteFile, expectedEtag: string | null): Promise<Response> {
    const { bucket, key, bytes, cacheControl, contentType } = file;
    const written = await this.objects.write(bucket, key, {
      body: new Uint8Array(bytes),
      ifMatch: expectedEtag ? `"${expectedEtag.replace(/^"|"$/g, '')}"` : null,
      ifNoneMatch: expectedEtag ? null : '*',
      contentType: contentType ?? null,
      cacheControl: cacheControl ?? 'no-cache',
    }, () => super.readObject(bucket, key));
    return written?.etag ? new Response(null, { headers: { etag: written.etag } }) : new Response(null, { status: 412 });
  }
}
