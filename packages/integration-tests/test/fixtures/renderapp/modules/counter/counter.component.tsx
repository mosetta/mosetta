import { defineComponentModule } from '@mosetta/react';
import { useState } from 'react';

// A block with STATE of its own: a count that grows by a click. On two pages under the same node
// id it is one block — a client-side move keeps it mounted, and the count with it (ADR-0051).
export default defineComponentModule<Record<string, never>>({
  Component() {
    const [count, setCount] = useState(0);
    return (
      <button type="button"
              data-counter={count}
              onClick={() => setCount((n) => n + 1)}>
        count: {count}
      </button>
    );
  },
  defaultSettings() {
    return {};
  },
});
