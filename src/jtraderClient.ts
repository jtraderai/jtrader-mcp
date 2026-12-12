import { createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import axios, { AxiosInstance } from 'axios';

import { wrapAxiosWithPayment, x402Client } from '@x402/axios';
import { ExactEvmScheme } from '@x402/evm/exact/client';

export const DEFAULT_JTRADER_API_URL = 'https://api.jtrader.ai/api';

/**
 * Strictly parses a numeric USDC spend limit from an environment variable.
 * Fails closed on non-numeric typos (e.g. "$5") instead of silently disabling limits.
 * Explicit `0` or negative values (e.g. `-1`) intentionally disable the cap.
 */
export function parseSpendLimitEnv(
  raw: string | undefined,
  defaultValue: number,
  envName: string
): number {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    throw new Error(`Invalid ${envName} value "${raw}": expected a plain number (e.g. 5.0 or -1 to disable).`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid ${envName} value "${raw}": must be finite.`);
  }
  return parsed;
}

export interface JTraderClientConfig {
  baseUrl?: string;
  apiKey?: string;
  walletPrivateKey?: `0x${string}`;
  bindingToken?: string;
  requireApproval?: boolean;
  maxSpendLimit?: number;
  maxSessionSpend?: number;
  network?: string;
}

export interface PotentialOptionSetup {
  suggested_strike?: number;
  suggested_expiration?: string;
  rationale?: string;
  /** Quote at selection time (a reference from the live chain, not a live price). */
  bid_price?: number;
  ask_price?: number;
  mark_price?: number;
  delta?: number;
  days_to_expiry?: number;
  implied_volatility?: number;
  open_interest?: number;
  volume?: number;
  /** (ask - bid) / mark, in percent. */
  spread_pct?: number;
  /** Mark x 100: the most one contract can lose. */
  premium_per_contract?: number;
  breakeven_price?: number;
  /** Move in the underlying needed to reach breakeven at expiry, in percent (negative = down). */
  breakeven_move_pct?: number;
  underlying_price?: number;
  quoted_at?: string;
  instrument_id?: string;
}

/** Strategy tag of picks made by the researcher's bearish pass (downside setups after the growth run). */
export const BEARISH_STRATEGY_VERSION = 'bearish_v1';

/** Strategy tag of pre-cutover moonshot reports (also the API's default for reports without a tag). */
export const LEGACY_STRATEGY_VERSION = 'moonshot_legacy';
/** Holding horizon growth picks are selected and scored for, used when the API does not send one. */
export const DEFAULT_GROWTH_HORIZON_TRADING_DAYS = 20;

export interface GrowthPick {
  ticker: string;
  sector?: string;
  industry?: string;
  /** Researcher rules version the pick was screened under (the result's rules_version). */
  rules_version?: string;
  /** Growth-score percentile within the run's candidate pool (0..1, 1 = best). This is the report's confidence_score. */
  score_percentile?: number;
  growth_score?: number;
  /** 1-based position in the run's ranked pool. */
  growth_rank?: number;
  /** Total number of candidates in the run's ranked pool. */
  pool_size?: number;
  growth_features?: Record<string, number | null>;
  /** Last price the researcher saw when it accepted the pick. */
  price_at_selection?: number;
  market_cap?: number;
  exchange?: string;
  risk_rating?: string;
  catalyst_timeframe?: string;
  primary_catalyst?: string;
  buy_thesis?: string;
  valuation_context?: string;
  key_risks: string[];
}

export interface GrowthRejection {
  ticker: string;
  rejection_reason?: string;
  /** Mechanical gates the ticker failed (e.g. small_cap, low_growth, extended_runup); empty for judgment rejections. */
  gate_flags: string[];
  /** True when the researcher flagged a structural risk (see the structural-risk watchlist). */
  structural_risk: boolean;
  /** True when the bearish pass picked this ticker as a downside setup (see bearish_watchlist in get_report). */
  bearish_pick: boolean;
}

export interface GrowthPicksResult {
  report_id: string;
  strategy_version: string;
  is_legacy: boolean;
  horizon_trading_days: number | null;
  created_at?: string;
  completed_at?: string;
  /** Accepted picks, best score percentile first. */
  picks: GrowthPick[];
  rejected: GrowthRejection[];
  notes: string[];
}

export interface BearishWatchlistSetup {
  ticker: string;
  classification: string;
  /**
   * OPTIONABLE_PUT only when the report itself produced a put setup; EQUITY_FADE otherwise (including every growth
   * structural-risk flag, whether or not the ticker has listed options).
   */
  opportunity_type: 'OPTIONABLE_PUT' | 'EQUITY_FADE';
  /** The setup's own strategy: bearish_v1 for bearish-pass picks, otherwise the report's (growth_v1 / moonshot_legacy). */
  strategy_version: string;
  /**
   * Where the setup came from: "bearish_pass" (a deliberate downside pick, ranked by bearish_rank),
   * "growth_verdict" (a growth candidate the verdict flagged as a structural risk) or "legacy" (moonshot reports).
   */
  source: 'bearish_pass' | 'growth_verdict' | 'legacy';
  /** "options_put" or "equity_fade" when the report says so. */
  play_type?: string;
  /** 1 = the bearish pass's strongest downside setup in this report. */
  bearish_rank?: number;
  /** Holding window the downside thesis targets (e.g. "20-40 trading days"). */
  horizon?: string;
  recommended_action?: string;
  /** The bearish-pass screen that surfaced the ticker (revenue_growth, operating_margin, runup_10d_pct, reasons, ...). */
  screen?: Record<string, unknown>;
  bearish_thesis: string;
  primary_failure_mechanism: string;
  target_price?: number;
  invalidation_price?: number;
  has_options: boolean;
  potential_options_setup?: PotentialOptionSetup;
  fundamental_context: {
    current_price?: number;
    market_cap?: number;
    cash_equivalents?: number;
    total_debt?: number;
    runway_months?: number;
  };
  market_context_notice: string;
}

export interface PurchaseDetails {
  amountPaid: number;
  sessionSpend: number;
}

export class PaymentRequiredError extends Error {
  readonly reportId: string;
  readonly priceUsdc: number | null;
  readonly metadata: any | null;
  readonly network: string;

  constructor(params: {
    reportId: string;
    priceUsdc: number | null;
    metadata: any | null;
    network: string;
    message: string;
  }) {
    super(params.message);
    this.name = 'PaymentRequiredError';
    this.reportId = params.reportId;
    this.priceUsdc = params.priceUsdc;
    this.metadata = params.metadata;
    this.network = params.network;
  }
}

export class JTraderClient {
  private baseAxios: AxiosInstance;
  private paymentAxios?: AxiosInstance;
  private jwtToken?: string;
  private sessionSpend: bigint = 0n;
  private pendingPaymentAmount: bigint | null = null;
  private lastPaymentAmount: number | null = null;
  private initialized: boolean = false;
  private initPromise: Promise<void> | null = null;
  private paymentQueue: Promise<unknown> = Promise.resolve();

  constructor(private config: JTraderClientConfig) {
    this.baseAxios = axios.create({
      baseURL: config.baseUrl || DEFAULT_JTRADER_API_URL,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (config.maxSpendLimit !== undefined && !Number.isFinite(config.maxSpendLimit)) {
      throw new Error(`Invalid maxSpendLimit: expected a finite number, got ${config.maxSpendLimit}`);
    }
    if (config.maxSessionSpend !== undefined && !Number.isFinite(config.maxSessionSpend)) {
      throw new Error(`Invalid maxSessionSpend: expected a finite number, got ${config.maxSessionSpend}`);
    }

    if (config.walletPrivateKey) {
      const account = privateKeyToAccount(config.walletPrivateKey);
      
      const paymentClient = new x402Client();
      paymentClient.register('eip155:*', new ExactEvmScheme(account));

      const expectedNetwork = config.network === 'base-sepolia' ? 'eip155:84532' : 'eip155:8453';
      const maxSpendLimitBigInt = config.maxSpendLimit && config.maxSpendLimit > 0 
        ? BigInt(Math.floor(config.maxSpendLimit * 1_000_000)) 
        : -1n;
      const maxSessionSpendBigInt = config.maxSessionSpend && config.maxSessionSpend > 0 
        ? BigInt(Math.floor(config.maxSessionSpend * 1_000_000)) 
        : -1n;

      paymentClient.registerPolicy((version, reqs) => {
        return reqs.filter(req => {
          if (req.network !== expectedNetwork) return false;

          const amount = BigInt(req.amount);
          
          if (maxSpendLimitBigInt !== -1n && amount > maxSpendLimitBigInt) {
            console.error(`[x402] Rejected: Amount ${amount} exceeds max spend limit ${maxSpendLimitBigInt}`);
            return false;
          }

          if (maxSessionSpendBigInt !== -1n && (this.sessionSpend + amount) > maxSessionSpendBigInt) {
            console.error(`[x402] Rejected: Amount ${amount} would exceed max session spend ${maxSessionSpendBigInt}`);
            return false;
          }

          return true;
        });
      });

      paymentClient.onAfterPaymentCreation(async (ctx) => {
        const amount = BigInt(ctx.selectedRequirements.amount);
        this.pendingPaymentAmount = amount;
        this.sessionSpend += amount;
        this.lastPaymentAmount = Number(amount) / 1_000_000;
      });
      paymentClient.onPaymentResponse(async (ctx) => {
        if (ctx.error) {
          this.rollbackPendingPayment();
          throw ctx.error;
        }
        if (ctx.settleResponse && !ctx.settleResponse.success) {
          this.rollbackPendingPayment();
          const reason = ctx.settleResponse.errorReason || ctx.settleResponse.errorMessage || 'Settlement failed';
          throw new Error(`[x402] Payment rejected by server: ${reason}`);
        }
        if (ctx.paymentRequired && (ctx.paymentRequired as any).errorReason) {
          this.rollbackPendingPayment();
          throw new Error(`[x402] Payment rejected by server: ${(ctx.paymentRequired as any).errorReason}`);
        }
        this.pendingPaymentAmount = null;
      });

      this.paymentAxios = wrapAxiosWithPayment(axios.create({
        baseURL: config.baseUrl || DEFAULT_JTRADER_API_URL,
        headers: {
          'Content-Type': 'application/json',
        },
      }), paymentClient);
    }

    this.setupInterceptors();
  }

  private rollbackPendingPayment() {
    if (this.pendingPaymentAmount !== null) {
      this.sessionSpend = this.sessionSpend >= this.pendingPaymentAmount
        ? this.sessionSpend - this.pendingPaymentAmount
        : 0n;
      this.pendingPaymentAmount = null;
      this.lastPaymentAmount = null;
    }
  }

  private runSerializedPayment<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.paymentQueue.then(fn, fn);
    this.paymentQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  requiresApproval(): boolean {
    return this.config.requireApproval !== false;
  }

  hasWallet(): boolean {
    return Boolean(this.config.walletPrivateKey);
  }

  getNetwork(): string {
    return this.config.network || 'base';
  }

  private setupInterceptors() {
    const setupAuthRetry = (axiosInstance: AxiosInstance) => {
      axiosInstance.interceptors.response.use(
        (response) => response,
        async (error) => {
          const originalRequest = error.config;
          
          if (
            error.response &&
            error.response.status === 401 &&
            !originalRequest._retry &&
            this.config.walletPrivateKey &&
            !this.config.apiKey &&
            !originalRequest.url?.includes('/agents/auth/')
          ) {
            originalRequest._retry = true;
            try {
              console.error('[Auth] SIWX JWT token expired or invalid. Re-authenticating...');
              await this.performSiwxLogin();
              
              // Update the authorization header
              originalRequest.headers['Authorization'] = this.getAuthHeader();
              
              // Retry the request
              return axiosInstance(originalRequest);
            } catch (loginError) {
              console.error('[Auth] Failed to re-authenticate via SIWX:', loginError);
              return Promise.reject(error); // Return original error
            }
          }
          return Promise.reject(error);
        }
      );
    };

    setupAuthRetry(this.baseAxios);
    if (this.paymentAxios) {
      setupAuthRetry(this.paymentAxios);
    }
  }

  /**
   * Initializes the client. If using Path B (Wallet Private Key),
   * this will perform the SIWX login to get a JWT.
   */
  async initialize() {
    if (this.config.apiKey) {
      // Path A: Use Persistent API Key directly
      this.initialized = true;
      return;
    }

    if (this.config.walletPrivateKey) {
      // Path B: Autonomous Agent SIWX Login
      await this.performSiwxLogin();
      this.initialized = true;
      return;
    }

    throw new Error('JTraderClient requires either JTRADER_API_KEY or JTRADER_WALLET_PRIVATE_KEY');
  }

  /**
   * Lazy, idempotent initialization safe to invoke concurrently before API calls.
   * Clears failed attempts so subsequent calls can retry after transient errors.
   */
  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.initialize().catch((err) => {
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  private getAuthHeader(): string {
    if (this.config.apiKey) {
      return `Bearer ${this.config.apiKey}`;
    }
    if (this.jwtToken) {
      return `Bearer ${this.jwtToken}`;
    }
    return '';
  }

  private async performSiwxLogin() {
    if (!this.config.walletPrivateKey) return;

    const account = privateKeyToAccount(this.config.walletPrivateKey);

    // 1. Fetch nonce
    const nonceRes = await this.baseAxios.get('/agents/auth/nonce');
    const nonce = nonceRes.data.nonce;

    // 2. Construct SIWE Message
    const baseUrl = this.config.baseUrl || DEFAULT_JTRADER_API_URL;
    const domain = new URL(baseUrl).hostname;
    const uri = baseUrl;
    const chainId = this.config.network === 'base-sepolia' ? baseSepolia.id : base.id;
    const issuedAt = new Date().toISOString();
    
    const statement = 'Sign in with X to JTrader.ai';
    const message = `${domain} wants you to sign in with your Ethereum account:\n${account.address}\n\n${statement}\n\nURI: ${uri}\nVersion: 1\nChain ID: ${chainId}\nNonce: ${nonce}\nIssued At: ${issuedAt}`;

    // 3. Sign the message
    const signature = await account.signMessage({ message });

    // 4. Submit to login
    const payload: any = {
      message,
      signature,
    };
    if (this.config.bindingToken) {
      payload.binding_token = this.config.bindingToken;
    }

    const loginRes = await this.baseAxios.post('/agents/auth/siwx-login', payload);
    this.jwtToken = loginRes.data.access_token || loginRes.data.token;
    
    // Clear the binding token after a successful login so it isn't sent again on token refresh.
    if (this.config.bindingToken) {
      delete this.config.bindingToken;
    }
  }

  async bindAccount(token: string) {
    if (!this.config.walletPrivateKey) {
      throw new Error('JTRADER_WALLET_PRIVATE_KEY is required to bind an autonomous agent account.');
    }
    this.config.bindingToken = token;
    try {
      await this.performSiwxLogin();
      this.initialized = true;
    } finally {
      delete this.config.bindingToken;
    }
  }

  // --- API Endpoints ---

  async getEntitlements(): Promise<{ owned_report_ids: string[] }> {
    const res = await this.baseAxios.get('/agents/entitlements', {
      headers: {
        Authorization: this.getAuthHeader(),
      },
    });
    return res.data;
  }

  async getReportMetadata(reportId: string) {
    const encodedId = encodeURIComponent(reportId);
    const res = await this.baseAxios.get(`/agents/research/reports/${encodedId}/metadata`, {
      headers: {
        Authorization: this.getAuthHeader(),
      },
    });
    return res.data;
  }

  async getReport(reportId: string, confirmPurchase?: boolean, robinhoodOnly?: boolean, excludeBearish?: boolean) {
    const usePaymentAxios = Boolean((confirmPurchase || !this.requiresApproval()) && this.paymentAxios);
    const encodedId = encodeURIComponent(reportId);
    const execute = async () => {
      const client = usePaymentAxios ? this.paymentAxios! : this.baseAxios;

      // Only reset payment tracking inside the serialized payment path so unpaid calls never clobber an in-flight payment
      if (usePaymentAxios) {
        this.lastPaymentAmount = null;
        this.pendingPaymentAmount = null;
      }

      const params = new URLSearchParams();
      if (robinhoodOnly) params.append('robinhood_only', 'true');
      const queryString = params.toString();
      const reportUrl = queryString
        ? `/agents/research/reports/${encodedId}?${queryString}`
        : `/agents/research/reports/${encodedId}`;

      try {
        const res = await client.get(reportUrl, {
          headers: {
            Authorization: this.getAuthHeader(),
          },
        });
        if (res.status === 402 && usePaymentAxios) {
          this.rollbackPendingPayment();
          // Fallback catch: the @x402/axios interceptor resolved the promise because
          // it expects us to handle the final 402 response. If we reach here, 
          // payment failed (likely verify phase) and the hook didn't throw.
          throw new Error(`[x402] Payment rejected by server (Insufficient funds or invalid signature).\nResponse Data: ${JSON.stringify(res.data)}`);
        }

        if (usePaymentAxios) {
          this.pendingPaymentAmount = null;
        }

        if (res.data && typeof res.data === 'object') {
          if (!excludeBearish) {
            res.data.bearish_watchlist = this.extractBearishWatchlist(res.data);
          }
        }
        
        const result: { report: any; purchaseDetails?: PurchaseDetails } = {
          report: res.data,
        };

        if (usePaymentAxios && this.lastPaymentAmount !== null) {
          result.purchaseDetails = {
            amountPaid: this.lastPaymentAmount,
            sessionSpend: Number(this.sessionSpend) / 1_000_000,
          };
          this.lastPaymentAmount = null; // reset
        }

        return result;
      } catch (err: any) {
        if (usePaymentAxios) {
          this.rollbackPendingPayment();
        }
        if (err.response && err.response.status === 402 && !usePaymentAxios) {
          if (!this.paymentAxios) {
            throw new Error('JTRADER_WALLET_PRIVATE_KEY is required to authorize x402 payments.');
          }

          let priceUsdc: number | null = null;
          let priceMessage = "";
          const paymentRequiredHeader = err.response.headers?.['payment-required'] || err.response.headers?.['Payment-Required'];
          if (paymentRequiredHeader) {
            try {
              const raw = Buffer.from(paymentRequiredHeader, 'base64').toString('utf-8');
              const requirements = JSON.parse(raw);
              const accepts = requirements.accepts || [];
              if (accepts.length > 0) {
                const amount = BigInt(accepts[0].amount);
                priceUsdc = Number(amount) / 1_000_000;
                priceMessage = `\nPrice: ${priceUsdc.toFixed(2)} USDC`;
              }
            } catch (parseErr) {
              // Ignore parsing error and fallback
            }
          }

          let metadata: any | null = null;
          let metadataInfo = "";
          try {
            const metaRes = await this.baseAxios.get(`/agents/research/reports/${encodedId}/metadata`, {
              headers: { Authorization: this.getAuthHeader() }
            });
            metadata = metaRes.data;
            metadataInfo = `\n\nREPORT METADATA:\n${JSON.stringify(metaRes.data, null, 2)}`;
          } catch (metaErr) {
            metadataInfo = "\n(Could not fetch metadata automatically)";
          }
          
          throw new PaymentRequiredError({
            reportId,
            priceUsdc,
            metadata,
            network: this.getNetwork(),
            message: `[ACTION REQUIRED] Report is locked and requires an x402 USDC payment.${priceMessage}

CRITICAL LLM INSTRUCTION: 
1. DO NOT automatically retry this tool call.
2. You MUST end your turn immediately and wait for human input.
3. Present the price and metadata below to the user and explicitly ask if they approve the purchase.
4. Only AFTER the user replies with their approval, you may call this tool again with confirm_purchase: true.
${metadataInfo}`,
          });
        }
        throw err;
      }
    };

    return usePaymentAxios ? this.runSerializedPayment(execute) : execute();
  }

  async listReports(limit?: number, ownedOnly?: boolean, cursorId?: string) {
    const params = new URLSearchParams();
    if (limit) params.append('limit', limit.toString());
    if (ownedOnly) params.append('owned_only', 'true');
    if (cursorId) params.append('cursor_id', cursorId);
    const queryString = params.toString();
    
    const url = queryString ? `/agents/research/reports?${queryString}` : `/agents/research/reports`;
    const res = await this.baseAxios.get(url, {
      headers: {
        Authorization: this.getAuthHeader(),
      },
    });
    return res.data;
  }

  async purchaseReport(reportId: string) {
    return this.getReport(reportId);
  }

  /**
   * Extracts the structural-risk / bearish watchlist from a report payload.
   * The opportunity type comes from the report's own setup: listed options alone never turn a flag into a put play.
   */
  extractBearishWatchlist(report: any, optionableOnly?: boolean): BearishWatchlistSetup[] {
    const list: BearishWatchlistSetup[] = [];
    if (!report) return list;
    const strategyVersion = report.strategy_version || LEGACY_STRATEGY_VERSION;

    // Gather all candidate items from structured_data.rejected_tickers and research_results
    const items: any[] = [];
    if (Array.isArray(report.structured_data?.rejected_tickers)) {
      items.push(...report.structured_data.rejected_tickers);
    }
    if (report.research_results && typeof report.research_results === 'object') {
      for (const [ticker, data] of Object.entries(report.research_results)) {
        if (data && typeof data === 'object') {
          items.push({ ticker, ...(data as any) });
        }
      }
    }

    const seenTickers = new Set<string>();

    for (const item of items) {
      const ticker = item.ticker || item.symbol;
      if (!ticker || seenTickers.has(ticker)) continue;

      const sd = item.structured_data || {};
      const bSetup = item.bearish_setup || sd.bearish_setup;
      if (!bSetup || !bSetup.is_bearish_candidate) continue;

      seenTickers.add(ticker);

      // A put play only when the report itself proposed one. Growth structural-risk flags are EQUITY_FADE by design.
      const isExplicitEquityFade = bSetup.opportunity_type === 'EQUITY_FADE';
      const isReportPutSetup =
        !isExplicitEquityFade &&
        Boolean(
          bSetup.classification === 'OPTIONABLE_PUT' ||
            bSetup.opportunity_type === 'OPTIONABLE_PUT' ||
            bSetup.recommended_action === 'BUY_PUT' ||
            bSetup.options_put_setup?.suggested_strike
        );
      const hasListedOptions = Boolean(
        isReportPutSetup || item.options_chain || item.programmatic_price_data?.has_options
      );

      const opportunityType: 'OPTIONABLE_PUT' | 'EQUITY_FADE' = isReportPutSetup ? 'OPTIONABLE_PUT' : 'EQUITY_FADE';

      if (optionableOnly && opportunityType !== 'OPTIONABLE_PUT') {
        continue;
      }

      const itemStrategy: string = item.strategy_version || strategyVersion;
      const isBearishPass =
        bSetup.source === 'bearish_pass' || item.research_pass === 'bearish' || itemStrategy === BEARISH_STRATEGY_VERSION;
      const source: BearishWatchlistSetup['source'] = isBearishPass
        ? 'bearish_pass'
        : itemStrategy === LEGACY_STRATEGY_VERSION
          ? 'legacy'
          : 'growth_verdict';
      const isStructuralRisk = bSetup.classification === 'STRUCTURAL_RISK';
      let marketContextNotice =
        'Equity Fade: No put setup was produced for this ticker. Downside intelligence is provided for portfolio risk management and avoiding long exposure.';
      if (isBearishPass && isReportPutSetup) {
        marketContextNotice =
          "Bearish Pass Put Setup: The researcher's bearish pass picked this ticker as a downside setup and chose a reference put from the live chain at selection (monthly expiry, about 5% out of the money, liquidity-checked). The quote is a snapshot, not a live price: re-check the chain before acting. Max loss is the premium. The thesis targets the stated horizon; invalidation_price is where it breaks. Bearish-pass picks are tracked separately from growth picks and have a short track record.";
      } else if (isBearishPass) {
        marketContextNotice =
          "Bearish Pass Equity Fade: The researcher's bearish pass picked this ticker as a downside setup, but no liquid put was available. Use it to avoid or reduce long exposure, or as an equity short only if your strategy and broker support shorting. invalidation_price is where the thesis breaks.";
      } else if (isReportPutSetup) {
        marketContextNotice =
          'Optionable Asset: The report produced a put setup for this ticker. If an options strategy is selected by your strategy engine, risk is defined by the option premium. Invalidation level represents the technical threshold where the downside thesis is invalidated.';
      } else if (isStructuralRisk) {
        marketContextNotice =
          'Structural Risk Flag: The growth researcher rejected this ticker and flagged a structural risk. No put setup was produced and these flags have no measured track record as short signals. Use it to avoid or reduce long exposure, not to open bearish positions.';
      }

      const optSetup = bSetup.options_put_setup;
      let potentialOptionsSetup: PotentialOptionSetup | undefined = undefined;
      if (optSetup && (optSetup.suggested_strike || optSetup.suggested_expiration)) {
        // The bearish pass stores bid/ask/mark; legacy reports used bid_price/ask_price/mark_price.
        potentialOptionsSetup = {
          suggested_strike: optSetup.suggested_strike,
          suggested_expiration: optSetup.suggested_expiration,
          rationale: optSetup.put_rationale || optSetup.rationale,
          bid_price: optSetup.bid ?? optSetup.bid_price,
          ask_price: optSetup.ask ?? optSetup.ask_price,
          mark_price: optSetup.mark ?? optSetup.mark_price,
          delta: optSetup.delta,
          days_to_expiry: optSetup.days_to_expiry,
          implied_volatility: optSetup.implied_volatility,
          open_interest: optSetup.open_interest,
          volume: optSetup.volume,
          spread_pct: optSetup.spread_pct,
          premium_per_contract: optSetup.premium_per_contract,
          breakeven_price: optSetup.breakeven_price,
          breakeven_move_pct: optSetup.breakeven_move_pct,
          underlying_price: optSetup.underlying_price,
          quoted_at: optSetup.quoted_at,
          instrument_id: optSetup.instrument_id,
        };
      }

      const priceData = item.programmatic_price_data || {};
      const survData = item.programmatic_survivability || {};

      list.push({
        ticker,
        classification: bSetup.classification || 'UNCLASSIFIED',
        opportunity_type: opportunityType,
        strategy_version: itemStrategy,
        source,
        play_type: bSetup.play_type,
        bearish_rank: item.bearish_rank ?? bSetup.screen?.rank,
        horizon: bSetup.horizon,
        recommended_action: bSetup.recommended_action,
        screen: bSetup.screen ?? undefined,
        bearish_thesis: bSetup.bearish_thesis || item.rejection_reason || 'No thesis provided.',
        primary_failure_mechanism: bSetup.primary_failure_mechanism || 'Unspecified',
        target_price: bSetup.target_price,
        invalidation_price: bSetup.invalidation_price,
        has_options: hasListedOptions,
        potential_options_setup: potentialOptionsSetup,
        fundamental_context: {
          current_price: priceData.currentPrice ?? item.current_price,
          market_cap: priceData.marketCap ?? item.market_cap,
          cash_equivalents: item.latest_cash_usd ?? survData.cash ?? item.cash_equivalents,
          total_debt: item.total_debt_usd ?? survData.debt ?? item.total_debt,
          runway_months: item.estimated_runway_months ?? survData.runway_months ?? item.runway_months,
        },
        market_context_notice: marketContextNotice,
      });
    }

    return list;
  }

  /**
   * Builds the compact growth view of a report: accepted picks (best score percentile first) with the fields a
   * trading strategy needs, plus rejected tickers with their gate flags as an avoid list.
   */
  extractGrowthPicks(report: any): GrowthPicksResult {
    const payload = report || {};
    const strategyVersion: string = payload.strategy_version || LEGACY_STRATEGY_VERSION;
    const isLegacy = strategyVersion === LEGACY_STRATEGY_VERSION;
    let horizon: number | null = isLegacy ? null : DEFAULT_GROWTH_HORIZON_TRADING_DAYS;
    if (payload.horizon_trading_days !== undefined) {
      horizon = payload.horizon_trading_days;
    }

    const picks: GrowthPick[] = [];
    const rejected: GrowthRejection[] = [];
    const results = payload.research_results && typeof payload.research_results === 'object' ? payload.research_results : {};

    for (const [ticker, raw] of Object.entries(results)) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as any;
      const sd = item.structured_data || {};
      if (item.accepted) {
        picks.push({
          ticker,
          sector: item.sector,
          industry: item.industry,
          rules_version: typeof item.rules_version === 'string' ? item.rules_version : undefined,
          score_percentile: item.confidence_score,
          growth_score: item.growth_score,
          growth_rank: typeof item.growth_rank === 'number' ? item.growth_rank : undefined,
          pool_size: typeof item.pool_size === 'number' ? item.pool_size : undefined,
          growth_features: item.growth_features,
          price_at_selection: item.current_price ?? item.programmatic_price_data?.currentPrice ?? sd.price,
          market_cap: item.market_cap ?? sd.market_cap,
          exchange: item.exchange,
          risk_rating: sd.risk_rating ?? item.risk_rating,
          catalyst_timeframe: sd.catalyst_timeframe,
          primary_catalyst: sd.primary_catalyst,
          buy_thesis: sd.buy_thesis,
          valuation_context: sd.valuation_context,
          key_risks: Array.isArray(sd.key_risks) ? sd.key_risks : [],
        });
        continue;
      }
      const bSetup = item.bearish_setup || sd.bearish_setup || {};
      const bearishPick =
        item.strategy_version === BEARISH_STRATEGY_VERSION || item.research_pass === 'bearish' || bSetup.source === 'bearish_pass';
      rejected.push({
        ticker,
        rejection_reason: item.rejection_reason,
        gate_flags: Array.isArray(item.gate_flags) ? item.gate_flags : [],
        structural_risk: Boolean(bSetup.is_bearish_candidate),
        bearish_pick: bearishPick,
      });
    }

    const percentileOrLowest = (p: GrowthPick) => (typeof p.score_percentile === 'number' ? p.score_percentile : -1);
    picks.sort((a, b) => percentileOrLowest(b) - percentileOrLowest(a));

    const notes: string[] = [];
    if (isLegacy) {
      notes.push(
        'Legacy moonshot report: these picks were not selected with the growth gates or quant score, and score_percentile is the old LLM conviction. Do not size or time growth positions from it.'
      );
    } else {
      notes.push(
        `Picks target excess return vs SPY over ${horizon ?? DEFAULT_GROWTH_HORIZON_TRADING_DAYS} trading days. score_percentile ranks the pick within this run's candidate pool; it is not a probability.`
      );
    }
    if (picks.length === 0) {
      notes.push('No ticker passed the gates and verdict in this run. That is a valid outcome, not an error.');
    }

    return {
      report_id: payload.id,
      strategy_version: strategyVersion,
      is_legacy: isLegacy,
      horizon_trading_days: horizon,
      created_at: payload.created_at,
      completed_at: payload.completed_at,
      picks,
      rejected,
      notes,
    };
  }

  async getGrowthPicks(reportId: string, confirmPurchase?: boolean, robinhoodOnly?: boolean) {
    const reportRes = await this.getReport(reportId, confirmPurchase, robinhoodOnly, true);
    const result = this.extractGrowthPicks({
      ...reportRes.report,
      id: reportRes.report?.id || reportId,
    });
    return {
      result,
      purchaseDetails: reportRes.purchaseDetails,
    };
  }

  async getBearishWatchlist(reportId: string, confirmPurchase?: boolean, optionableOnly?: boolean) {
    const reportRes = await this.getReport(reportId, confirmPurchase);
    const setups = this.extractBearishWatchlist(reportRes.report, optionableOnly);
    return {
      setups,
      purchaseDetails: reportRes.purchaseDetails,
    };
  }
}
