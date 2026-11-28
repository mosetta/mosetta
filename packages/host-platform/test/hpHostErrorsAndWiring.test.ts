import { AppError } from '@mosetta/core';
import { CONTENT_COMMAND_PATH } from '@mosetta/content';
import { describe, expect, it } from 'vitest';
import {
  HostPlatformConfigError,
  HostPlatformError,
  HostPlatformValidationError,
  ProjectPermissionCatalogues,
  signViewGrant,
} from '../src/host-platform';
import { closedTo, parseAllowList, ProjectConfigError } from '../src/host';
import { PlatformConfigError } from '../src/wiring';
import { assertContentSourceForCallback } from '../src/wiring/hostWiringAuthorities';

describe('@mosetta/host-platform: AppError hierarchy & host wiring guards', () => {
  it('subclasses HostPlatformError / AppError for ProjectConfigError and PlatformConfigError', () => {
    const projectErr = new ProjectConfigError('missing providers');
    expect(projectErr).toBeInstanceOf(AppError);
    expect(projectErr).toBeInstanceOf(HostPlatformError);
    expect(projectErr.appErrorType).toBe('PROJECT_CONFIG_ERROR');
    expect(projectErr.status).toBe(500);
    expect(projectErr.exposure).toBe('internal');

    const platformErr = new PlatformConfigError('missing registry');
    expect(platformErr).toBeInstanceOf(AppError);
    expect(platformErr).toBeInstanceOf(HostPlatformError);
    expect(platformErr.appErrorType).toBe('PLATFORM_CONFIG_ERROR');
    expect(platformErr.status).toBe(500);
  });

  it('throws domain AppError subclasses instead of raw Error in addressGate, tokens, and permissions', () => {
    expect(() => parseAllowList('not-an-ip')).toThrow(HostPlatformConfigError);
    const closed = closedTo(new Request('https://site.test/'), 'not-an-ip');
    expect(closed?.status).toBe(500);

    expect(() => new ProjectPermissionCatalogues(fetch, Date.now, -1)).toThrow(HostPlatformValidationError);

    expect(() => signViewGrant(
      { sub: 'u1', via: 'github', login: 'alice' },
      'site.test',
      { previewToken: 'home.d1', override: null, resource: null },
      'secret',
      new Date(),
      60,
    )).toThrow(HostPlatformValidationError);
  });

  it('rejects protected callback paths without verified content source admission', () => {
    expect(() => assertContentSourceForCallback(CONTENT_COMMAND_PATH, undefined)).toThrowError(
      expect.objectContaining({ status: 403 }),
    );
    expect(() => assertContentSourceForCallback('/__mosetta__/tools', undefined)).not.toThrow();
  });
});
