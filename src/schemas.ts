import { z } from 'zod';

export const PurchaseDetailsSchema = z.object({
  amountPaid: z.number().describe('Amount paid in USDC for this report purchase.'),
  sessionSpend: z.number().describe('Cumulative USDC spent during this MCP session.'),
});

export const ReportSummarySchema = z
  .object({
    id: z.string().describe('Unique report identifier.'),
    status: z.string().nullish().describe('Report execution status (e.g. COMPLETED).'),
    report_type: z.string().nullish().describe('Report type (e.g. growth).'),
    strategy_version: z
      .string()
      .nullish()
      .describe('Strategy version tag (e.g. growth_v1 or moonshot_legacy).'),
    horizon_trading_days: z
      .number()
      .nullish()
      .describe('Target holding horizon in trading days; null for legacy moonshot reports.'),
    sectors_covered: z.array(z.string()).nullish(),
    preview_catalysts: z.array(z.string()).nullish(),
    highest_conviction_score: z.number().nullish(),
    average_confidence_score: z.number().nullish(),
    accepted_tickers_count: z.number().nullish(),
    bearish_candidates_count: z.number().nullish(),
    preview_bearish_tickers: z.array(z.string()).nullish(),
    discovery_objective: z.string().nullish(),
    price_usdc: z.number().nullish().describe('x402 USDC price to unlock the report.'),
    is_locked: z.boolean().nullish().describe('True if the report requires purchase to view.'),
    full_fetched: z.boolean().nullish(),
    created_at: z.string().nullish(),
    completed_at: z.string().nullish(),
    purchased_at: z
      .union([z.string(), z.boolean(), z.record(z.string(), z.unknown())])
      .nullish(),
  })
  .passthrough();

export const ListReportsOutputSchema = z.object({
  reports: z.array(ReportSummarySchema).describe('Research report summaries ordered newest first.'),
});

export const GrowthPickSchema = z
  .object({
    ticker: z.string(),
    sector: z.string().nullish(),
    industry: z.string().nullish(),
    rules_version: z.string().nullish(),
    score_percentile: z.number().nullish(),
    growth_score: z.number().nullish(),
    growth_rank: z.number().nullish(),
    pool_size: z.number().nullish(),
    growth_features: z.record(z.string(), z.number().nullable()).nullish(),
    price_at_selection: z.number().nullish(),
    market_cap: z.number().nullish(),
    exchange: z.string().nullish(),
    risk_rating: z.string().nullish(),
    catalyst_timeframe: z.string().nullish(),
    primary_catalyst: z.string().nullish(),
    buy_thesis: z.string().nullish(),
    valuation_context: z.string().nullish(),
    key_risks: z.array(z.string()),
  })
  .passthrough();

export const GrowthRejectionSchema = z
  .object({
    ticker: z.string(),
    rejection_reason: z.string().nullish(),
    gate_flags: z.array(z.string()),
    structural_risk: z.boolean(),
    bearish_pick: z.boolean(),
  })
  .passthrough();

export const GrowthPicksOutputSchema = z
  .object({
    report_id: z.string(),
    strategy_version: z.string(),
    is_legacy: z.boolean(),
    horizon_trading_days: z.number().nullable(),
    created_at: z.string().nullish(),
    completed_at: z.string().nullish(),
    picks: z.array(GrowthPickSchema),
    rejected: z.array(GrowthRejectionSchema),
    notes: z.array(z.string()),
    _purchase_details: PurchaseDetailsSchema.nullish(),
  })
  .passthrough();

export const PotentialOptionSetupSchema = z
  .object({
    suggested_strike: z.number().nullish(),
    suggested_expiration: z.string().nullish(),
    rationale: z.string().nullish(),
    bid_price: z.number().nullish(),
    ask_price: z.number().nullish(),
    mark_price: z.number().nullish(),
    delta: z.number().nullish(),
    days_to_expiry: z.number().nullish(),
    implied_volatility: z.number().nullish(),
    open_interest: z.number().nullish(),
    volume: z.number().nullish(),
    spread_pct: z.number().nullish(),
    premium_per_contract: z.number().nullish(),
    breakeven_price: z.number().nullish(),
    breakeven_move_pct: z.number().nullish(),
    underlying_price: z.number().nullish(),
    quoted_at: z.string().nullish(),
    instrument_id: z.string().nullish(),
  })
  .passthrough();

export const BearishWatchlistSetupSchema = z
  .object({
    ticker: z.string(),
    classification: z.string(),
    opportunity_type: z.enum(['OPTIONABLE_PUT', 'EQUITY_FADE']),
    strategy_version: z.string(),
    source: z.enum(['bearish_pass', 'growth_verdict', 'legacy']),
    play_type: z.string().nullish(),
    bearish_rank: z.number().nullish(),
    horizon: z.string().nullish(),
    recommended_action: z.string().nullish(),
    screen: z.record(z.string(), z.unknown()).nullish(),
    bearish_thesis: z.string(),
    primary_failure_mechanism: z.string(),
    target_price: z.number().nullish(),
    invalidation_price: z.number().nullish(),
    has_options: z.boolean(),
    potential_options_setup: PotentialOptionSetupSchema.nullish(),
    fundamental_context: z
      .object({
        current_price: z.number().nullish(),
        market_cap: z.number().nullish(),
        cash_equivalents: z.number().nullish(),
        total_debt: z.number().nullish(),
        runway_months: z.number().nullish(),
      })
      .passthrough(),
    market_context_notice: z.string(),
  })
  .passthrough();

export const BearishWatchlistOutputSchema = z
  .object({
    report_id: z.string(),
    setups: z.array(BearishWatchlistSetupSchema),
    _purchase_details: PurchaseDetailsSchema.nullish(),
  })
  .passthrough();

export const ReportOutputSchema = z
  .object({
    id: z.string().nullish(),
    status: z.string().nullish(),
    report_type: z.string().nullish(),
    strategy_version: z.string().nullish(),
    horizon_trading_days: z.number().nullish(),
    created_at: z.string().nullish(),
    completed_at: z.string().nullish(),
    is_locked: z.boolean().nullish(),
    research_results: z.record(z.string(), z.unknown()).nullish(),
    bearish_watchlist: z.array(BearishWatchlistSetupSchema).nullish(),
    _purchase_details: PurchaseDetailsSchema.nullish(),
  })
  .passthrough();

export const EntitlementsOutputSchema = z.object({
  owned_report_ids: z
    .array(z.string())
    .describe('IDs of research reports already owned/unlocked by this agent or bound account.'),
});

export const BindAccountOutputSchema = z.object({
  success: z.boolean(),
  message: z.string(),
});
