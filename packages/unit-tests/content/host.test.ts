// A host describes what it keeps for the editor, by name → path: the editor takes only names it
// knows, and only paths on the host itself.
import { describe, expect, it } from 'vitest';
import { HOST_CAPABILITIES, hostCapabilitiesOf } from '../../content/src/host';

describe('the capabilities a host declares', () => {
  it('known names with a path on the host are kept; anything else is dropped', () => {
    expect(hostCapabilitiesOf({
      media: '/__mosetta__/media/upload',
      repositories: '/__mosetta__/repositories',
      secrets: '/admin/secrets',
      assistant: 'https://elsewhere.example/assistant',
      tools: '//elsewhere.example/tools',
      notes: '/__mosetta__/notes',
      icon: '/\\elsewhere.example',
      palettes: 'relative/path',
      transcribe: 42,
      teleport: '/__mosetta__/teleport',
    })).toEqual({ media: '/__mosetta__/media/upload', repositories: '/__mosetta__/repositories', secrets: '/admin/secrets' });
  });

  it('nothing declared, or not an object: nothing offered', () => {
    for (const declared of [undefined, null, 'notes', ['notes'], 7]) expect(hostCapabilitiesOf(declared)).toEqual({});
  });

  it('the names are the protocol\'s, each once', () => {
    expect(new Set(HOST_CAPABILITIES).size).toBe(HOST_CAPABILITIES.length);
    expect(HOST_CAPABILITIES).toContain('secrets');
  });
});
