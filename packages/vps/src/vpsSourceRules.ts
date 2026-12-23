import { personalPlatformConfigOf } from '@mosetta/host-platform/wiring';

type TConfig = ReturnType<typeof personalPlatformConfigOf>;

/** Retain only static source rules on this VPS. Every policy, live pin check
 * and database binding still belongs to the current invocation. */
export class VpsSourceRules {
  private origin?: { readonly template: string; readonly rules: NonNullable<TConfig['originRules']> };

  config(...args: Parameters<typeof personalPlatformConfigOf>): TConfig {
    const [env, database] = args;
    const template = env.ROOT_SOURCE_MODE === 'origin' && env.PLATFORM_PROVIDERS;
    if (template && this.origin?.template === template) {
      return { compiled: undefined, originRules: this.origin.rules, database };
    }
    this.origin = undefined;
    const config = personalPlatformConfigOf(env, database);
    if (template && config.originRules) {
      const rules = Object.freeze(config.originRules.map(rule => Object.freeze(rule)));
      this.origin = { template, rules };
      return { ...config, originRules: rules };
    }
    return config;
  }
}
