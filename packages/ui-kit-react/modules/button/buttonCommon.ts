export interface IButtonSettings {
  readonly text: string;
  /** navigation is the ONLY behavior in v0 — no events/bindings */
  readonly href: string;
  readonly variant: 'default' | 'secondary' | 'destructive' | 'outline' | 'ghost' | 'link';
  readonly size: 'default' | 'sm' | 'lg';
}
