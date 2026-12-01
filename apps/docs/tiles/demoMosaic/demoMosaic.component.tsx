/**
 * @doc Demo decentralized multi-host mosaic tile
 *
 * Interactive visualizer showing how `<MosaicProvider tileHosts={[...]} />` composes tiles from
 * independent static CDNs on a single page with exact per-node version pinning (`v1` and `v2`
 * coexisting side by side without regenerating import maps).
 */

import { useState } from 'react';
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import '@mosetta/ui/base.css';
import './demoMosaic.styles.css';
import { DEMO_MOSAIC_DEFAULTS } from './demoMosaicCommon';
import type { IDemoMosaicSettings } from './demoMosaicCommon';

export default defineComponentSide<IDemoMosaicSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<IDemoMosaicSettings>();
    const [billingVersion, setBillingVersion] = useState<'1_0_0' | '2_1_0'>('1_0_0');

    const hostA = s.hostAUrl || DEMO_MOSAIC_DEFAULTS.hostAUrl;
    const hostB = s.hostBUrl || DEMO_MOSAIC_DEFAULTS.hostBUrl;
    const showRefs = s.showReferences !== false;
    const toggleVersion = (): void => setBillingVersion((prev) => (prev === '1_0_0' ? '2_1_0' : '1_0_0'));

    return (
      <div {...styler.part('root')}
           className="dui-root docs-demo-mosaic">
        <div className="docs-demo-mosaic__head">
          <h4 className="docs-demo-mosaic__title">{s.title || DEMO_MOSAIC_DEFAULTS.title}</h4>
          <button type="button"
                  className="docs-demo-mosaic__toggle"
                  onClick={toggleVersion}>
            Switch Billing tile → v{billingVersion === '1_0_0' ? '2.1.0' : '1.0.0'}
          </button>
        </div>

        <div className="docs-demo-mosaic__grid">
          <div className="docs-demo-mosaic__tile docs-demo-mosaic__tile--a">
            <span className="docs-demo-mosaic__origin">Host A · {hostA}</span>
            <div className="docs-demo-mosaic__name">
              <span>acme-ui / heroBanner</span>
              <span className="docs-demo-mosaic__ver">v1.4.0</span>
            </div>
            {showRefs ? (
              <p className="docs-demo-mosaic__ref">_ns_acme-ui_t_component_n_heroBanner_v_1_4_0</p>
            ) : null}
            <p className="docs-demo-mosaic__note">
              Pinned independently — stays untouched while other palettes ship updates.
            </p>
          </div>

          <div className="docs-demo-mosaic__tile docs-demo-mosaic__tile--b">
            <span className="docs-demo-mosaic__origin">Host B · {hostB}</span>
            <div className="docs-demo-mosaic__name">
              <span>billing / pricingTable</span>
              <span className="docs-demo-mosaic__ver">v{billingVersion.replaceAll('_', '.')}</span>
            </div>
            {showRefs ? (
              <p className="docs-demo-mosaic__ref">{`_ns_billing_t_component_n_pricingTable_v_${billingVersion}`}</p>
            ) : null}
            <p className="docs-demo-mosaic__note">
              {billingVersion === '2_1_0'
                ? 'Upgraded to v2.1.0 on this node only — older pages stay pinned on v1.0.0 safely.'
                : 'Resolved directly from Host B via passive factory formula URL — zero import map.'}
            </p>
          </div>
        </div>
      </div>
    );
  },
  bindable: { title: 'text' },
  defaultSettings() {
    return DEMO_MOSAIC_DEFAULTS;
  },
});
