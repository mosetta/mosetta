// Adding a palette from another site (ADR-0090): what a person types for a publishing site becomes its origin.
import { describe, expect, it } from 'vitest';
import { PaletteServerModel } from '../tiles/content/paletteServerClient';

describe('a publishing site typed in to add its palette', () => {
  it('is a site\'s origin, however it was typed', () => {
    expect(PaletteServerModel.originOfTyped('assistant.example.com')).toBe('https://assistant.example.com');
    expect(PaletteServerModel.originOfTyped(' https://assistant.example.com/some/page?x=1 ')).toBe('https://assistant.example.com');
    expect(PaletteServerModel.originOfTyped('http://localhost:3941')).toBe('http://localhost:3941');
    expect(PaletteServerModel.originOfTyped('')).toBeNull();
    expect(PaletteServerModel.originOfTyped('javascript:alert(1)')).toBeNull();
    expect(PaletteServerModel.originOfTyped('ftp://files.example.com')).toBeNull();
  });
});
