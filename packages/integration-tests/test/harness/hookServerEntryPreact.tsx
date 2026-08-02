// Preact flavor of the server-env scenario — THE target runtime of the future worker SSR:
// preact-render-to-string is bundled with the harness (aliased react→preact/compat), proving the hook
// renders on preact with zero react-only APIs in the path.
import { renderToString } from 'preact-render-to-string';
import { buildServerScenario } from './hookServer';

export function renderServerScenario(): { html: string; transportCalls: number } {
  const scenario = buildServerScenario();
  const html = renderToString(scenario.element as never);
  return { html, transportCalls: scenario.transportCalls() };
}
