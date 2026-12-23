import { channel } from 'node:diagnostics_channel';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';

const failures = channel('mosetta.vps.failure');
type TPhase = 'beforeIdentity' | 'beforeCaller' | 'callerFailed' | 'afterCaller';

class ObservedAccess extends IdentityHostAccess {
  profile?: VpsFailureProfile;

  override async caller(): ReturnType<IdentityHostAccess['caller']> {
    try {
      const caller = await super.caller();
      if (this.profile) this.profile.phase = 'afterCaller';
      return caller;
    } catch (error) {
      if (this.profile) this.profile.phase = 'callerFailed';
      throw error;
    }
  }
}

/** Request-local landmarks only. A successful caller lookup does not imply authorization. */
export class VpsFailureProfile {
  phase: TPhase = 'beforeIdentity';

  static forRequest(method: string): VpsFailureProfile | undefined {
    if (!failures.hasSubscribers) return undefined;
    return new VpsFailureProfile(method === 'POST' ? 'post' : method === 'GET' ? 'get' : 'other');
  }

  private constructor(private readonly verb: 'post' | 'get' | 'other') {}

  identity(...args: ConstructorParameters<typeof IdentityHostAccess>): IdentityHostAccess {
    this.phase = 'beforeCaller';
    const access = new ObservedAccess(...args);
    access.profile = this;
    return access;
  }

  finish(response: Response): void {
    if (response.status === 503 && failures.hasSubscribers) failures.publish(this.verb + '.' + this.phase);
  }
}
