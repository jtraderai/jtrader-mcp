import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  DEFAULT_GROWTH_HORIZON_TRADING_DAYS,
  JTraderClient,
  LEGACY_STRATEGY_VERSION,
  PaymentRequiredError,
  type PurchaseDetails,
} from './jtraderClient.js';
import {
  BearishWatchlistOutputSchema,
  BindAccountOutputSchema,
  EntitlementsOutputSchema,
  GrowthPicksOutputSchema,
  ListReportsOutputSchema,
  ReportOutputSchema,
  ReportSummarySchema,
} from './schemas.js';

export interface CreateServerOptions {
  version: string;
}

const SERVER_INSTRUCTIONS = [
  `JTrader.ai provides institutional growth research reports (strategy_version "growth_v1", ${DEFAULT_GROWTH_HORIZON_TRADING_DAYS}-trading-day excess-return horizon vs SPY; up to 5 picks per run, or 0 picks which is a valid outcome) and post-growth bearish setups ("bearish_v1").`,
  `Skip reports with strategy_version "${LEGACY_STRATEGY_VERSION}" when opening new growth positions.`,
  `Prefer compact tools — get_growth_picks for long equity decisions and get_bearish_watchlist for downside/put setups — over get_report to avoid large payloads.`,
  `Unlocking a locked report via get_growth_picks, get_bearish_watchlist, or get_report executes a non-refundable x402 USDC micropayment on Base. Use list_reports, check_entitlements, or get_report_metadata first to inspect relevance and price without paying.`,
].join('\n');

function formatErrorMessage(error: any): string {
  let errorMessage = error?.message || String(error);

  if (error?.response?.data) {
    const data = error.response.data;
    if (typeof data === 'string') {
      errorMessage += `\nResponse: ${data}`;
    } else if (typeof data === 'object') {
      if (data.message) {
        errorMessage += `\nDetails: ${data.message}`;
      } else if (data.error) {
        errorMessage += `\nDetails: ${data.error}`;
      } else {
        errorMessage += `\nResponse: ${JSON.stringify(data)}`;
      }
    }
  }

  return errorMessage;
}

function buildErrorResult(error: any): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: `Error: ${formatErrorMessage(error)}`,
      },
    ],
    isError: true,
  };
}

function buildPurchaseBanner(reportId: string, purchaseDetails: PurchaseDetails): string {
  return `[PURCHASE CONFIRMATION] Successfully purchased report ${reportId} for ${purchaseDetails.amountPaid.toFixed(2)} USDC. Total session spend is now ${purchaseDetails.sessionSpend.toFixed(2)} USDC.`;
}

function clientSupportsFormElicitation(server: McpServer): boolean {
  const caps = server.server.getClientCapabilities();
  if (!caps?.elicitation) return false;
  // Per MCP 2025-06-18 / 2025-11-25 spec: empty `{}` implies form mode support; explicit `{ form: {} }` also supports form mode.
  const elicitation = caps.elicitation as Record<string, unknown>;
  if (Object.keys(elicitation).length === 0) return true;
  return Boolean(elicitation.form);
}

function buildElicitationMessage(err: PaymentRequiredError): string {
  const priceText = err.priceUsdc !== null ? `${err.priceUsdc.toFixed(2)} USDC` : 'an x402 USDC fee';
  const lines = [
    `Report "${err.reportId}" is locked and requires a non-refundable payment of ${priceText} on ${err.network}.`,
  ];
  if (err.metadata && typeof err.metadata === 'object') {
    const meta = err.metadata;
    const summaryBits: string[] = [];
    if (meta.strategy_version) summaryBits.push(`strategy=${meta.strategy_version}`);
    if (typeof meta.accepted_tickers_count === 'number') {
      summaryBits.push(`accepted_picks=${meta.accepted_tickers_count}`);
    }
    if (typeof meta.bearish_candidates_count === 'number') {
      summaryBits.push(`bearish_setups=${meta.bearish_candidates_count}`);
    }
    if (Array.isArray(meta.sectors_covered) && meta.sectors_covered.length > 0) {
      summaryBits.push(`sectors=${meta.sectors_covered.join(', ')}`);
    }
    if (summaryBits.length > 0) {
      lines.push(`Summary: ${summaryBits.join(' | ')}`);
    }
  }
  lines.push('Do you approve executing this non-refundable USDC payment?');
  return lines.join('\n');
}

export function createJTraderMcpServer(
  client: JTraderClient,
  options: CreateServerOptions
): McpServer {
  const server = new McpServer(
    {
      name: 'jtrader-mcp',
      title: 'JTrader.ai MCP Server',
      version: options.version,
      description:
        'Access JTrader.ai institutional growth research reports, bearish watchlists, and x402 USDC report unlocking.',
      websiteUrl: 'https://jtrader.ai',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
        logging: {},
      },
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  const logToClient = async (
    level: 'debug' | 'info' | 'notice' | 'warning' | 'error',
    data: unknown
  ) => {
    if (!server.isConnected()) return;
    try {
      await server.sendLoggingMessage({
        level,
        logger: 'jtrader-mcp',
        data,
      });
    } catch {
      // Ignore if transport/client does not handle logging notifications
    }
  };

  /**
   * Executes a potentially paid client call. If PaymentRequiredError is thrown and the connected
   * MCP client supports form elicitation, prompts the human natively and retries immediately on approval.
   * Otherwise falls back to returning the legacy [ACTION REQUIRED] prompt error for confirm_purchase: true.
   */
  async function executeWithPaymentApproval<T>(
    confirmPurchase: boolean | undefined,
    runner: (confirmed: boolean) => Promise<T>
  ): Promise<{ ok: true; value: T } | { ok: false; result: CallToolResult }> {
    try {
      await client.ensureInitialized();
    } catch (initErr) {
      return { ok: false, result: buildErrorResult(initErr) };
    }

    try {
      const value = await runner(Boolean(confirmPurchase));
      return { ok: true, value };
    } catch (err) {
      if (err instanceof PaymentRequiredError && !confirmPurchase && clientSupportsFormElicitation(server)) {
        let elicitRes: Awaited<ReturnType<typeof server.server.elicitInput>> | null = null;
        try {
          elicitRes = await server.server.elicitInput({
            mode: 'form',
            message: buildElicitationMessage(err),
            requestedSchema: {
              type: 'object',
              properties: {
                approve_purchase: {
                  type: 'boolean',
                  title: 'Approve USDC Purchase',
                  description:
                    err.priceUsdc !== null
                      ? `Confirm non-refundable payment of ${err.priceUsdc.toFixed(2)} USDC for report ${err.reportId}.`
                      : `Confirm non-refundable x402 USDC payment for report ${err.reportId}.`,
                  default: false,
                },
              },
              required: ['approve_purchase'],
            },
          });
        } catch (elicitErr: any) {
          // Only fall back to legacy [ACTION REQUIRED] if elicitation itself failed (unsupported/rejected by client)
          await logToClient('warning', {
            event: 'elicitation_fallback',
            reason: elicitErr?.message || String(elicitErr),
          });
          return { ok: false, result: buildErrorResult(err) };
        }

        if (elicitRes.action === 'accept' && elicitRes.content?.approve_purchase === true) {
          await logToClient('info', {
            event: 'purchase_approved_via_elicitation',
            report_id: err.reportId,
            price_usdc: err.priceUsdc,
          });
          try {
            const value = await runner(true);
            return { ok: true, value };
          } catch (purchaseErr) {
            // Surface the real payment/network error instead of swallowing it behind [ACTION REQUIRED]
            return { ok: false, result: buildErrorResult(purchaseErr) };
          }
        }

        await logToClient('info', {
          event: 'purchase_declined_via_elicitation',
          report_id: err.reportId,
          action: elicitRes.action,
        });
        return {
          ok: false,
          result: {
            content: [
              {
                type: 'text',
                text: `Purchase of report ${err.reportId} was cancelled by the user (${elicitRes.action}). No USDC was spent.`,
              },
            ],
            isError: true,
          },
        };
      }
      return { ok: false, result: buildErrorResult(err) };
    }
  }

  // ── Tools ──────────────────────────────────────────────────────────────────

  server.registerTool(
    'list_reports',
    {
      title: 'List Research Reports',
      description: `List JTrader.ai growth research reports newest first. Each summary includes strategy_version, horizon_trading_days, accepted_tickers_count, bearish_candidates_count, preview_catalysts, preview_bearish_tickers, is_locked, price_usdc, and purchased_at (when owned). Supports pagination via limit and cursor_id, or filtering to owned_only.`,
      inputSchema: {
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional maximum number of reports to return. Defaults to all reports.'),
        owned_only: z
          .boolean()
          .optional()
          .describe('Optional flag to return ONLY reports that you have already purchased/own.'),
        cursor_id: z
          .string()
          .optional()
          .describe('Optional report ID from the previous page to paginate after.'),
      },
      outputSchema: ListReportsOutputSchema,
      annotations: {
        title: 'List Research Reports',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ limit, owned_only, cursor_id }) => {
      try {
        await client.ensureInitialized();
        const reports = await client.listReports(limit, owned_only, cursor_id);
        const normalized = Array.isArray(reports) ? reports : [];
        return {
          content: [
            {
              type: 'text',
              // Keep raw JSON array in text content for backwards compatibility with legacy clients
              text: JSON.stringify(normalized, null, 2),
            },
          ],
          structuredContent: {
            reports: normalized,
          },
        };
      } catch (error) {
        return buildErrorResult(error);
      }
    }
  );

  server.registerTool(
    'get_report_metadata',
    {
      title: 'Get Report Metadata',
      description:
        'Fetch ONLY the metadata for a specific research report by ID without triggering payment. Inspect strategy_version, horizon_trading_days, discovery_objective, accepted_tickers_count, preview_catalysts, preview_bearish_tickers, and price_usdc before purchasing.',
      inputSchema: {
        report_id: z.string().describe('The unique ID of the report to inspect.'),
      },
      outputSchema: ReportSummarySchema,
      annotations: {
        title: 'Get Report Metadata',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ report_id }) => {
      const trimmedId = report_id.trim();
      if (!trimmedId) {
        return buildErrorResult(new Error('report_id is required'));
      }
      try {
        await client.ensureInitialized();
        const metadata = await client.getReportMetadata(trimmedId);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(metadata, null, 2),
            },
          ],
          structuredContent: metadata,
        };
      } catch (error) {
        return buildErrorResult(error);
      }
    }
  );

  server.registerTool(
    'check_entitlements',
    {
      title: 'Check Owned Report Entitlements',
      description:
        'Return the list of report IDs already owned/unlocked by this agent wallet or bound account so you can access them without paying again.',
      inputSchema: {},
      outputSchema: EntitlementsOutputSchema,
      annotations: {
        title: 'Check Owned Report Entitlements',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        await client.ensureInitialized();
        const entitlements = await client.getEntitlements();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(entitlements, null, 2),
            },
          ],
          structuredContent: entitlements,
        };
      } catch (error) {
        return buildErrorResult(error);
      }
    }
  );

  server.registerTool(
    'get_growth_picks',
    {
      title: 'Get Growth Picks',
      description: `Fetch a compact, trading-ready view of a growth research report: accepted picks (best score_percentile first, 0..1 within the run's candidate pool, not a probability) with growth_score, price_at_selection, catalysts, buy_thesis, valuation_context and key_risks, plus rejected tickers (with gate_flags, structural_risk, bearish_pick) as an avoid list. Prefer this over get_report for long trading decisions. WARNING: Unlocking a locked report executes a non-refundable x402 USDC payment; inspect with get_report_metadata first.`,
      inputSchema: {
        report_id: z.string().describe('The unique ID of the report to fetch or purchase.'),
        robinhood_only: z
          .boolean()
          .optional()
          .describe('When true (default), tickers only tradable on Fidelity are removed.'),
        confirm_purchase: z
          .boolean()
          .optional()
          .describe(
            'Set to true ONLY after the user has explicitly approved spending USDC to unlock a locked report.'
          ),
      },
      outputSchema: GrowthPicksOutputSchema,
      annotations: {
        title: 'Get Growth Picks',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ report_id, robinhood_only, confirm_purchase }) => {
      const trimmedId = report_id.trim();
      if (!trimmedId) {
        return buildErrorResult(new Error('report_id is required'));
      }
      const outcome = await executeWithPaymentApproval(confirm_purchase, (confirmed) =>
        client.getGrowthPicks(trimmedId, confirmed, robinhood_only ?? true)
      );
      if (!outcome.ok) return outcome.result;

      const { result, purchaseDetails } = outcome.value;
      const content: CallToolResult['content'] = [];
      const structured: Record<string, unknown> = { ...result };

      if (purchaseDetails) {
        structured._purchase_details = purchaseDetails;
        content.push({
          type: 'text',
          text: buildPurchaseBanner(report_id, purchaseDetails),
        });
        await logToClient('notice', {
          event: 'report_purchased',
          report_id,
          amount_paid_usdc: purchaseDetails.amountPaid,
          session_spend_usdc: purchaseDetails.sessionSpend,
        });
      }

      content.push({
        type: 'text',
        text: JSON.stringify(result, null, 2),
      });

      return {
        content,
        structuredContent: structured,
      };
    }
  );

  server.registerTool(
    'get_bearish_watchlist',
    {
      title: 'Get Bearish Watchlist',
      description:
        'Fetch a compact view of a report\'s bearish_watchlist without loading the full report payload. Each setup has a source: "bearish_pass" (bearish_v1 deliberate downside picks ranked by bearish_rank, with OPTIONABLE_PUT reference put snapshots or EQUITY_FADE) or "growth_verdict" (structural-risk avoid flags, always EQUITY_FADE). Option quotes are report-time snapshots; re-check the live chain before trading. WARNING: Unlocking a locked report executes a non-refundable x402 USDC payment.',
      inputSchema: {
        report_id: z.string().describe('The unique ID of the report to fetch or purchase.'),
        optionable_only: z
          .boolean()
          .optional()
          .describe('When true, returns only OPTIONABLE_PUT setups with a reference put contract.'),
        confirm_purchase: z
          .boolean()
          .optional()
          .describe(
            'Set to true ONLY after the user has explicitly approved spending USDC to unlock a locked report.'
          ),
      },
      outputSchema: BearishWatchlistOutputSchema,
      annotations: {
        title: 'Get Bearish Watchlist',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ report_id, optionable_only, confirm_purchase }) => {
      const trimmedId = report_id.trim();
      if (!trimmedId) {
        return buildErrorResult(new Error('report_id is required'));
      }
      const outcome = await executeWithPaymentApproval(confirm_purchase, (confirmed) =>
        client.getBearishWatchlist(trimmedId, confirmed, optionable_only)
      );
      if (!outcome.ok) return outcome.result;

      const { setups, purchaseDetails } = outcome.value;
      const payload: Record<string, unknown> = {
        report_id,
        setups,
      };
      const content: CallToolResult['content'] = [];

      if (purchaseDetails) {
        payload._purchase_details = purchaseDetails;
        content.push({
          type: 'text',
          text: buildPurchaseBanner(report_id, purchaseDetails),
        });
        await logToClient('notice', {
          event: 'report_purchased',
          report_id,
          amount_paid_usdc: purchaseDetails.amountPaid,
          session_spend_usdc: purchaseDetails.sessionSpend,
        });
      }

      content.push({
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      });

      return {
        content,
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'get_report',
    {
      title: 'Get Full Research Report',
      description:
        'Fetch the full contents of a research report by ID, including every evaluated ticker in research_results and top-level bearish_watchlist. Prefer get_growth_picks or get_bearish_watchlist for smaller context payloads. WARNING: Unlocking a locked report executes a non-refundable x402 USDC micropayment; inspect with get_report_metadata first.',
      inputSchema: {
        report_id: z.string().describe('The unique ID of the report to fetch or purchase.'),
        robinhood_only: z
          .boolean()
          .optional()
          .describe('When true, tickers only tradable on Fidelity are removed from research_results.'),
        exclude_bearish: z
          .boolean()
          .optional()
          .describe(
            'When true, excludes bearish_watchlist from the returned report payload. Defaults to false.'
          ),
        confirm_purchase: z
          .boolean()
          .optional()
          .describe(
            'Set to true ONLY after the user has explicitly approved spending USDC to unlock a locked report.'
          ),
      },
      outputSchema: ReportOutputSchema,
      annotations: {
        title: 'Get Full Research Report',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ report_id, robinhood_only, exclude_bearish, confirm_purchase }) => {
      const trimmedId = report_id.trim();
      if (!trimmedId) {
        return buildErrorResult(new Error('report_id is required'));
      }
      const outcome = await executeWithPaymentApproval(confirm_purchase, (confirmed) =>
        client.getReport(trimmedId, confirmed, robinhood_only, exclude_bearish)
      );
      if (!outcome.ok) return outcome.result;

      const result = outcome.value;
      const content: CallToolResult['content'] = [];

      if (result.purchaseDetails && result.report && typeof result.report === 'object') {
        result.report._purchase_details = result.purchaseDetails;
      }

      if (result.purchaseDetails) {
        content.push({
          type: 'text',
          text: buildPurchaseBanner(report_id, result.purchaseDetails),
        });
        await logToClient('notice', {
          event: 'report_purchased',
          report_id,
          amount_paid_usdc: result.purchaseDetails.amountPaid,
          session_spend_usdc: result.purchaseDetails.sessionSpend,
        });
      }

      content.push({
        type: 'text',
        text: JSON.stringify(result.report),
      });

      const structured =
        result.report && typeof result.report === 'object' && !Array.isArray(result.report)
          ? (result.report as Record<string, unknown>)
          : { id: report_id, data: result.report };

      return {
        content,
        structuredContent: structured,
      };
    }
  );

  server.registerTool(
    'bind_account',
    {
      title: 'Bind Agent Wallet to User Account',
      description:
        "Bind the autonomous agent's wallet to a human JTrader.ai user account using a single-use binding token generated from the JTrader.ai dashboard.",
      inputSchema: {
        binding_token: z
          .string()
          .describe('The single-use binding token generated by the human user.'),
      },
      outputSchema: BindAccountOutputSchema,
      annotations: {
        title: 'Bind Agent Wallet to User Account',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ binding_token }) => {
      const trimmedToken = binding_token.trim();
      if (!trimmedToken) {
        return buildErrorResult(new Error('binding_token is required'));
      }
      try {
        await client.bindAccount(trimmedToken);
        const message = 'Successfully bound the agent account to the user.';
        return {
          content: [
            {
              type: 'text',
              text: message,
            },
          ],
          structuredContent: {
            success: true,
            message,
          },
        };
      } catch (error) {
        return buildErrorResult(error);
      }
    }
  );

  // ── Read-Only Resources (never trigger x402 payments) ──────────────────────

  server.registerResource(
    'reports-list',
    'jtrader://reports',
    {
      title: 'JTrader Research Reports',
      description: 'Latest JTrader.ai research report summaries (read-only, no payment).',
      mimeType: 'application/json',
    },
    async (uri) => {
      await client.ensureInitialized();
      const reports = await client.listReports();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(reports, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    'owned-reports',
    'jtrader://reports/owned',
    {
      title: 'Owned JTrader Research Reports',
      description: 'JTrader.ai research reports already unlocked/owned by this account (read-only).',
      mimeType: 'application/json',
    },
    async (uri) => {
      await client.ensureInitialized();
      const reports = await client.listReports(undefined, true);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(reports, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    'agent-entitlements',
    'jtrader://entitlements',
    {
      title: 'Agent Report Entitlements',
      description: 'Report IDs already owned by this agent wallet or bound human account.',
      mimeType: 'application/json',
    },
    async (uri) => {
      await client.ensureInitialized();
      const entitlements = await client.getEntitlements();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(entitlements, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    'report-metadata',
    new ResourceTemplate('jtrader://reports/{report_id}/metadata', {
      list: undefined,
    }),
    {
      title: 'Report Metadata Preview',
      description: 'Free metadata preview for a specific JTrader.ai report ID (no payment).',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const reportId = String(variables.report_id || '');
      await client.ensureInitialized();
      const metadata = await client.getReportMetadata(reportId);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(metadata, null, 2),
          },
        ],
      };
    }
  );

  // ── Prompts ────────────────────────────────────────────────────────────────

  server.registerPrompt(
    'analyze_latest_growth_report',
    {
      title: 'Analyze Latest Growth Report',
      description:
        'Inspect the latest non-legacy JTrader.ai growth report and summarize its accepted picks and avoid list.',
      argsSchema: {
        robinhood_only: z
          .enum(['true', 'false'])
          .optional()
          .describe('Whether to filter to Robinhood-tradable tickers (default: "true").'),
      },
    },
    ({ robinhood_only }) => {
      const rhFlag = robinhood_only !== 'false';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `1. Call list_reports with limit: 5 and find the newest report whose strategy_version is not "${LEGACY_STRATEGY_VERSION}".`,
                `2. If it is locked, call get_report_metadata first and confirm with me before unlocking.`,
                `3. Once unlocked (or already owned), call get_growth_picks with robinhood_only: ${rhFlag}.`,
                `4. Summarize accepted picks ranked by score_percentile (with selection price, primary catalyst, buy thesis, and key risks) and list any bearish_pick or structural_risk tickers to avoid.`,
              ].join('\n'),
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    'review_bearish_watchlist',
    {
      title: 'Review Bearish Watchlist',
      description:
        'Inspect downside and put setups from a JTrader.ai research report using the compact get_bearish_watchlist tool.',
      argsSchema: {
        report_id: z
          .string()
          .optional()
          .describe('Optional report ID. If omitted, inspect the newest report from list_reports.'),
        optionable_only: z
          .enum(['true', 'false'])
          .optional()
          .describe('Set to "true" to focus exclusively on OPTIONABLE_PUT setups.'),
      },
    },
    ({ report_id, optionable_only }) => {
      const optOnly = optionable_only === 'true';
      const target = report_id
        ? `report "${report_id}"`
        : 'the newest non-legacy report from list_reports';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Inspect the bearish watchlist for ${target}.`,
                `1. Check ownership/price via list_reports or get_report_metadata before paying.`,
                `2. Call get_bearish_watchlist with optionable_only: ${optOnly}.`,
                `3. Distinguish deliberate "bearish_pass" setups (ranked by bearish_rank) from avoid-only "growth_verdict" flags, and remind me that reference put quotes are report-time snapshots that must be verified against the live chain.`,
              ].join('\n'),
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    'bind_wallet',
    {
      title: 'Bind Agent Wallet',
      description: 'Bind this MCP agent wallet to a JTrader.ai user account with a one-time token.',
      argsSchema: {
        binding_token: z.string().min(1).describe('One-time binding token from JTrader.ai dashboard.'),
      },
    },
    ({ binding_token }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Call bind_account with binding_token "${binding_token}" and confirm once the wallet is bound to my JTrader.ai account.`,
          },
        },
      ],
    })
  );

  return server;
}
