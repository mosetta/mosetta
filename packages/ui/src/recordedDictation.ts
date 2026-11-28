import { Errors } from '@mosetta/core';
import { Dictation } from './dictationCore';
import type { IDictationController, IDictationState, IDictationWords, TTranscribe } from './dictationCore';

export interface IMediaTrackLike {
  stop(): void;
}

export interface IMediaStreamLike {
  getTracks(): readonly IMediaTrackLike[];
}

export interface IMediaRecorderLike {
  readonly state: string;
  readonly mimeType: string;
  readonly stream: IMediaStreamLike;
  ondataavailable: ((event: { readonly data: Blob }) => void) | null;
  onstop: (() => void) | null;
  start(): void;
  stop(): void;
}

export interface IMediaDevicesLike {
  getUserMedia(constraints: { readonly audio: true }): Promise<IMediaStreamLike>;
}

export interface IRecordedDictationDeps {
  readonly transcribe: TTranscribe | null;
  readonly onText: (text: string) => void;
  readonly currentText: () => string;
  readonly words: IDictationWords;
  readonly mediaDevices: IMediaDevicesLike | null;
  readonly createRecorder: ((stream: IMediaStreamLike, mimeType?: string) => IMediaRecorderLike) | null;
  readonly isTypeSupported?: (mimeType: string) => boolean;
  readonly setIntervalImpl?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearIntervalImpl?: (handle: ReturnType<typeof setInterval>) => void;
  readonly maxSeconds?: number;
}

const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'] as const;

function pickRecordingMimeType(isSupported?: (mimeType: string) => boolean): string | undefined {
  if (!isSupported) return undefined;
  return MIME_CANDIDATES.find((candidate) => isSupported(candidate));
}

/**
 * Recorded-audio dictation controller: captures microphone audio via MediaRecorder, enforces a
 * maximum duration, then posts the audio blob to the host's transcriber.
 */
export class RecordedDictationController implements IDictationController {
  private readonly listeners = new Set<() => void>();

  private readonly setIntervalImpl: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;

  private readonly clearIntervalImpl: (handle: ReturnType<typeof setInterval>) => void;

  private readonly maxSeconds: number;

  private recorder: IMediaRecorderLike | null = null;

  private tickHandle: ReturnType<typeof setInterval> | null = null;

  private activeRun: Promise<string> | null = null;

  private runCancelled = false;

  private state: IDictationState;

  constructor(private readonly deps: IRecordedDictationDeps) {
    this.setIntervalImpl = deps.setIntervalImpl ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalImpl = deps.clearIntervalImpl ?? ((handle) => clearInterval(handle));
    this.maxSeconds = deps.maxSeconds ?? Dictation.RECORDING_SECONDS_MAX;
    this.state = {
      supported: Boolean(deps.transcribe && deps.mediaDevices && deps.createRecorder),
      listening: false,
      busy: false,
      seconds: 0,
      lang: null,
      langs: [],
      problem: null,
    };
  }

  snapshot(): IDictationState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  toggle(): void {
    if (this.recorder) void this.finish();
    else if (!this.activeRun) this.start();
  }

  finish(): Promise<string> {
    const running = this.recorder;
    if (running && running.state !== 'inactive') running.stop();
    return this.activeRun ?? Promise.resolve(this.deps.currentText());
  }

  nextLang(): void {
    // Host transcription detects language automatically; switching languages is a no-op.
  }

  dispose(): void {
    this.stopClock();
    const running = this.recorder;
    if (!running) return;
    this.runCancelled = true;
    running.ondataavailable = null;
    if (running.state !== 'inactive') running.stop();
    for (const track of running.stream.getTracks()) track.stop();
    this.recorder = null;
  }

  private patchState(patch: Partial<IDictationState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private startClock(): void {
    this.stopClock();
    this.tickHandle = this.setIntervalImpl(() => {
      const nextSeconds = this.state.seconds + 1;
      this.patchState({ seconds: nextSeconds });
      if (nextSeconds >= this.maxSeconds) void this.finish();
    }, 1000);
  }

  private stopClock(): void {
    if (this.tickHandle !== null) {
      this.clearIntervalImpl(this.tickHandle);
      this.tickHandle = null;
    }
  }

  private start(): void {
    if (this.activeRun || !this.deps.mediaDevices || !this.deps.createRecorder) return;
    this.runCancelled = false;
    this.patchState({ problem: null });
    this.activeRun = this.recordAndTranscribe().finally(() => {
      this.activeRun = null;
    });
  }

  private async recordAndTranscribe(): Promise<string> {
    const stream = await this.acquireStream();
    if (!stream || !this.deps.createRecorder) return this.deps.currentText();

    const mimeType = pickRecordingMimeType(this.deps.isTypeSupported);
    const heard = this.deps.createRecorder(stream, mimeType);
    const chunks: Blob[] = [];
    let resolveStopped: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => {
      resolveStopped = resolve;
    });
    heard.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    heard.onstop = () => resolveStopped();

    this.recorder = heard;
    heard.start();
    this.patchState({ seconds: 0, listening: true });
    this.startClock();

    await stopped;
    this.stopClock();
    for (const track of stream.getTracks()) track.stop();
    this.recorder = null;
    this.patchState({ listening: false });

    if (this.runCancelled) return this.deps.currentText();
    return this.writeOut(new Blob(chunks, { type: heard.mimeType || mimeType || 'audio/webm' }));
  }

  private async acquireStream(): Promise<IMediaStreamLike | null> {
    if (!this.deps.mediaDevices) return null;
    try {
      return await this.deps.mediaDevices.getUserMedia({ audio: true });
    } catch (caught) {
      const error = Errors.toError(caught);
      const problem = error.name === 'NotAllowedError'
        ? this.deps.words.noMic
        : this.deps.words.micMissing(error.message);
      this.patchState({ problem });
      return null;
    }
  }

  private async writeOut(audio: Blob): Promise<string> {
    if (!audio.size || !this.deps.transcribe) return this.deps.currentText();
    this.patchState({ busy: true });
    try {
      const spoken = (await this.deps.transcribe(audio)).trim();
      const text = Dictation.appendTranscript(this.deps.currentText(), spoken);
      this.deps.onText(text);
      return text;
    } catch (caught) {
      const error = Errors.toError(caught);
      this.patchState({ problem: this.deps.words.notWritten(error.message) });
      return this.deps.currentText();
    } finally {
      this.patchState({ busy: false });
    }
  }
}
