#!/usr/bin/env node

import packageJson from '../package.json' with { type: 'json' };

if (process.argv.includes('--version') || process.argv.includes('-v') || process.argv.includes('-V')) {
  console.log(packageJson.version);
  process.exit(0);
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`
JTrader.ai MCP Server (v${packageJson.version})

Usage: jtrader-mcp [options]

Options:
  --help, -h       Show this help message
  --version, -v    Show version number

Environment Variables:
  JTRADER_API_KEY              Your JTrader.ai API Key (required for main paths)
  JTRADER_WALLET_PRIVATE_KEY   Your wallet private key
  JTRADER_REQUIRE_APPROVAL     Require approval for spending (default: true)
  JTRADER_MAX_SPEND_LIMIT      Max spend limit per transaction (default: 5.0)
  JTRADER_MAX_SESSION_SPEND    Max spend limit per session (default: 20.0)
  JTRADER_API_URL              JTrader.ai API URL (default: https://api.jtrader.ai/api)
  JTRADER_NETWORK              Base chain network (default: base)
`);
  process.exit(0);
}

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_GROWTH_HORIZON_TRADING_DAYS,
  JTraderClient,
  LEGACY_STRATEGY_VERSION,
} from './jtraderClient.js';

// Load configuration from environment variables
const API_KEY = process.env.JTRADER_API_KEY;
let WALLET_PRIVATE_KEY = process.env.JTRADER_WALLET_PRIVATE_KEY?.trim() as `0x${string}` | undefined;
if (WALLET_PRIVATE_KEY && !WALLET_PRIVATE_KEY.startsWith('0x')) {
  WALLET_PRIVATE_KEY = `0x${WALLET_PRIVATE_KEY}` as `0x${string}`;
}
const REQUIRE_APPROVAL = process.env.JTRADER_REQUIRE_APPROVAL !== 'false';
const MAX_SPEND_LIMIT = parseFloat(process.env.JTRADER_MAX_SPEND_LIMIT || '5.0');
const MAX_SESSION_SPEND = parseFloat(process.env.JTRADER_MAX_SESSION_SPEND || '20.0');
const BASE_URL = process.env.JTRADER_API_URL || 'https://api.jtrader.ai/api';
const NETWORK = process.env.JTRADER_NETWORK || 'base';

const client = new JTraderClient({
  apiKey: API_KEY,
  walletPrivateKey: WALLET_PRIVATE_KEY,
  requireApproval: REQUIRE_APPROVAL,
  maxSpendLimit: MAX_SPEND_LIMIT,
  maxSessionSpend: MAX_SESSION_SPEND,
  baseUrl: BASE_URL,
  network: NETWORK,
});

const server = new Server(
  {
    name: 'jtrader-mcp',
    version: packageJson.version,
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'list_reports',
        description: `Retrieve JTrader.ai growth research reports accessible to the agent, newest first. Some reports may be locked until purchased. Each report's summary includes strategy_version, horizon_trading_days, accepted_tickers_count, bearish_candidates_count, preview_catalysts, preview_bearish_tickers and discovery_objective. Reports with strategy_version "${LEGACY_STRATEGY_VERSION}" were produced by the retired moonshot researcher and should not drive new growth positions. You can optionally filter to only see reports you own, and limit the number of reports returned. Reports you own include a purchased_at timestamp.`,
        inputSchema: {
          type: 'object',
          properties: {
            limit: {
              type: 'number',
              description: 'Optional maximum number of reports to return. Defaults to all reports.',
            },
            owned_only: {
              type: 'boolean',
              description: 'Optional flag to return ONLY reports that you have already purchased/own.',
            },
          },
          required: [],
        },
      },
      {
        name: 'get_report_metadata',
        description: 'Fetch ONLY the metadata for a specific research report by ID without triggering a payment. Useful for checking a report\'s strategy_version, horizon_trading_days, discovery_objective, accepted_tickers_count, preview_catalysts and preview_bearish_tickers before deciding to purchase it.',
        inputSchema: {
          type: 'object',
          properties: {
            report_id: {
              type: 'string',
              description: 'The unique ID of the report to inspect.',
            },
          },
          required: ['report_id'],
        },
      },

      {
        name: 'get_growth_picks',
        description: `Fetch a compact, trading-ready view of a growth research report: the accepted picks (best first) and the rejected tickers as an avoid list. Each pick includes score_percentile (the growth-score percentile within the run's candidate pool, 0..1, 1 = best; not a probability), growth_score, growth_features, price_at_selection, sector, risk_rating, catalyst_timeframe, primary_catalyst, buy_thesis, valuation_context and key_risks. The result also carries strategy_version, horizon_trading_days (picks target excess return vs SPY over that many trading days, ${DEFAULT_GROWTH_HORIZON_TRADING_DAYS} for growth_v1) and notes. A run may accept fewer than five picks, or none. Rejected tickers carry gate_flags (mechanical screens they failed), structural_risk, and bearish_pick (true when the bearish pass picked the ticker as a downside setup; its full setup is in get_report's bearish_watchlist). Prefer this tool over get_report for making trading decisions. If the report requires payment and you have a configured wallet, this tool automatically executes the same x402 USDC micropayment as get_report. WARNING: that is a non-refundable financial transaction. Check the report with get_report_metadata first.`,
        inputSchema: {
          type: 'object',
          properties: {
            report_id: {
              type: 'string',
              description: 'The unique ID of the report to fetch or purchase.',
            },
            robinhood_only: {
              type: 'boolean',
              description: 'When true (default), tickers that are only tradable on Fidelity are removed.',
            },
            ...(REQUIRE_APPROVAL ? {
              confirm_purchase: {
                type: 'boolean',
                description: 'Set this to true ONLY if you have explicitly asked the user for permission to spend USDC and they have approved it.',
              }
            } : {})
          },
          required: ['report_id'],
        },
      },
      {
        name: 'get_report',
        description: 'Fetch the full contents of a specific research report by ID, including every evaluated ticker in research_results (accepted and rejected) and a top-level bearish_watchlist. For trading decisions prefer get_growth_picks, which returns the same data in a compact form. The bearish_watchlist holds the downside setups of the report. Each has a source: "bearish_pass" setups (strategy_version bearish_v1, ranked by bearish_rank) are deliberate downside picks made after the growth run; they are OPTIONABLE_PUT with a reference put from the live chain at selection (strike, expiration, bid/ask/mark, delta, implied volatility, open interest, spread, breakeven, premium per contract) or EQUITY_FADE when no liquid put existed, and carry a horizon, target_price, invalidation_price and the screen that surfaced them. "growth_verdict" setups are growth candidates the verdict flagged as structural risks: always EQUITY_FADE, no put setup, no measured track record as short signals, so use them only to avoid long exposure. Option quotes are snapshots from report time; re-check the live chain before trading. If the report requires payment and you have a configured wallet, this tool will automatically execute an x402 USDC micropayment to purchase it. WARNING: This tool executes a non-refundable financial transaction. You MUST evaluate the report using get_report_metadata to confirm relevance and price before calling this tool.',
        inputSchema: {
          type: 'object',
          properties: {
            report_id: {
              type: 'string',
              description: 'The unique ID of the report to fetch or purchase.',
            },
            robinhood_only: {
              type: 'boolean',
              description: 'When true, tickers that are only tradable on Fidelity are removed from research_results. Set this to true when the user trades on Robinhood.',
            },
            exclude_bearish: {
              type: 'boolean',
              description: 'When true, excludes the structural-risk / bearish watchlist from the returned report payload. Defaults to false (the watchlist is included by default).',
            },
            ...(REQUIRE_APPROVAL ? {
              confirm_purchase: {
                type: 'boolean',
                description: 'Set this to true ONLY if you have explicitly asked the user for permission to spend USDC and they have approved it.',
              }
            } : {})
          },
          required: ['report_id'],
        },
      },
      {
        name: 'bind_account',
        description: 'Bind the autonomous agent\'s wallet to a human user account using a one-time binding token.',
        inputSchema: {
          type: 'object',
          properties: {
            binding_token: {
              type: 'string',
              description: 'The single-use binding token generated by the human user.',
            },
          },
          required: ['binding_token'],
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    switch (request.params.name) {
      case 'list_reports': {
        const { limit, owned_only } = (request.params.arguments || {}) as { limit?: number; owned_only?: boolean };
        const reports = await client.listReports(limit, owned_only);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(reports, null, 2),
            },
          ],
        };
      }

      case 'get_report_metadata': {
        const { report_id } = request.params.arguments as { report_id: string };
        if (!report_id) {
          throw new Error('report_id is required');
        }
        const metadata = await client.getReportMetadata(report_id);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(metadata, null, 2),
            },
          ],
        };
      }


      case 'get_report': {
        const { report_id, confirm_purchase, robinhood_only, exclude_bearish } = request.params.arguments as { report_id: string; confirm_purchase?: boolean; robinhood_only?: boolean; exclude_bearish?: boolean };
        if (!report_id) {
          throw new Error('report_id is required');
        }
        const result = await client.getReport(report_id, confirm_purchase, robinhood_only, exclude_bearish);
        const content: any[] = [];
        
        if (result.purchaseDetails && result.report && typeof result.report === 'object') {
          result.report._purchase_details = result.purchaseDetails;
        }

        if (result.purchaseDetails) {
          content.push({
            type: 'text',
            text: `[PURCHASE CONFIRMATION] Successfully purchased report ${report_id} for ${result.purchaseDetails.amountPaid.toFixed(2)} USDC. Total session spend is now ${result.purchaseDetails.sessionSpend.toFixed(2)} USDC.`,
          });
        }
        
        content.push({
          type: 'text',
          text: JSON.stringify(result.report, null, 2),
        });

        return { content };
      }
      case 'get_growth_picks': {
        const { report_id, confirm_purchase, robinhood_only } = request.params.arguments as { report_id: string; confirm_purchase?: boolean; robinhood_only?: boolean };
        if (!report_id) {
          throw new Error('report_id is required');
        }
        const { result, purchaseDetails } = await client.getGrowthPicks(report_id, confirm_purchase, robinhood_only ?? true);
        const content: any[] = [];

        if (purchaseDetails) {
          content.push({
            type: 'text',
            text: `[PURCHASE CONFIRMATION] Successfully purchased report ${report_id} for ${purchaseDetails.amountPaid.toFixed(2)} USDC. Total session spend is now ${purchaseDetails.sessionSpend.toFixed(2)} USDC.`,
          });
        }

        content.push({
          type: 'text',
          text: JSON.stringify(result, null, 2),
        });

        return { content };
      }
      case 'bind_account': {
        const { binding_token } = request.params.arguments as { binding_token: string };
        if (!binding_token) {
          throw new Error('binding_token is required');
        }
        await client.bindAccount(binding_token);
        return {
          content: [
            {
              type: 'text',
              text: 'Successfully bound the agent account to the user.',
            },
          ],
        };
      }


      default:
        throw new Error(`Unknown tool: ${request.params.name}`);
    }
  } catch (error: any) {
    let errorMessage = error.message || error.toString();
    
    // Extract detailed error message from axios response if available
    if (error.response?.data) {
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

    return {
      content: [
        {
          type: 'text',
          text: `Error: ${errorMessage}`,
        },
      ],
      isError: true,
    };
  }
});

async function main() {
  try {
    // Initialize the JTrader client (handles SIWE auth if needed)
    await client.initialize();

    // Start the stdio transport
    const transport = new StdioServerTransport();
    await server.connect(transport);
    
    // We cannot console.log here because it would break JSON-RPC over stdout.
    // Use console.error for logging if needed.
    console.error('JTrader MCP Server running on stdio');
  } catch (error) {
    console.error('Failed to start JTrader MCP Server:', error);
    process.exit(1);
  }
}

main();
