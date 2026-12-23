import { defineComponentSide, useRoute } from '@mosetta/react';

export default defineComponentSide<{}>({
  Component() {
    const route = useRoute();
    const request = route?.query.i ?? route?.search?.i ?? 'cached';
    return <h1>{'Simple-__MARKER__-' + request}</h1>;
  },
  defaultSettings() {
    return {};
  },
});
