// Dictation written out: the recording goes to the speech model as it came (base64), pauses cut
// first so silence makes no words up; what it heard comes back as one line, with its language.
import { describe, expect, it } from 'vitest';
import { DEFAULT_TRANSCRIPTION_MODEL, WorkersAiTranscriber } from '../../models/src/models';

describe('a recording, written out', () => {
  it('Whisper on Workers AI: the audio as base64, pauses cut; the words in one line, the language it heard', async () => {
    const asked: { model: string; input: Record<string, unknown> }[] = [];
    const ai = {
      run: (model: string, input: unknown) => {
        asked.push({ model, input: input as Record<string, unknown> });
        return Promise.resolve({ text: '  Привет,\n  сделай   заголовок крупнее. ', transcription_info: { language: 'ru', duration: 3.2 } });
      },
    };
    const said = await new WorkersAiTranscriber(ai).transcribe(new Uint8Array([1, 2, 3, 250]).buffer);
    expect(said).toEqual({ text: 'Привет, сделай заголовок крупнее.', language: 'ru' });
    expect(asked).toEqual([{ model: DEFAULT_TRANSCRIPTION_MODEL, input: { audio: btoa(String.fromCharCode(1, 2, 3, 250)), vad_filter: true } }]);
    expect(await new WorkersAiTranscriber({ run: () => Promise.resolve({}) }).transcribe(new ArrayBuffer(1))).toEqual({ text: '', language: null });
  });
});
