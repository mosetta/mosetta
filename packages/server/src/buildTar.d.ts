// Types for the portable tar module (@distrojs/build — .mjs without declarations): the runner
// only needs the reader — it parses the recompose payload.
declare module '@distrojs/build/tar' {
  export function parseTar(bytes: Uint8Array): { name: string; data: Uint8Array }[];
}
