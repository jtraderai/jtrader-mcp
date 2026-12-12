#!/usr/bin/env node

import { createServer as createHttpServer } from 'node:http';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import packageJson from '../package.json' with { type: 'json' };
import { createStreamableHttpHandler, isLoopbackHost } from './http.js';
import { JTraderClient, parseSpendLimitEnv } from './jtraderClient.js';
import { createJTraderMcpServer } from './server.js';

if (process.argv.includes('--version') || process.argv.includes('-v') || process.argv.includes('-V')) {
  console.log(packageJson.version);
  process.exit(0);
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`
JTrader.ai MCP Server (v${packageJson.version})

Usage: jtrader-mcp [options]

Options:
  --help, -h         Show this help message
  --version, -v      Show version number
  --http             Run using Streamable HTTP transport instead of stdio
  --port <number>    HTTP port when using --http (default: PORT env or 3000)
  --host <address>   HTTP bind host when using --http (default: 127.0.0.1)

Environment Variables:
  JTRADER_API_KEY              Your JTrader.ai API Key (required for main paths)
  JTRADER_WALLET_PRIVATE_KEY   Your wallet private key
  JTRADER_REQUIRE_APPROVAL     Require approval for spending (default: true)
  JTRADER_MAX_SPEND_LIMIT      Max spend limit per transaction (default: 5.0)
  JTRADER_MAX_SESSION_SPEND    Max spend limit per session (default: 20.0)
  JTRADER_API_URL              JTrader.ai API URL (default: https://api.jtrader.ai/api)
  JTRADER_NETWORK              Base chain network (default: base)
  JTRADER_MCP_AUTH_TOKEN       Bearer token required on /mcp in --http mode (mandatory for non-loopback binds)
  JTRADER_MCP_ALLOWED_ORIGINS  Comma-separated allowed Origin values for --http mode
`);
  process.exit(0);
}

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const eqArg = process.argv.find((a) => a.startsWith(prefix));
  return eqArg ? eqArg.slice(prefix.length) : undefined;
}

function createClientFromEnv(): JTraderClient {
  const API_KEY = process.env.JTRADER_API_KEY;
  let WALLET_PRIVATE_KEY = process.env.JTRADER_WALLET_PRIVATE_KEY?.trim() as
    | `0x${string}`
    | undefined;
  if (WALLET_PRIVATE_KEY && !WALLET_PRIVATE_KEY.startsWith('0x')) {
    WALLET_PRIVATE_KEY = `0x${WALLET_PRIVATE_KEY}` as `0x${string}`;
  }
  const REQUIRE_APPROVAL = process.env.JTRADER_REQUIRE_APPROVAL !== 'false';
  const MAX_SPEND_LIMIT = parseSpendLimitEnv(
    process.env.JTRADER_MAX_SPEND_LIMIT,
    5.0,
    'JTRADER_MAX_SPEND_LIMIT'
  );
  const MAX_SESSION_SPEND = parseSpendLimitEnv(
    process.env.JTRADER_MAX_SESSION_SPEND,
    20.0,
    'JTRADER_MAX_SESSION_SPEND'
  );
  const BASE_URL = process.env.JTRADER_API_URL || 'https://api.jtrader.ai/api';
  const NETWORK = process.env.JTRADER_NETWORK || 'base';

  return new JTraderClient({
    apiKey: API_KEY,
    walletPrivateKey: WALLET_PRIVATE_KEY,
    requireApproval: REQUIRE_APPROVAL,
    maxSpendLimit: MAX_SPEND_LIMIT,
    maxSessionSpend: MAX_SESSION_SPEND,
    baseUrl: BASE_URL,
    network: NETWORK,
  });
}

async function startStdio(client: JTraderClient) {
  const server = createJTraderMcpServer(client, { version: packageJson.version });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Best-effort eager warm-up after connecting stdio so startup never crashes the MCP handshake
  // if credentials are not yet configured or api.jtrader.ai has a transient hiccup.
  client.ensureInitialized().catch((err) => {
    console.error('[JTrader MCP] Deferred initialization warning:', err?.message || err);
  });

  console.error(`JTrader MCP Server v${packageJson.version} running on stdio`);
}

async function startStreamableHttp(client: JTraderClient) {
  const portRaw = getArgValue('--port') || process.env.PORT || '3000';
  const port = parseInt(portRaw, 10);
  if (Number.isNaN(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port: ${portRaw}`);
  }
  const host = getArgValue('--host') || process.env.HOST || '127.0.0.1';
  const authToken = process.env.JTRADER_MCP_AUTH_TOKEN?.trim() || undefined;

  if (!isLoopbackHost(host) && !authToken) {
    throw new Error(
      `Refusing to bind Streamable HTTP to non-loopback host "${host}" without JTRADER_MCP_AUTH_TOKEN configured.`
    );
  }

  const allowedOrigins = new Set(
    (process.env.JTRADER_MCP_ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );

  const handler = createStreamableHttpHandler(client, {
    host,
    port,
    version: packageJson.version,
    authToken,
    allowedOrigins,
  });

  const httpServer = createHttpServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => {
      console.error(
        `JTrader MCP Server v${packageJson.version} listening on http://${host}:${port}/mcp`
      );
      resolve();
    });
  });
}

async function main() {
  try {
    const client = createClientFromEnv();
    if (process.argv.includes('--http')) {
      await startStreamableHttp(client);
    } else {
      await startStdio(client);
    }
  } catch (error) {
    console.error('Failed to start JTrader MCP Server:', error);
    process.exit(1);
  }
}

main();
