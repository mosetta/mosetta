// React flavor of the server-env scenario: react-dom/server is bundled WITH the harness (hooks need
// the renderer and the component tree to share one react instance).
import { renderToString } from 'react-dom/server';
import { buildServerScenario } from './hookServer';

export function renderServerScenario(): { html: string; transportCalls: number } {
  const scenario = buildServerScenario();
  const html = renderToString(scenario.element);
  return { html, transportCalls: scenario.transportCalls() };
}
