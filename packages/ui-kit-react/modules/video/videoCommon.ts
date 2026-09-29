export interface IVideoSettings {
  readonly src: string;
  /** the picture shown before playing */
  readonly poster: string;
  readonly controls: boolean;
  /** starts by itself — browsers allow that only muted, so autoplay mutes */
  readonly autoplay: boolean;
  readonly loop: boolean;
  readonly muted: boolean;
  readonly rounded: boolean;
}
