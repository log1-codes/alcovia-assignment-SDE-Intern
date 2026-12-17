'use strict';

// HTTP entry point. Run with: node app.js  (PORT=8080 overrides 8000).

const http = require('node:http');
const { Store, ToolError } = require('./service');
const { TOOLS, TOOL_NAMES, ERROR_CODES } = require('./toolSpecs');

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function errorBody(error) {
  return { ok: false, error: { code: error.code, message: error.message } };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createServer(store) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const route = url.pathname.replace(/\/+$/, '') || '/';

      if (req.method === 'GET') {
        if (route === '/tools') {
          const tools = structuredClone(TOOLS);
          send(res, 200, {
            ok: true,
            tools,
            error_codes: ERROR_CODES,
            data: { tools: structuredClone(TOOLS), error_codes: ERROR_CODES },
          });
        } else if (route === '/health' || route === '/ping') {
          send(res, 200, { ok: true, data: { status: 'ok' } });
        } else {
          send(res, 404, errorBody(new ToolError('not_found', `No endpoint at ${route}`)));
        }
        return;
      }

      if (req.method === 'POST') {
        if (route === '/reset') {
          store.reset();
          send(res, 200, {
            ok: true,
            data: { reset: true, action_log_cleared: true },
          });
          return;
        }
        if (!route.startsWith('/tools/')) {
          send(res, 404, errorBody(new ToolError('not_found', `No endpoint at ${route}`)));
          return;
        }

        const name = decodeURIComponent(route.slice('/tools/'.length));
        if (!TOOL_NAMES.has(name)) {
          send(res, 200, errorBody(new ToolError('not_found', `Unknown tool: ${name}`)));
          return;
        }

        const raw = await readBody(req);
        let body;
        try {
          body = raw.trim() ? JSON.parse(raw) : {};
        } catch {
          throw new ToolError('invalid_request', 'Body must be a JSON object');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ToolError('invalid_request', 'Body must be a JSON object');
        }

        const { role, caller, allowed } = store.identity(body.role, body.caller_id);
        const args = body.args === undefined || body.args === null ? {} : body.args;
        if (typeof args !== 'object' || Array.isArray(args)) {
          throw new ToolError('invalid_request', 'args must be a JSON object');
        }

        // Every tool method has the same signature; unused parameters are ignored.
        const data = store[name](args, allowed, role, caller);
        send(res, 200, { ok: true, data });
        return;
      }

      send(res, 404, errorBody(new ToolError('not_found', `No endpoint at ${route}`)));
    } catch (error) {
      if (error instanceof ToolError) {
        send(res, 200, errorBody(error));
      } else {
        console.error(error);
        send(res, 500, errorBody(new ToolError(
          'invalid_request', 'The service could not complete that call'
        )));
      }
    }
  });
}

if (require.main === module) {
  const store = new Store();
  const port = Number(process.env.PORT || 8000);
  const server = createServer(store);
  server.listen(port, '0.0.0.0', () => {
    console.log(`Alcovia tool service listening on http://0.0.0.0:${port}`);
  });
}

module.exports = { createServer, Store };
