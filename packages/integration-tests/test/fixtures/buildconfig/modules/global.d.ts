declare module '*.magic' {
  export const NOTE: string;
}
declare module '*.txt' {
  const content: string;
  export default content;
}
