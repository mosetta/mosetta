// The address a moved site is offered in the cabinet, made from its own.
import { describe, expect, it } from 'vitest';
import { StartAddress } from '../../../apps/cabinet/tiles/start/startAddress';

describe('the address offered for a moved site', () => {
  it('is its domain without www and the top level', () => {
    expect(StartAddress.fromInput('https://www.fluencypal.com/en/blog')).toBe('fluencypal');
    expect(StartAddress.fromInput('fluencypal.com')).toBe('fluencypal');
    expect(StartAddress.fromInput('blog.acme.co.uk')).toBe('blog-acme-co');
    expect(StartAddress.fromInput('localhost')).toBe('localhost');
    expect(StartAddress.fromInput('')).toBe('');
    expect(StartAddress.fromInput('https://')).toBe('');
    expect(StartAddress.fromInput(`https://${'a'.repeat(40)}.com`)).toHaveLength(32);
  });
});
