// The address a moved site is offered in the cabinet, made from its own.
import { describe, expect, it } from 'vitest';
import { addressFrom } from '../../../apps/cabinet/tiles/start/startAddress';

describe('the address offered for a moved site', () => {
  it('is its domain without www and the top level', () => {
    expect(addressFrom('https://www.fluencypal.com/en/blog')).toBe('fluencypal');
    expect(addressFrom('fluencypal.com')).toBe('fluencypal');
    expect(addressFrom('blog.acme.co.uk')).toBe('blog-acme-co');
    expect(addressFrom('localhost')).toBe('localhost');
    expect(addressFrom('')).toBe('');
    expect(addressFrom('https://')).toBe('');
    expect(addressFrom(`https://${'a'.repeat(40)}.com`)).toHaveLength(32);
  });
});
