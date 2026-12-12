import { describe, expect, it, mock } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createStreamableHttpHandler } from '../http.js';
import { JTraderClient, PaymentRequiredError } from '../jtraderClient.js';
import { createJTraderMcpServer } from '../server.js';

function createMockClient(overrides: Partial<Record<keyof JTraderClient, any>> = {}): JTraderClient {
  const client = {
    ensureInitialized: mock(async () => {}),
    listReports: mock(async () => [
      {
        id: 'rep-2026-12-11',
        status: 'COMPLETED',
        report_type: 'growth',
        strategy_version: 'growth_v1',
        horizon_trading_days: 20,
        accepted_tickers_count: 2,
        bearish_candidates_count: 1,
        price_usdc: 1.0,
        is_locked: false,
        created_at: '2026-12-11T10:00:00Z',
      },
    ]),
    getReportMetadata: mock(async (id: string) => ({
      id,
      status: 'COMPLETED',
      strategy_version: 'growth_v1',
      horizon_trading_days: 20,
      accepted_tickers_count: 2,
      price_usdc: 1.0,
    })),
    getEntitlements: mock(async () => ({
      owned_report_ids: ['rep-2026-12-11'],
    })),
    getGrowthPicks: mock(async (id: string) => ({
      result: {
        report_id: id,
        strategy_version: 'growth_v1',
        is_legacy: false,
        horizon_trading_days: 20,
        picks: [
          {
            ticker: 'NVDA',
            sector: 'Technology',
            rules_version: 'growth_v1_r2',
            score_percentile: 0.98,
            growth_score: 0.91,
            growth_rank: 1,
            pool_size: 40,
            price_at_selection: 140.5,
            key_risks: ['Valuation'],
          },
        ],
        rejected: [
          {
            ticker: 'GME',
            rejection_reason: 'Shrinking revenue',
            gate_flags: ['low_growth'],
            structural_risk: true,
            bearish_pick: true,
          },
        ],
        notes: ['Picks target excess return vs SPY over 20 trading days.'],
      },
      purchaseDetails: undefined,
    })),
    getBearishWatchlist: mock(async () => ({
      setups: [
        {
          ticker: 'GME',
          classification: 'OPTIONABLE_PUT',
          opportunity_type: 'OPTIONABLE_PUT' as const,
          strategy_version: 'bearish_v1',
          source: 'bearish_pass' as const,
          play_type: 'options_put',
          bearish_rank: 1,
          horizon: '20-40 trading days',
          bearish_thesis: 'Shrinking core revenue.',
          primary_failure_mechanism: 'Revenue decline',
          target_price: 20.0,
          invalidation_price: 28.0,
          has_options: true,
          potential_options_setup: {
            suggested_strike: 25.0,
            suggested_expiration: '2027-01-15',
            bid_price: 0.95,
            ask_price: 1.05,
            mark_price: 1.0,
            delta: -0.35,
          },
          fundamental_context: { current_price: 26.0 },
          market_context_notice: 'Bearish Pass Put Setup',
        },
      ],
      purchaseDetails: undefined,
    })),
    getReport: mock(async (id: string) => ({
      report: {
        id,
        strategy_version: 'growth_v1',
        horizon_trading_days: 20,
        created_at: '2026-12-11T10:00:00Z',
        research_results: {
          NVDA: { accepted: true, confidence_score: 0.98 },
        },
        bearish_watchlist: [],
      },
      purchaseDetails: undefined,
    })),
    bindAccount: mock(async () => {}),
    requiresApproval: mock(() => true),
    hasWallet: mock(() => true),
    getNetwork: mock(() => 'base'),
    ...overrides,
  };
  return client as unknown as JTraderClient;
}

async function connectPair(
  mockClient: JTraderClient,
  clientOptions?: { capabilities?: Record<string, unknown> }
) {
  const mcpServer = createJTraderMcpServer(mockClient, { version: '0.4.0-test' });
  const mcpClient = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: (clientOptions?.capabilities as any) ?? {} }
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  return {
    mcpServer,
    mcpClient,
    close: async () => {
      await mcpClient.close();
      await mcpServer.close();
    },
  };
}

describe('JTrader MCP Server Protocol Compliance', () => {
  it('advertises server info, instructions, tools with annotations & outputSchema, resources, and prompts', async () => {
    const mockClient = createMockClient();
    const { mcpClient, close } = await connectPair(mockClient);

    try {
      expect(mcpClient.getServerVersion()?.name).toBe('jtrader-mcp');
      expect(mcpClient.getServerVersion()?.version).toBe('0.4.0-test');
      expect(mcpClient.getInstructions()).toContain('growth_v1');
      expect(mcpClient.getInstructions()).toContain('moonshot_legacy');

      const { tools } = await mcpClient.listTools();
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

      expect(Object.keys(byName).sort()).toEqual([
        'bind_account',
        'check_entitlements',
        'get_bearish_watchlist',
        'get_growth_picks',
        'get_report',
        'get_report_metadata',
        'list_reports',
      ]);

      // Every tool must publish inputSchema, outputSchema, and annotations
      for (const tool of tools) {
        expect(tool.inputSchema).toBeDefined();
        expect(tool.outputSchema).toBeDefined();
        expect(tool.annotations).toBeDefined();
      }

      // Read-only annotations on free lookup tools
      expect(byName.list_reports.annotations?.readOnlyHint).toBe(true);
      expect(byName.list_reports.annotations?.destructiveHint).toBe(false);
      expect(byName.get_report_metadata.annotations?.readOnlyHint).toBe(true);
      expect(byName.check_entitlements.annotations?.readOnlyHint).toBe(true);

      // Paid tools flagged as non-read-only / destructive (non-refundable USDC)
      expect(byName.get_report.annotations?.readOnlyHint).toBe(false);
      expect(byName.get_report.annotations?.destructiveHint).toBe(true);
      expect(byName.get_growth_picks.annotations?.destructiveHint).toBe(true);
      expect(byName.get_bearish_watchlist.annotations?.destructiveHint).toBe(true);

      // confirm_purchase is always accepted in inputSchema (even when REQUIRE_APPROVAL=false)
      expect((byName.get_report.inputSchema as any).properties?.confirm_purchase).toBeDefined();
      expect((byName.list_reports.inputSchema as any).properties?.cursor_id).toBeDefined();
    } finally {
      await close();
    }
  });

  it('returns both structuredContent and backwards-compatible text content across tools', async () => {
    const mockClient = createMockClient();
    const { mcpClient, close } = await connectPair(mockClient);

    try {
      // list_reports: raw JSON array in text (legacy compat) + { reports: [...] } in structuredContent
      const listRes: any = await mcpClient.callTool({
        name: 'list_reports',
        arguments: { limit: 5, cursor_id: 'prev-1' },
      });
      expect(listRes.isError).toBeFalsy();
      expect(JSON.parse(listRes.content[0].text)).toHaveLength(1);
      expect(listRes.structuredContent.reports).toHaveLength(1);
      expect(listRes.structuredContent.reports[0].id).toBe('rep-2026-12-11');
      expect((mockClient.listReports as any).mock.calls[0]).toEqual([5, undefined, 'prev-1']);

      // get_report_metadata
      const metaRes: any = await mcpClient.callTool({
        name: 'get_report_metadata',
        arguments: { report_id: 'rep-2026-12-11' },
      });
      expect(metaRes.structuredContent.id).toBe('rep-2026-12-11');
      expect(JSON.parse(metaRes.content[0].text).id).toBe('rep-2026-12-11');

      // check_entitlements
      const entRes: any = await mcpClient.callTool({
        name: 'check_entitlements',
        arguments: {},
      });
      expect(entRes.structuredContent.owned_report_ids).toEqual(['rep-2026-12-11']);

      // get_growth_picks
      const picksRes: any = await mcpClient.callTool({
        name: 'get_growth_picks',
        arguments: { report_id: 'rep-2026-12-11' },
      });
      expect(picksRes.structuredContent.picks[0].ticker).toBe('NVDA');
      expect(picksRes.structuredContent.picks[0].rules_version).toBe('growth_v1_r2');
      expect(JSON.parse(picksRes.content[0].text).picks[0].ticker).toBe('NVDA');

      // get_bearish_watchlist
      const bearishRes: any = await mcpClient.callTool({
        name: 'get_bearish_watchlist',
        arguments: { report_id: 'rep-2026-12-11', optionable_only: true },
      });
      expect(bearishRes.structuredContent.report_id).toBe('rep-2026-12-11');
      expect(bearishRes.structuredContent.setups[0].ticker).toBe('GME');
      expect((mockClient.getBearishWatchlist as any).mock.calls[0]).toEqual([
        'rep-2026-12-11',
        false,
        true,
      ]);

      // bind_account
      const bindRes: any = await mcpClient.callTool({
        name: 'bind_account',
        arguments: { binding_token: 'tok-123' },
      });
      expect(bindRes.content[0].text).toBe('Successfully bound the agent account to the user.');
      expect(bindRes.structuredContent).toEqual({
        success: true,
        message: 'Successfully bound the agent account to the user.',
      });
    } finally {
      await close();
    }
  });

  it('includes [PURCHASE CONFIRMATION] banner and _purchase_details when a report is purchased', async () => {
    const mockClient = createMockClient({
      getReport: mock(async (id: string) => ({
        report: {
          id,
          strategy_version: 'growth_v1',
          research_results: { NVDA: { accepted: true } },
        },
        purchaseDetails: { amountPaid: 1.0, sessionSpend: 2.0 },
      })),
    });
    const { mcpClient, close } = await connectPair(mockClient);

    try {
      const res: any = await mcpClient.callTool({
        name: 'get_report',
        arguments: { report_id: 'rep-paid', confirm_purchase: true },
      });
      expect(res.content).toHaveLength(2);
      expect(res.content[0].text).toContain('[PURCHASE CONFIRMATION]');
      expect(res.content[0].text).toContain('1.00 USDC');
      expect(res.structuredContent._purchase_details).toEqual({
        amountPaid: 1.0,
        sessionSpend: 2.0,
      });
    } finally {
      await close();
    }
  });

  it('uses native MCP elicitation to approve a locked report purchase in one turn', async () => {
    const getReportMock = mock(async (id: string, confirmed?: boolean) => {
      if (!confirmed) {
        throw new PaymentRequiredError({
          reportId: id,
          priceUsdc: 1.5,
          metadata: { strategy_version: 'growth_v1', accepted_tickers_count: 3 },
          network: 'base',
          message: '[ACTION REQUIRED] Report is locked and requires an x402 USDC payment.\nPrice: 1.50 USDC',
        });
      }
      return {
        report: { id, strategy_version: 'growth_v1', research_results: {} },
        purchaseDetails: { amountPaid: 1.5, sessionSpend: 1.5 },
      };
    });

    const mockClient = createMockClient({ getReport: getReportMock });
    const { mcpClient, close } = await connectPair(mockClient, {
      capabilities: { elicitation: { form: {} } },
    });

    let elicitedMessage = '';
    mcpClient.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicitedMessage = req.params.message;
      return {
        action: 'accept',
        content: { approve_purchase: true },
      };
    });

    try {
      const res: any = await mcpClient.callTool({
        name: 'get_report',
        arguments: { report_id: 'rep-locked' },
      });

      expect(elicitedMessage).toContain('1.50 USDC');
      expect(elicitedMessage).toContain('rep-locked');
      expect(getReportMock).toHaveBeenCalledTimes(2);
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.id).toBe('rep-locked');
      expect(res.structuredContent._purchase_details.amountPaid).toBe(1.5);
    } finally {
      await close();
    }
  });

  it('cancels without charging when user declines elicitation', async () => {
    const getReportMock = mock(async (id: string) => {
      throw new PaymentRequiredError({
        reportId: id,
        priceUsdc: 2.0,
        metadata: null,
        network: 'base',
        message: '[ACTION REQUIRED] Report is locked',
      });
    });
    const mockClient = createMockClient({ getReport: getReportMock });
    const { mcpClient, close } = await connectPair(mockClient, {
      capabilities: { elicitation: {} },
    });

    mcpClient.setRequestHandler(ElicitRequestSchema, async () => ({
      action: 'decline',
    }));

    try {
      const res: any = await mcpClient.callTool({
        name: 'get_report',
        arguments: { report_id: 'rep-locked' },
      });

      expect(getReportMock).toHaveBeenCalledTimes(1);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('cancelled by the user');
    } finally {
      await close();
    }
  });

  it('falls back to legacy [ACTION REQUIRED] error when client does not support elicitation', async () => {
    const getReportMock = mock(async (id: string) => {
      throw new PaymentRequiredError({
        reportId: id,
        priceUsdc: 2.0,
        metadata: null,
        network: 'base',
        message: '[ACTION REQUIRED] Report is locked and requires an x402 USDC payment.\nPrice: 2.00 USDC',
      });
    });
    const mockClient = createMockClient({ getReport: getReportMock });
    const { mcpClient, close } = await connectPair(mockClient); // no elicitation capability

    try {
      const res: any = await mcpClient.callTool({
        name: 'get_report',
        arguments: { report_id: 'rep-locked' },
      });

      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('[ACTION REQUIRED]');
      expect(res.content[0].text).toContain('2.00 USDC');
    } finally {
      await close();
    }
  });

  it('exposes read-only resources, resource templates, and prompts', async () => {
    const mockClient = createMockClient();
    const { mcpClient, close } = await connectPair(mockClient);

    try {
      const { resources } = await mcpClient.listResources();
      expect(resources.map((r) => r.uri).sort()).toEqual([
        'jtrader://entitlements',
        'jtrader://reports',
        'jtrader://reports/owned',
      ]);

      const { resourceTemplates } = await mcpClient.listResourceTemplates();
      expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual([
        'jtrader://reports/{report_id}/metadata',
      ]);

      const readReports = await mcpClient.readResource({ uri: 'jtrader://reports' });
      expect(JSON.parse((readReports.contents[0] as any).text)[0].id).toBe('rep-2026-12-11');

      const readMeta = await mcpClient.readResource({
        uri: 'jtrader://reports/rep-abc/metadata',
      });
      expect(JSON.parse((readMeta.contents[0] as any).text).id).toBe('rep-abc');

      const readEnt = await mcpClient.readResource({ uri: 'jtrader://entitlements' });
      expect(JSON.parse((readEnt.contents[0] as any).text).owned_report_ids).toEqual([
        'rep-2026-12-11',
      ]);

      const { prompts } = await mcpClient.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual([
        'analyze_latest_growth_report',
        'bind_wallet',
        'review_bearish_watchlist',
      ]);

      const promptRes = await mcpClient.getPrompt({
        name: 'analyze_latest_growth_report',
        arguments: { robinhood_only: 'true' },
      });
      expect((promptRes.messages[0].content as any).text).toContain('get_growth_picks');
    } finally {
      await close();
    }
  });

  it('surfaces the real error when an elicitation-approved purchase fails instead of falling back to [ACTION REQUIRED]', async () => {
    const getReportMock = mock(async (id: string, confirmed?: boolean) => {
      if (!confirmed) {
        throw new PaymentRequiredError({
          reportId: id,
          priceUsdc: 1.0,
          metadata: null,
          network: 'base',
          message: '[ACTION REQUIRED] Report is locked',
        });
      }
      throw new Error('[x402] Payment rejected by server: insufficient_funds');
    });

    const mockClient = createMockClient({ getReport: getReportMock });
    const { mcpClient, close } = await connectPair(mockClient, {
      capabilities: { elicitation: { form: {} } },
    });

    mcpClient.setRequestHandler(ElicitRequestSchema, async () => ({
      action: 'accept',
      content: { approve_purchase: true },
    }));

    try {
      const res: any = await mcpClient.callTool({
        name: 'get_report',
        arguments: { report_id: 'rep-locked' },
      });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('insufficient_funds');
      expect(res.content[0].text).not.toContain('[ACTION REQUIRED]');
    } finally {
      await close();
    }
  });

  it('accepts nullable Firestore fields in outputSchema validation across all report tools', async () => {
    const mockClient = createMockClient({
      listReports: mock(async () => [
        {
          id: 'rep-nulls',
          status: 'RUNNING',
          strategy_version: null,
          horizon_trading_days: null,
          sectors_covered: null,
          preview_catalysts: null,
          highest_conviction_score: null,
          average_confidence_score: null,
          accepted_tickers_count: null,
          bearish_candidates_count: null,
          preview_bearish_tickers: null,
          discovery_objective: null,
          completed_at: null,
          purchased_at: null,
        },
      ]),
      getReportMetadata: mock(async (id: string) => ({
        id,
        status: 'RUNNING',
        sectors_covered: null,
        preview_catalysts: null,
        completed_at: null,
      })),
      getGrowthPicks: mock(async (id: string) => ({
        result: {
          report_id: id,
          strategy_version: 'growth_v1',
          is_legacy: false,
          horizon_trading_days: 20,
          created_at: null,
          completed_at: null,
          picks: [
            {
              ticker: 'TEST',
              sector: null,
              industry: null,
              score_percentile: null,
              growth_score: null,
              price_at_selection: null,
              market_cap: null,
              buy_thesis: null,
              key_risks: [],
            },
          ],
          rejected: [
            {
              ticker: 'REJ',
              rejection_reason: null,
              gate_flags: [],
              structural_risk: false,
              bearish_pick: false,
            },
          ],
          notes: [],
        },
      })),
      getReport: mock(async (id: string) => ({
        report: {
          id,
          strategy_version: null,
          horizon_trading_days: null,
          completed_at: null,
          research_results: null,
          bearish_watchlist: [
            {
              ticker: 'BEAR',
              classification: 'OPTIONABLE_PUT',
              opportunity_type: 'OPTIONABLE_PUT',
              strategy_version: 'bearish_v1',
              source: 'bearish_pass',
              play_type: null,
              bearish_rank: null,
              horizon: null,
              recommended_action: null,
              screen: null,
              bearish_thesis: 'Weak fundamentals',
              primary_failure_mechanism: 'Decline',
              target_price: null,
              invalidation_price: null,
              has_options: true,
              potential_options_setup: {
                suggested_strike: 10,
                suggested_expiration: null,
                bid_price: null,
                ask_price: null,
                mark_price: null,
                delta: null,
                days_to_expiry: null,
                open_interest: null,
                volume: null,
                spread_pct: null,
              },
              fundamental_context: {
                current_price: null,
                market_cap: null,
                cash_equivalents: null,
                total_debt: null,
                runway_months: null,
              },
              market_context_notice: 'Notice',
            },
          ],
        },
      })),
    });

    const { mcpClient, close } = await connectPair(mockClient);
    try {
      const listRes: any = await mcpClient.callTool({ name: 'list_reports', arguments: {} });
      expect(listRes.isError).toBeFalsy();

      const metaRes: any = await mcpClient.callTool({
        name: 'get_report_metadata',
        arguments: { report_id: 'rep-nulls' },
      });
      expect(metaRes.isError).toBeFalsy();

      const picksRes: any = await mcpClient.callTool({
        name: 'get_growth_picks',
        arguments: { report_id: 'rep-nulls' },
      });
      expect(picksRes.isError).toBeFalsy();

      const reportRes: any = await mcpClient.callTool({
        name: 'get_report',
        arguments: { report_id: 'rep-nulls' },
      });
      expect(reportRes.isError).toBeFalsy();
    } finally {
      await close();
    }
  });
});

describe('Streamable HTTP Security Guards', () => {
  function invokeHandler(
    handler: ReturnType<typeof createStreamableHttpHandler>,
    reqOverrides: { url?: string; headers?: Record<string, string> }
  ) {
    let statusCode = 0;
    let body = '';
    const req: any = {
      url: reqOverrides.url ?? '/mcp',
      headers: reqOverrides.headers ?? { host: '127.0.0.1:3000' },
    };
    const res: any = {
      headersSent: false,
      writeHead(code: number) {
        statusCode = code;
        this.headersSent = true;
      },
      end(chunk?: string) {
        if (chunk) body += chunk;
      },
      on() {},
    };
    return handler(req, res).then(() => ({ statusCode, body }));
  }

  it('rejects DNS rebinding Host, disallowed Origin, bad Bearer token, oversized body, and malformed URL', async () => {
    const handler = createStreamableHttpHandler(createMockClient(), {
      host: '127.0.0.1',
      port: 3000,
      version: '0.4.0-test',
      authToken: 'secret-token',
    });

    const health = await invokeHandler(handler, { url: '/health' });
    expect(health.statusCode).toBe(200);

    const badHost = await invokeHandler(handler, {
      headers: { host: 'evil.rebind.attacker:3000', authorization: 'Bearer secret-token' },
    });
    expect(badHost.statusCode).toBe(403);

    const badOrigin = await invokeHandler(handler, {
      headers: {
        host: '127.0.0.1:3000',
        origin: 'https://evil.example',
        authorization: 'Bearer secret-token',
      },
    });
    expect(badOrigin.statusCode).toBe(403);

    const missingAuth = await invokeHandler(handler, {
      headers: { host: '127.0.0.1:3000' },
    });
    expect(missingAuth.statusCode).toBe(401);

    const wrongAuth = await invokeHandler(handler, {
      headers: { host: '127.0.0.1:3000', authorization: 'Bearer wrong-token' },
    });
    expect(wrongAuth.statusCode).toBe(401);

    const tooLarge = await invokeHandler(handler, {
      headers: {
        host: '127.0.0.1:3000',
        authorization: 'Bearer secret-token',
        'content-length': '2000000',
      },
    });
    expect(tooLarge.statusCode).toBe(413);

    const badUrl = await invokeHandler(handler, {
      url: 'http://[::1',
      headers: { host: '127.0.0.1:3000' },
    });
    expect(badUrl.statusCode).toBe(400);
  });
});
