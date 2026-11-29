import { AppError } from '@mosetta/core';

export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export type TDeviceStatus = 'pending' | 'approved' | 'denied';
export type TDevicePoll = TDeviceStatus | 'slow_down';

/** Only hashes select a device. The approved code remains private until one atomic poll. */
export interface IIdentityDevice {
  readonly hash: string;
  readonly userHash: string;
  readonly stateHash: string;
  readonly clientId: string;
  readonly challenge: string;
  readonly authorizationNonce: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly interval: number;
  readonly nextPollAt: number;
  readonly status: TDeviceStatus;
  readonly code: string | null;
  readonly consumedAt: number | null;
}

export interface IIdentityDevices {
  /** Per trusted client address, bounded verification attempts in a fixed one-minute window. */
  permitVerification(keyHash: string, now: number): Promise<boolean>;
  create(device: IIdentityDevice): Promise<void>;
  byState(hash: string, now: number): Promise<IIdentityDevice | null>;
  byUser(hash: string, now: number): Promise<IIdentityDevice | null>;
  /** Pending -> approved/denied once, selected by the Root-owned random callback state. */
  complete(stateHash: string, code: string | null, now: number): Promise<boolean>;
  /** Atomically enforces cadence and consumes an approved/denied outcome before any token mint. */
  poll(hash: string, clientId: string, challenge: string, now: number): Promise<{ device: IIdentityDevice; result: TDevicePoll } | null>;
}

export type TDeviceError = 'authorization_pending' | 'slow_down' | 'access_denied' | 'expired_token' | 'invalid_grant';
export class IdentityDeviceError extends AppError {
  constructor(readonly code: TDeviceError) {
    super({ appErrorType: `IDENTITY_DEVICE_${code.toUpperCase()}`, message: code, status: 400, exposure: 'public' });
  }
}
