import type { IActiveTelemetryAlert } from '@mosetta/telemetry/management';
import { EditorRequestError } from '../../src/errors';

/** The shell fetches one shared alert snapshot, regardless of the visible row count. */
export class AlertClient {
  constructor(private readonly endpoint: string) {}

  async activeAlerts(signal: AbortSignal): Promise<readonly IActiveTelemetryAlert[]> {
    const reply = await fetch(`${this.endpoint}/alerts/active`, { credentials: 'include', signal });
    if (!reply.ok) throw new EditorRequestError('Failed to read active alerts', reply.status);
    return (await reply.json() as { alerts: readonly IActiveTelemetryAlert[] }).alerts;
  }

  async saveAlert(change: { mutedUntilMs: number }, id: string): Promise<void> {
    const reply = await fetch(`${this.endpoint}/alerts/${encodeURIComponent(id)}`, {
      method: 'PATCH', credentials: 'include', body: JSON.stringify(change), headers: { 'content-type': 'application/json' },
    });
    if (!reply.ok) throw new EditorRequestError('Failed to mute the alert', reply.status);
  }
}
