import { defineComponentSide, useRoute } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { catalogToken } from './perfCatalogCommon';

export default defineComponentSide<{}>({
  Component() {
    const route = useRoute();
    const requested = Number(route?.query.i ?? route?.search?.i);
    const i = Number.isSafeInteger(requested) && requested >= 0 ? requested : 0;
    const result = useServerAction({
      token: catalogToken,
      input: { i },
      start: EServerActionStart.START_FROM_SERVER,
      allowInPreview: true,
    });
    if (result.isError()) {
      const limited = result.serverError.code === 'RATE_LIMITED' || result.serverError.status === 429;
      return <p data-catalog-error={limited ? 'quota' : 'other'}>Catalog unavailable</p>;
    }
    if (!result.isSuccess()) return <p>Loading catalog</p>;
    const { products } = result.serverData;
    return (
      <section data-request={i}>
        <h1>{products[0]?.catalog}</h1>
        <ul>{products.map((p) => (
          <li key={p.id}
              data-product={p.id}>{p.name} · {p.price} cents · {p.stock} available · {p.sold} sold</li>
        ))}</ul>
      </section>
    );
  },
  defaultSettings() {
    return {};
  },
});
