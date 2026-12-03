/**
 * @doc mosetta mcp
 *
 * `mosetta mcp [--cabinet <origin> | --target <name>] [--api <origin>]` — an installation's MCP
 * server for an assistant that speaks MCP over stdio: Claude Code, Codex, anything that runs a
 * command. The bridge forwards each message to `<api>/mcp` with the token
 * {@link login|mosetta login} keeps, read on every request — no token is copied into the
 * assistant's settings, and signing in again needs no change there. The installation is
 * `platform.mosetta.org` unless `--cabinet` or `targets.<target>` in `.mosetta/publish.json` names another; its
 * Known stage/production APIs have explicit defaults; custom installations use `--api`. Standard output carries JSON-RPC alone;
 * everything else goes to standard error.
 */

/**
 * @howto Connect Claude Code to your sites
 *
 * ```sh
 * mosetta login
 * claude mcp add mosetta -- mosetta mcp
 * ```
 *
 * The assistant then has the installation's tools — your sites, pages, drafts, blocks and code —
 * as the person you signed in as. Another installation: `claude mcp add mosetta-stage -- mosetta
 * mcp --cabinet https://platform.mosetta.dev`.
 */

import readline from 'node:readline';

// `mosetta mcp`: an installation's MCP server (`<api>/mcp`, streamable HTTP) for an assistant that
// speaks MCP over stdio — Claude Code, Codex, anything that runs a command — signed in as the
// person with the CLI's own sign-in (`mosetta login`). No token is copied into the assistant's
// settings: the bridge reads the one the CLI keeps on every request, so signing in again needs no
// change there. One message a line in, each forwarded in order; the answers out, a line each —
// stdout carries JSON-RPC alone, anything else goes to stderr.

/** the answers in a response: one JSON body, or the `data:` lines of an event stream */
export function answersOf(text) {
  const body = text.trim();
  if (!body) return [];
  const parts = body.startsWith('{') || body.startsWith('[')
    ? [body]
    : body.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).filter(Boolean);
  return parts.flatMap((part) => {
    const parsed = JSON.parse(part);
    return Array.isArray(parsed) ? parsed : [parsed];
  });
}

/**
 * Forwards the stdio side to the installation's MCP until stdin ends.
 * `token()` — the bearer as it is now (null: not signed in); `signIn` — how to sign in, said when
 * there is no token.
 * @param {{
 *   api: string,
 *   token: () => string | null | Promise<string | null>,
 *   signIn: string,
 *   input?: NodeJS.ReadableStream,
 *   output?: { write(text: string): unknown },
 *   log?: (line: string) => void,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function bridgeMcp({ api, token, signIn, input = process.stdin, output = process.stdout, log = (line) => process.stderr.write(`${line}\n`), fetchImpl = fetch }) {
  let session = null;
  let protocol = null;
  const send = (message) => output.write(`${JSON.stringify(message)}\n`);
  // a request is answered, whatever went wrong; a notification has nobody to answer
  const fail = (message, words) => {
    if (message.id !== undefined && message.id !== null) send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: words } });
    else log(`mcp: ${words}`);
  };
  const forward = async (message) => {
    const bearer = await token();
    if (!bearer) return fail(message, `not signed in — run: ${signIn}`);
    if (message.method === 'initialize' && typeof message.params?.protocolVersion === 'string') protocol = message.params.protocolVersion;
    const headers = { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (protocol) headers['mcp-protocol-version'] = protocol;
    if (session) headers['mcp-session-id'] = session;
    let res;
    try {
      res = await fetchImpl(`${api}/mcp`, { method: 'POST', redirect: 'manual', headers, body: JSON.stringify(message) });
    } catch (e) {
      return fail(message, `${api} could not be reached: ${e.message}`);
    }
    session = res.headers.get('mcp-session-id') ?? session;
    const text = await res.text();
    if (res.status === 401) return fail(message, `${api} refused the sign-in (it expired, or was revoked) — run: ${signIn}`);
    let answers;
    try {
      answers = answersOf(text);
    } catch {
      return fail(message, `${api} answered ${res.status}, not JSON-RPC: ${text.slice(0, 200)}`);
    }
    if (!answers.length && !res.ok) return fail(message, `${api} answered ${res.status}`);
    for (const answer of answers) send(answer);
  };
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log('mcp: a line that is not JSON — skipped');
      continue;
    }
    chain = chain.then(() => forward(message)).catch((e) => fail(message, `the bridge failed: ${e.message}`));
  }
  await chain;
}

/** Known installation defaults only; custom installations name an API explicitly. */
export const apiOfCabinet = (cabinet) => {
  const origin = new URL(cabinet).origin;
  const known = { 'https://platform.mosetta.org': 'https://api.mosetta.org', 'https://platform.mosetta.dev': 'https://api.mosetta.dev' };
  if (!known[origin]) throw new Error('mcp: name the API explicitly with --api; it is never guessed from a cabinet host');
  return known[origin];
};
