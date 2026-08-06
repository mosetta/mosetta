// Custom ssr grain (convention-with-override): the coder brings the RENDERER — here the react
// binding's definer, which is also where another binding would plug in (its own definer over the
// same server engine). The marker export proves THIS file was built instead of the generated one.
import { defineSsrModule } from '@distrojs/react/ssr';

export const X_CUSTOM_SSR = 'X_CUSTOM_SSR';

export default defineSsrModule();
