# jtrader-mcp

The JTrader.ai [Model Context Protocol](https://modelcontextprotocol.com/) server allows AI agents to interact with [JTrader.ai](https://jtrader.ai). This protocol supports various tools to fetch research reports and autonomously execute x402 USDC micropayments to purchase market reports.

JTrader.ai reports cover **growth** picks:

- established companies (at least $1B market cap) with real revenue growth;
- ranked by a quant growth score;
- selected to beat SPY over a fixed horizon (20 trading days for `growth_v1`).

A run accepts up to five picks and may accept fewer, or none. Reports from the retired moonshot researcher are still listed with `strategy_version: "moonshot_legacy"`.

## Features

- **List Reports**: Retrieve a list of all available research reports, newest first, with `strategy_version`, `horizon_trading_days`, `owned_only` filtering, and `cursor_id` pagination.
- **Report Metadata & Entitlements**: Inspect a report's metadata (`get_report_metadata`) or check already-owned report IDs (`check_entitlements`) without triggering payment.
- **Growth Picks**: Get a compact, trading-ready view of a report (`get_growth_picks`) with accepted picks ranked by `score_percentile`, selection price, catalyst, key risks, and rejected tickers with failed gates.
- **Bearish Watchlist**: Get a compact view of downside and put setups (`get_bearish_watchlist`) without loading the full report payload.
- **Modern MCP Protocol**: Built on `McpServer` with Zod input/output schemas, `structuredContent` alongside backwards-compatible JSON text, tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`), native MCP **Elicitation** for x402 purchase approval (with `confirm_purchase` fallback), read-only **Resources**, **Prompts**, MCP logging, and optional **Streamable HTTP** (`--http`) transport.
- **Autonomous Purchasing**: Execute an x402 compliant USDC payment using the agent's configured wallet to unlock full institutional-grade research.

## Prerequisites

- [Bun](https://bun.sh) (recommended) **or** Node.js (v22 or newer)
- A Base Mainnet wallet with USDC.
- An API Key from JTrader.ai OR an Agent Wallet Private Key for SIWX login.

## Local

To run the jtrader MCP server locally, use the following command:

```bash
# Basic usage (recommended — requires Bun)
bun x @jtrader.ai/mcp

# Alternative — works with npm/Node.js and does not require Bun
npx -y @jtrader.ai/mcp
```

This server requires environment variables to function correctly. You can configure these in your MCP client's configuration file or pass them directly in your environment.

### Environment Variables Explained

Depending on your goals, you can provide different combinations of the following keys:

- `JTRADER_WALLET_PRIVATE_KEY`: The 32-byte private key of an Ethereum wallet. **This is required if you want your agent to make purchases.** The wallet must be funded with USDC on the Base network to authorize x402 micropayments.
  > **⚠️ CRITICAL SECURITY WARNING:** JTrader.ai will **NEVER** ask for, process, transmit, or store your private key. The key never leaves your local machine. It is used exclusively by the MCP server running on your computer to cryptographically sign x402 payment payloads. **Never share your private key.**
- `JTRADER_API_KEY`: Your persistent API key generated from the JTrader.ai dashboard. This allows the agent to act on behalf of your human account to view reports you have already purchased.
- `JTRADER_REQUIRE_APPROVAL`: Set to `false` to disable the manual purchase confirmation loop. (Defaults to `true` for safety).
- `JTRADER_MAX_SPEND_LIMIT`: The maximum amount of USDC the agent is allowed to spend on a single report purchase. Set to `-1` or `0` to disable. (Defaults to `5.0`).
- `JTRADER_MAX_SESSION_SPEND`: The maximum cumulative amount of USDC the agent is allowed to spend during its entire session lifetime. (Defaults to `20.0`).

## Usage with Claude Desktop

Add the following to your `claude_desktop_config.json`. See [here](https://modelcontextprotocol.io/quickstart/user) for more details.

```json
{
  "mcpServers": {
    "jtrader": {
      "command": "bun",
      "args": [
        "x",
        "@jtrader.ai/mcp"
      ],
      "env": {
        "JTRADER_API_KEY": "jtr_live_...",
        "JTRADER_WALLET_PRIVATE_KEY": "0xYourAgentPrivateKeyHere"
      }
    }
  }
}
```

> **Don't have Bun?** Replace `"command": "bun"` with `"command": "npx"` and `"args": ["x", ...]` with `"args": ["-y", ...]` — both work identically.

## Usage with Cursor

Cursor supports standard MCP configuration. You can configure it directly through the UI. For the most up-to-date instructions, please see the [Cursor MCP Documentation](https://cursor.com/docs/mcp#installing-mcp-servers).

1. Open **Cursor Settings**
2. Navigate to **Features** > **MCP**
3. Click **+ Add New MCP Server**
4. Set the Name to `jtrader`
5. Set the Type to `command`
6. Set the Command to `bun x @jtrader.ai/mcp` (or `npx -y @jtrader.ai/mcp` if you don't have Bun installed)

*Note: Environment variables for Cursor MCP servers are inherited from the environment Cursor was launched in. You can also specify them in a `.env` file depending on your setup.*

## Usage with Antigravity CLI

To use this server with Google Antigravity, add the configuration to your global `mcp_config.json` (typically located in `~/.gemini/config/mcp_config.json` on Windows/Linux or `~/.config/gemini/mcp_config.json` on Mac). For the most up-to-date instructions, please see the [Antigravity MCP Documentation](https://antigravity.google/docs/mcp):

```json
{
  "mcpServers": {
    "jtrader": {
      "command": "bun",
      "args": [
        "x",
        "@jtrader.ai/mcp"
      ],
      "env": {
        "JTRADER_API_KEY": "jtr_live_...",
        "JTRADER_WALLET_PRIVATE_KEY": "0xYourAgentPrivateKeyHere"
      }
    }
  }
}
```

> **Don't have Bun?** Replace `"command": "bun"` with `"command": "npx"` and `"args": ["x", ...]` with `"args": ["-y", ...]` — both work identically.

## Available Tools

- `list_reports(limit?: number, owned_only?: boolean, cursor_id?: string)`: Retrieve a list of reports, newest first. Use `limit: 1` to quickly get the latest report's metadata, and `cursor_id` to paginate. Skip reports whose `strategy_version` is `moonshot_legacy` when opening new growth positions.
- `get_report_metadata(report_id: string)`: Inspect a locked report's metadata (strategy version, horizon, objective, catalysts, price) without paying.
- `check_entitlements()`: Return `{ owned_report_ids }` for reports already owned/unlocked by this agent or bound account without triggering payments.
- `get_growth_picks(report_id: string, robinhood_only?: boolean, confirm_purchase?: boolean)`: Purchase (if needed) and return the compact growth view. It returns:
  - `picks`: sorted by `score_percentile`, the growth-score percentile within the run's candidate pool (0 to 1; not a probability);
  - `rejected`: each rejected ticker with its `gate_flags`, `structural_risk`, and `bearish_pick`;
  - `strategy_version`, `horizon_trading_days` and `notes`.

  `robinhood_only` defaults to `true`. This is the recommended tool for long equity trading agents.
- `get_bearish_watchlist(report_id: string, optionable_only?: boolean, confirm_purchase?: boolean)`: Purchase (if needed) and return a compact view of downside/put setups (`{ report_id, setups }`) without loading the full report payload.
- `get_report(report_id: string, robinhood_only?: boolean, exclude_bearish?: boolean, confirm_purchase?: boolean)`: Purchase and fetch the full contents of a specific report, including every evaluated ticker and a top-level `bearish_watchlist`. If the report requires payment, the server will request approval (via MCP Elicitation if supported, or `confirm_purchase: true`) when `JTRADER_REQUIRE_APPROVAL` is enabled, or automatically authorize the x402 payment when disabled.

## Resources & Prompts

- **Read-only Resources** (never trigger payments):
  - `jtrader://reports` — latest report summaries
  - `jtrader://reports/owned` — reports already owned by this account
  - `jtrader://reports/{report_id}/metadata` — metadata preview for a specific report
  - `jtrader://entitlements` — owned report IDs
- **Prompts**:
  - `analyze_latest_growth_report` — guided workflow to inspect and summarize the latest growth picks
  - `review_bearish_watchlist` — guided workflow to review downside/put setups
  - `bind_wallet` — guided workflow to bind an agent wallet with a one-time token

## Streamable HTTP Transport (Optional)

In addition to default `stdio`, you can run the server over stateless Streamable HTTP:

```bash
bun x @jtrader.ai/mcp --http --port 3000
# Endpoint: http://127.0.0.1:3000/mcp
# Health:   http://127.0.0.1:3000/health
```

- DNS rebinding (`Host` / `Origin`) checks are enforced by default on `/mcp`.
- Set `JTRADER_MCP_AUTH_TOKEN` to require `Authorization: Bearer <token>` on `/mcp` (**mandatory** if binding to a non-loopback `--host` such as `0.0.0.0`).
- Set `JTRADER_MCP_ALLOWED_ORIGINS` (comma-separated) if browser-based clients need cross-origin access.

### About the bearish watchlist

Each entry has a `source`:

- **`bearish_pass`** (`strategy_version: "bearish_v1"`): deliberate downside picks the researcher makes after the growth run, from candidates that failed the growth screen on shrinking revenue or deep losses ($1B+ market cap, $5+ price). They are ranked by `bearish_rank` and carry a `horizon` (e.g. "20-40 trading days"), `target_price`, `invalidation_price` and the `screen` that surfaced them.
  - `opportunity_type: "OPTIONABLE_PUT"` comes with `potential_options_setup`: a reference put chosen from the live chain at selection (monthly expiry 28-75 days out, about 5% out of the money, liquidity-checked) with strike, expiration, bid/ask/mark, delta, implied volatility, open interest, volume, spread, breakeven and premium per contract. It is a snapshot from report time, not a live quote: re-check the chain before trading.
  - `opportunity_type: "EQUITY_FADE"` means no liquid put existed. Use it to avoid long exposure, or as an equity short only if your strategy and broker support it.
- **`growth_verdict`**: growth candidates the verdict flagged as structural risks (`classification: "STRUCTURAL_RISK"`). Always `EQUITY_FADE`, no put setup, and no measured track record as short signals: use them only to avoid or reduce long exposure.
- **`legacy`**: setups from retired moonshot reports.

In `get_growth_picks`, bearish-pass tickers appear in `rejected` with `bearish_pick: true` so long-only agents avoid them.
- `bind_account(binding_token: string)`: Bind the autonomous agent's wallet to a human user account using a one-time binding token.

## Binding an Agent Wallet to Your Account

To allow your autonomous agent to access reports you have purchased or to make purchases that show up on your human account, you can bind the agent's wallet to your JTrader.ai account.

### What You Need

- **Wallet Private Key**: The `JTRADER_WALLET_PRIVATE_KEY` must be configured in your MCP environment. 
- **Binding Token**: A one-time binding token generated from your JTrader.ai dashboard.
- *(Note: A `JTRADER_API_KEY` is **not** required for binding, as the agent authenticates directly using its wallet via Sign-In with X).*

### Sample Prompt

To bind the account, simply provide the token to your agent in a prompt like this:

> "Please bind your wallet to my jtrader account using the binding token: `<your_binding_token_here>`."

## Debugging the Server

To debug your server, you can use the [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector).

First, build the server:

```bash
bun run build
```

Then run the following command in your terminal:

```bash
# Start MCP Inspector and server
bun x @modelcontextprotocol/inspector node dist/index.js
```

### Instructions

1. Run the command to start the MCP Inspector.
2. Open the MCP Inspector UI in your browser and click Connect to start the MCP server.
3. You can see the list of tools and test each tool individually.
