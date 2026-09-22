export interface IArticleListEntry {
  readonly pattern: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly image: string;
  readonly date: string;
}

export interface IArticleListSettings {
  /** articles live under this route prefix */
  readonly prefix: string;
  readonly limit: number;
  /** filled by the server before a render — never edited by hand */
  readonly entries?: readonly IArticleListEntry[];
}
