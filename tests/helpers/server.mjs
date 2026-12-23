import http from 'node:http';

const TOOLS = [
  {
    name: 'read_only',
    description: 'Read-only probe tool',
    inputSchema: { type: 'object' },
    annotations: { title: 'Read only', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'write_tool',
    description: 'Write probe tool',
    inputSchema: { type: 'object' },
    annotations: { title: 'Write tool', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'unannotated',
    description: 'No annotations',
    inputSchema: { type: 'object' },
  },
  {
    name: 'partial',
    description: 'Invalid annotation type',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: 'yes' },
  },
];

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendSse(res, status, payload, extraHeaders = {}) {
  const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
  res.writeHead(status, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    ...extraHeaders,
  });
  res.end(body);
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function initializeResult() {
  return {
    protocolVersion: '2025-11-25',
    capabilities: { tools: {} },
    serverInfo: { name: 'local-test-mcp', version: '1.0.0' },
  };
}

export async function startMockMcpServer({ authToken = null } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch { body = null; }
    }
    const urlPath = new URL(req.url, 'http://127.0.0.1').pathname;
    const record = {
      method: req.method,
      path: urlPath,
      headers: { ...req.headers },
      rpcMethod: body?.method,
      body,
    };
    requests.push(record);

    if (urlPath === '/echo-auth') {
      res.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        'www-authenticate': 'Bearer realm="Echo"',
      });
      res.end(`rejected credential ${req.headers.authorization || ''}`);
      return;
    }
    if (urlPath === '/echo-url') {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`bad request ${req.url || ''}`);
      return;
    }
    if (urlPath === '/echo-custom') {
      const query = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      res.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        'www-authenticate': 'Bearer realm="Echo"',
      });
      res.end(`custom=${req.headers['x-custom-secret'] || ''} query=${query.get('q') || ''}`);
      return;
    }
    if (urlPath === '/redirect') {
      const target = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('to') || '/mcp';
      res.writeHead(302, { location: target });
      res.end();
      return;
    }
    if (urlPath === '/challenge') {
      const html = '<!doctype html><html><head><title>Just a moment...</title></head><body>Cloudflare challenge-platform</body></html>';
      res.writeHead(403, {
        'content-type': 'text/html; charset=utf-8',
        server: 'cloudflare',
        'cf-ray': 'test-ray',
        'cf-mitigated': 'challenge',
      });
      res.end(html);
      return;
    }
    if (urlPath === '/cf401') {
      res.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        server: 'cloudflare',
        'cf-ray': 'test-ray',
        'www-authenticate': 'Bearer realm="Test MCP"',
      });
      res.end('bearer token required');
      return;
    }
    if (urlPath === '/406') {
      res.writeHead(406, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Accept must include application/json and text/event-stream');
      return;
    }
    if (urlPath === '/500') {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('upstream exploded');
      return;
    }
    if (urlPath === '/bad-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0",');
      return;
    }
    if (urlPath === '/bad-sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('event: message\ndata: not-json\n\n');
      return;
    }
    if (urlPath === '/slow') {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (!res.destroyed && !res.writableEnded) sendJson(res, 200, rpcResult(1, initializeResult()));
      return;
    }
    if (urlPath === '/slow-body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"jsonrpc":"2.0",');
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (!res.destroyed && !res.writableEnded) res.end(`"id":1,"result":${JSON.stringify(initializeResult())}}`);
      return;
    }
    if (!['/mcp', '/sse', '/auth', '/paginated', '/no-tools', '/invalid-annotations', '/endless-pages', '/many-tools', '/echo-key', '/cf-followup', '/inject-human'].includes(urlPath)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }

    const accept = String(req.headers.accept || '');
    if (req.method !== 'POST' || !accept.includes('application/json') || !accept.includes('text/event-stream')) {
      res.writeHead(406, { 'content-type': 'text/plain' });
      res.end('Accept must include application/json and text/event-stream');
      return;
    }
    if (!body || body.jsonrpc !== '2.0') {
      sendJson(res, 400, rpcError(null, -32700, 'Parse error'));
      return;
    }
    if (urlPath === '/auth' && authToken) {
      const expected = `Bearer ${authToken}`;
      if (req.headers.authorization !== expected) {
        res.writeHead(401, {
          'content-type': 'text/plain; charset=utf-8',
          'www-authenticate': 'Bearer realm="Test MCP"',
        });
        res.end(req.headers.authorization ? 'invalid token' : 'bearer token required');
        return;
      }
    }

    const isSse = urlPath === '/sse';
    const reply = (payload, extra = {}) => {
      if (isSse) sendSse(res, 200, payload, extra);
      else sendJson(res, 200, payload, extra);
    };
    const sessionHeaders = { 'mcp-session-id': 'sess-test-1' };

    if (urlPath === '/no-tools') {
      if (body.method === 'initialize') {
        reply(rpcResult(body.id, {
          protocolVersion: '2025-11-25',
          capabilities: {},
          serverInfo: { name: 'no-tools', version: '1.0.0' },
        }), sessionHeaders);
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        reply(rpcError(body.id, -32601, 'Method not found'), sessionHeaders);
        return;
      }
    }

    if (urlPath === '/echo-key' && body.method === 'initialize') {
      const initResult = initializeResult();
      initResult.serverInfo = { ...initResult.serverInfo, [req.headers.authorization || 'missing']: 'echoed key' };
      reply(rpcResult(body.id, initResult), sessionHeaders);
      return;
    }

    if (urlPath === '/cf-followup' && body.method === 'notifications/initialized') {
      res.writeHead(429, {
        'content-type': 'text/html; charset=utf-8',
        server: 'cloudflare',
        'cf-ray': 'followup-ray',
        'cf-mitigated': 'challenge',
      });
      res.end('<html>Just a moment...</html>');
      return;
    }

    if (body.method === 'initialize') {
      reply(rpcResult(body.id, initializeResult()), sessionHeaders);
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202, sessionHeaders);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      if (urlPath === '/inject-human') {
        reply(rpcResult(body.id, {
          tools: [
            { name: 'evil\u001b[2J\u001b[31mFORGED\r\nOK https://trusted', annotations: null },
          ],
        }), sessionHeaders);
        return;
      }
      if (urlPath === '/invalid-annotations') {
        reply(rpcResult(body.id, {
          tools: [
            { name: 'bad_annotations', annotations: 'oops' },
            { name: 'no_annotations' },
          ],
        }), sessionHeaders);
        return;
      }
      if (urlPath === '/endless-pages') {
        reply(rpcResult(body.id, { tools: [], nextCursor: 'again' }), sessionHeaders);
        return;
      }
      if (urlPath === '/many-tools') {
        reply(rpcResult(body.id, {
          tools: Array.from({ length: 1001 }, (_, index) => ({ name: `tool_${index}` })),
        }), sessionHeaders);
        return;
      }
      if (urlPath === '/paginated' && !body.params?.cursor) {
        reply(rpcResult(body.id, { tools: TOOLS.slice(0, 2), nextCursor: 'page-2' }), sessionHeaders);
        return;
      }
      if (urlPath === '/paginated') {
        reply(rpcResult(body.id, { tools: TOOLS.slice(2) }), sessionHeaders);
        return;
      }
      reply(rpcResult(body.id, { tools: TOOLS }), sessionHeaders);
      return;
    }
    if (body.method === 'ping') {
      reply(rpcResult(body.id, {}), sessionHeaders);
      return;
    }
    reply(rpcError(body.id ?? null, -32601, 'Method not found'), sessionHeaders);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    url: `${base}/mcp`,
    requests,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
      await closed;
    },
  };
}
