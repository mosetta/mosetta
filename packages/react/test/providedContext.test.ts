import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { ProvidedContext } from '../src/utils/ProvidedContext';
import { ReactBindingError } from '../src/errors';

describe('ProvidedContext', () => {
  it('sets displayName on Provide and delivers provided values including null and undefined', () => {
    const ctx = new ProvidedContext<string | null | undefined>('sample');
    expect(ctx.Provide.displayName).toBe('sample.Context');

    function Reader() {
      const value = ctx.use();
      return createElement('span', null, value === null ? 'null-val' : value === undefined ? 'undef-val' : value);
    }

    expect(renderToStaticMarkup(createElement(ctx.Provide, { value: 'hello' }, createElement(Reader))))
      .toBe('<span>hello</span>');
    expect(renderToStaticMarkup(createElement(ctx.Provide, { value: null }, createElement(Reader))))
      .toBe('<span>null-val</span>');
    expect(renderToStaticMarkup(createElement(ctx.Provide, { value: undefined }, createElement(Reader))))
      .toBe('<span>undef-val</span>');
  });

  it('throws ReactBindingError when read outside a provider and returns null from useOptional', () => {
    const ctx = new ProvidedContext<number>('missingCtx');

    function StrictReader() {
      return createElement('span', null, String(ctx.use()));
    }

    function OptionalReader() {
      const value = ctx.useOptional();
      return createElement('span', null, value === null ? 'absent' : String(value));
    }

    let caught: unknown;
    try {
      renderToStaticMarkup(createElement(StrictReader));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ReactBindingError);
    expect(AppError.isAppError(caught, 'REACT_CONTEXT_MISSING')).toBe(true);
    expect((caught as Error).message).toContain('context "missingCtx" is not provided here');

    expect(renderToStaticMarkup(createElement(OptionalReader))).toBe('<span>absent</span>');
  });
});
