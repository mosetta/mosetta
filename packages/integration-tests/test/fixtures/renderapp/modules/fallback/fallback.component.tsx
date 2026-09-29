import { defineFallbackModule } from '@mosetta/react';
import { useComponent, useError } from '@mosetta/react';

export default defineFallbackModule({
  Component() {
    const { reference: { name, namespace, version } } = useComponent();
    const error = useError();

    return (
      <div>
        <div>
          fallback for {namespace}/{name}/{version}
        </div>
        <div>error {error?.message ?? '—'}</div>
        <pre>{error?.stack ?? ''}</pre>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
