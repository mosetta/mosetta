import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import {
  CODE_GRANT,
  ExternalServiceUnavailableError,
  MEDIA_GRANT,
  PREVIEWS_GRANT,
  ServiceError,
  ServiceProtocolCodec,
  ServiceProtocolError,
} from '../src/protocolEntry';

describe('@mosetta/services portable package (zero Cloudflare)', () => {
  it('parses server-action paths, validates grants, and filters listings without Cloudflare runtime', async () => {
    const parsed = ServiceProtocolCodec.actionOfPath('/api/server-action/_ns_assistant_t_server_n_assistant_v_0_0_7/turn');
    expect(parsed).toEqual({
      fullId: '_ns_assistant_t_server_n_assistant_v_0_0_7',
      brand: 'assistant',
      tile: 'assistant',
      action: 'turn',
    });
    expect(ServiceProtocolCodec.actionOfPath('/not-an-action')).toBeNull();

    const grant = ServiceProtocolCodec.grantOf(['mosetta-editor/content', PREVIEWS_GRANT, MEDIA_GRANT, CODE_GRANT, 'mosetta-editor/content']);
    expect(grant).toEqual(['mosetta-editor/content', PREVIEWS_GRANT, MEDIA_GRANT, CODE_GRANT]);
    expect(ServiceProtocolCodec.grantOf(['../bad'])).toBeNull();

    expect(ServiceProtocolCodec.grantAllows(grant!, 'mosetta-editor', 'content')).toBe(true);
    expect(ServiceProtocolCodec.grantAllows(grant!, 'mosetta-editor', 'memory')).toBe(false);
    expect(ServiceProtocolCodec.grantAllows(['mosetta-editor'], 'mosetta-editor', 'memory')).toBe(true);

    const filtered = await ServiceProtocolCodec.grantedListing(
      Response.json({
        modules: [
          { module: '_ns_mosetta-editor_t_server_n_content_v_0_0_1' },
          { module: '_ns_mosetta-editor_t_server_n_memory_v_0_0_1' },
        ],
      }),
      ['mosetta-editor/content'],
    );
    expect(await filtered.json()).toEqual({
      modules: [{ module: '_ns_mosetta-editor_t_server_n_content_v_0_0_1' }],
    });
  });

  it('exports AppError-derived ServiceError hierarchy with stable cross-version tags', () => {
    const unavailable = new ExternalServiceUnavailableError();
    expect(unavailable).toBeInstanceOf(AppError);
    expect(unavailable).toBeInstanceOf(ServiceError);
    expect(unavailable.appErrorType).toBe('PRIVATE_SERVICE_UNAVAILABLE');
    expect(unavailable.status).toBe(501);
    expect(unavailable.exposure).toBe('public');
    expect(unavailable.message).toBe('Human service calls require a trusted same-installation publisher.');
    expect(AppError.isAppError(unavailable, 'PRIVATE_SERVICE_UNAVAILABLE')).toBe(true);

    const protocolErr = new ServiceProtocolError({
      appErrorType: 'SERVICE_MANAGEMENT_UNAVAILABLE',
      message: 'adapter missing',
      status: 501,
    });
    expect(protocolErr).toBeInstanceOf(ServiceError);
    expect(protocolErr.exposure).toBe('internal');
    expect(AppError.isAppError(protocolErr, 'SERVICE_MANAGEMENT_UNAVAILABLE')).toBe(true);

    const defaultErr = new ServiceProtocolError({ message: 'generic failure' });
    expect(defaultErr.appErrorType).toBe('SERVICE_PROTOCOL_ERROR');
    expect(defaultErr.status).toBe(500);
    expect(defaultErr.exposure).toBe('internal');
  });
});
