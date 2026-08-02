import { Component, ErrorInfo } from 'react';
import { IWithChildren } from '../commonModels';
import { IWithError, ProvideError } from '@distrojs/react/context';
import { usePage } from '@distrojs/react/context';
import { IFallbackModule } from '../definers';
import { useDi } from '@distrojs/react/di';
import { MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';

function FallbackRenderer({ error }: { error: Error }) {
  const page = usePage();
  const holder = useDi(MODULES_HOLDER_TOKEN);

  // Read the fallback via the holder directly (NOT useModule, which throws) so a fallback that is
  // itself missing/failed cannot crash the app — we degrade to a minimal inline message instead.
  const fallbackRef = page && page.fallback;
  const fb = fallbackRef ? holder.getModule(fallbackRef) : undefined;
  const fallbackModule = fb && !fb.error ? (fb.module as IFallbackModule<unknown> | undefined) : undefined;

  if (!fallbackModule || !fallbackModule.Component) {
    return <div data-distrojs-error="">{String((error && error.message) || error)}</div>;
  }

  const Fallback = fallbackModule.Component;

  return (
    <ProvideError error={error}>
      <Fallback />
    </ProvideError>
  );
}

export class ComponentErrorHandler extends Component<IWithChildren, IWithError> {
  constructor(props: IWithChildren) {
    super(props);

    this.state = {
      error: undefined!,
    };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    // TODO: log error here
  }

  render() {
    if (this.state.error) {
      return <FallbackRenderer error={this.state.error} />;
    }

    return <>{this.props.children}</>;
  }
}
