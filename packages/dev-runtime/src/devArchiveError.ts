import { DevRuntimeError } from './errors';

export class DevArchiveError extends DevRuntimeError {
  constructor(message: string) {
    super({ appErrorType: 'DEV_SITE_ARCHIVE', code: 'DEV_SITE_ARCHIVE', message, exposure: 'public' });
  }
}
