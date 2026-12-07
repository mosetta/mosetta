/** @ui-surface none — cabinet error fallback wrapper without standalone user flows */
import { defineFallbackSide } from '@mosetta/react';
import { useComponent, useError } from '@mosetta/react';

export default defineFallbackSide({
  Component() {
    const { reference: { name, namespace, version } } = useComponent();
    // a fallback is normally rendered WITH an error, but nothing stops it from being rendered as
    // an ordinary block (the editor's palette previews every component the provider ships) — and
    // a fallback that throws on its way to reporting a failure helps nobody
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
