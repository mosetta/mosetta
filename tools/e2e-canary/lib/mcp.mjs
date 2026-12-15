export function createMcpClient(apiOrigin, accessToken, fetchImpl = fetch) {
  let requestId = 1;
  let sessionId = null;

  async function rpc(method, params = {}) {
    const response = await fetchImpl(`${apiOrigin}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId++, method, params }),
      redirect: 'manual',
      signal: AbortSignal.timeout(35_000),
    });
    sessionId = response.headers.get('mcp-session-id') ?? sessionId;
    const text = (await response.text()).trim();
    if (response.status !== 200) {
      const operation = method === 'tools/call' ? params.name : method;
      const trace = response.headers.get('x-mosetta-trace-id');
      const error = new Error(`MCP ${operation} HTTP ${response.status}${trace ? ` (trace ${trace})` : ''}: ${text.slice(0, 260)}`);
      error.status = response.status;
      throw error;
    }
    const dataLine = text.split('\n').filter((line) => line.startsWith('data:')).pop();
    try {
      return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
    } catch (error) {
      throw new Error(`MCP ${method} returned invalid JSON`, { cause: error });
    }
  }

  async function callTool(name, args = {}, { allowError = false } = {}) {
    const res = await rpc('tools/call', { name, arguments: args });
    if (res.error) {
      if (allowError) return { isError: true, errorText: res.error.message ?? JSON.stringify(res.error) };
      throw new Error(`MCP ${name} RPC error: ${res.error.message ?? JSON.stringify(res.error)}`);
    }
    const contentText = (res.result?.content ?? []).map((item) => item.text ?? '').join('\n');
    if (res.result?.isError) {
      if (allowError) return { isError: true, errorText: contentText };
      throw new Error(`MCP ${name} returned isError: ${contentText.slice(0, 300)}`);
    }
    try { return JSON.parse(contentText); } catch { return { text: contentText }; }
  }

  return { rpc, callTool };
}
