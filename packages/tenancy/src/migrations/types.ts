export interface IMigration {
  readonly name: string;
  readonly sql: string;
}
