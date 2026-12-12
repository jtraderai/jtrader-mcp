import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JTraderClient } from './jtraderClient.js';
import { createJTraderMcpServer } from './server.js';

export const MAX_HTTP_BODY_BYTES = 1_048_576; // 1 MiB

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  bindHost: string,
  port: number
): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  const allowed = new Set<string>([
    '127.0.0.1',
    `127.0.0.1:${port}`,
    'localhost',
    `localhost:${port}`,
    '[::1]',
    `[::1]:${port}`,
  ]);
  const cleanBind = bindHost.trim().toLowerCase();
  if (cleanBind && cleanBind !== '0.0.0.0' && cleanBind !== '::') {
    allowed.add(cleanBind);
    allowed.add(`${cleanBind}:${port}`);
  }
  return allowed.has(trimmed);
}

export function isAllowedOriginHeader(
  originHeader: string | undefined,
  extraOrigins: Set<string>
): boolean {
  // Non-browser MCP clients omit Origin; allow when absent.
  if (!originHeader) return true;
  const trimmed = originHeader.trim();
  if (extraOrigins.has(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function hasValidBearerToken(
  authHeader: string | undefined,
  expectedToken: string
): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const provided = Buffer.from(authHeader.slice('Bearer '.length).trim(), 'utf-8');
  const expected = Buffer.from(expectedToken, 'utf-8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

export function createStreamableHttpHandler(
  client: JTraderClient,
  opts: {
    host: string;
    port: number;
    version: string;
    authToken?: string;
    allowedOrigins?: Set<string>;
  }
) {
  const allowedOrigins = opts.allowedOrigins ?? new Set<string>();

  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      let url: URL;
      try {
        url = new URL(req.url || '/', `http://${opts.host}:${opts.port}`);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad Request: malformed URL' }));
        return;
      }

      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', version: opts.version }));
        return;
      }

      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }

      // DNS rebinding & cross-origin browser protection (MCP Streamable HTTP security requirement)
      if (!isAllowedHostHeader(req.headers.host, opts.host, opts.port)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden: invalid Host header' }));
        return;
      }

      const originHeader = Array.isArray(req.headers.origin)
        ? req.headers.origin[0]
        : req.headers.origin;
      if (!isAllowedOriginHeader(originHeader, allowedOrigins)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden: disallowed Origin header' }));
        return;
      }

      // Optional (mandatory for non-loopback) bearer token check
      if (opts.authToken) {
        const authHeader = Array.isArray(req.headers.authorization)
          ? req.headers.authorization[0]
          : req.headers.authorization;
        if (!hasValidBearerToken(authHeader, opts.authToken)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
      }

      // Enforce request body size limit before handing off to transport
      const contentLengthHeader = req.headers['content-length'];
      if (contentLengthHeader) {
        const contentLength = Number(
          Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader
        );
        if (!Number.isFinite(contentLength) || contentLength > MAX_HTTP_BODY_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Payload Too Large' }));
          return;
        }
      }

      const server = createJTraderMcpServer(client, { version: opts.version });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on('close', () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });

      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error('[JTrader MCP HTTP] Error handling request:', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          })
        );
      }
    }
  };
}
