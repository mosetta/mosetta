import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import { PlatformControlFailure, SiteIconCommandError } from '../src/authorities';
import { HostPlatformError } from '../src/errors';
import { ApiConfigError, RegistrySchemaNotReady, StoreTemplateError } from '../src/platform';

describe('host-platform Part 2 domain error hierarchy', () => {
  it('migrated domain errors extend HostPlatformError and AppError while preserving status and code', () => {
    const apiConfig = new ApiConfigError('bad target');
    expect(apiConfig).toBeInstanceOf(HostPlatformError);
    expect(apiConfig).toBeInstanceOf(AppError);
    expect(apiConfig.status).toBe(500);
    expect(apiConfig.message).toBe('bad target');

    const storeTemplate = new StoreTemplateError('missing content store');
    expect(storeTemplate).toBeInstanceOf(HostPlatformError);
    expect(storeTemplate).toBeInstanceOf(AppError);
    expect(storeTemplate.status).toBe(500);

    const schemaNotReady = new RegistrySchemaNotReady();
    expect(schemaNotReady).toBeInstanceOf(HostPlatformError);
    expect(schemaNotReady).toBeInstanceOf(AppError);
    expect(schemaNotReady.status).toBe(503);
    expect(schemaNotReady.retryable).toBe(true);

    const controlFailure = new PlatformControlFailure('BUSY', 409);
    expect(controlFailure).toBeInstanceOf(HostPlatformError);
    expect(controlFailure).toBeInstanceOf(AppError);
    expect(controlFailure.code).toBe('BUSY');
    expect(controlFailure.status).toBe(409);

    const iconError = new SiteIconCommandError('BAD_PICTURE', 400);
    expect(iconError).toBeInstanceOf(HostPlatformError);
    expect(iconError).toBeInstanceOf(AppError);
    expect(iconError.code).toBe('BAD_PICTURE');
    expect(iconError.status).toBe(400);
  });
});
