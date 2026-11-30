// The Workers AI adapter: the strings go in the page's order with their roles, the page and the
// author's notes; the answer is a JSON array that models wrap in prose — the parser digs it out,
// takes the input's own shape mirrored back, and refuses anything of the wrong length.
import { describe, expect, it } from 'vitest';
import {
  TranslationCodec,
  WorkersAiTranslator,
} from '../../models/src/models';

describe('WorkersAiTranslator', () => {
  it('asks the model with the strings, their roles and the page context, and reads the array back', async () => {
    const calls: unknown[] = [];
    const ai = {
      run: (model: string, input: unknown) => {
        calls.push({ model, input });
        return Promise.resolve({ response: 'Sure! ["Привет **мир**", "[ссылка](https://x)"]' });
      },
    };
    const out = await new WorkersAiTranslator(ai, 'm').translate(
      [{ text: 'Hello **world**', role: 'heading · text' }, { text: '[link](https://x)' }],
      'en',
      'ru',
      { page: 'A greeting', instructions: 'Keep English examples' },
    );
    expect(out).toEqual(['Привет **мир**', '[ссылка](https://x)']);
    const { model, input } = calls[0] as { model: string; input: { messages: { role: string; content: string }[] } };
    expect(model).toBe('m');
    expect(JSON.parse(input.messages[1].content)).toEqual({
      page: 'A greeting',
      notes: 'Keep English examples',
      strings: [{ role: 'heading · text', text: 'Hello **world**' }, { text: '[link](https://x)' }],
    });
    expect(input.messages[0].content).toContain('English to Russian');
  });

  it('reads the text out of every envelope the binding may answer with, and names an unknown one', () => {
    expect(TranslationCodec.extractText({ response: 'a' })).toBe('a');
    expect(TranslationCodec.extractText({ choices: [{ message: { content: 'b' } }] })).toBe('b');
    expect(TranslationCodec.extractText({ result: { response: 'c' } })).toBe('c');
    expect(() => TranslationCodec.extractText({ weird: 1 })).toThrow('{"weird":1}');
  });

  it('a wrong count or no array is a failure, never a silent mismatch', () => {
    expect(() => TranslationCodec.parseAnswer('["a"]', 2)).toThrow();
    expect(() => TranslationCodec.parseAnswer('no json here', 1)).toThrow();
    expect(TranslationCodec.parseAnswer('```json\n["a", "b"]\n```', 2)).toEqual(['a', 'b']);
    expect(() => TranslationCodec.parseAnswer('[{"role":"x"}]', 1), 'an item without a string').toThrow('{"role":"x"}');
  });

  it('one string comes back in the input\'s own shape — its text is the translation', () => {
    expect(TranslationCodec.parseAnswer('[{"role":"text · text","text":"Hola, mundo"}]', 1)).toEqual(['Hola, mundo']);
    expect(TranslationCodec.parseAnswer('[\n  {\n    "text": "Lorem ipsum"\n  }\n]', 1)).toEqual(['Lorem ipsum']);
    expect(TranslationCodec.parseAnswer('[{"text":"Hola"},"Leer más"]', 2)).toEqual(['Hola', 'Leer más']);
  });
});
