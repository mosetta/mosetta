// Types for the tar module: this package ships plain JS on purpose (it runs untranspiled in
// isolates and in node), so its types live beside it — a consumer must not have to declare
// them again. They used to be an ambient shim inside @mosetta/server, invisible to everyone else.

export interface ITarEntry {
  name: string;
  data: Uint8Array;
}

export interface IParseTarOptions {
  readonly maxEntries?: number;
  readonly maxTotalBytes?: number;
}

export interface IGunzipOptions {
  readonly maxBytes?: number;
}

export function parseTar(bytes: Uint8Array, options?: IParseTarOptions): ITarEntry[];

// The producers allocate their own buffer — the narrow `ArrayBuffer` parameter keeps the result
// usable everywhere a BodyInit is expected (a plain `Uint8Array` is `ArrayBufferLike` and is not).
export function writeTar(entries: ITarEntry[]): Uint8Array<ArrayBuffer>;

export function gzip(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;

export function gunzip(bytes: Uint8Array, options?: IGunzipOptions): Promise<Uint8Array<ArrayBuffer>>;
