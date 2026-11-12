// Adding a palette from another site (ADR-0090): what a person types for a publishing site becomes its origin.
import { describe, expect, it } from 'vitest';
import { originOfTyped } from '../../editor/tiles/content/paletteServer';

describe('a publishing site typed in to add its palette', () => {
  it('is a site\'s origin, however it was typed', () => {
    expect(originOfTyped('assistant.example.com')).toBe('https://assistant.example.com');
    expect(originOfTyped(' https://assistant.example.com/some/page?x=1 ')).toBe('https://assistant.example.com');
    expect(originOfTyped('http://localhost:3941')).toBe('http://localhost:3941');
    expect(originOfTyped('')).toBeNull();
    expect(originOfTyped('javascript:alert(1)')).toBeNull();
    expect(originOfTyped('ftp://files.example.com')).toBeNull();
  });
});
