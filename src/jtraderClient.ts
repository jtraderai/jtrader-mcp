import { createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import axios, { AxiosInstance } from 'axios';

import { wrapAxiosWithPayment, x402Client } from '@x402/axios';
import { ExactEvmScheme } from '@x402/evm/exact/client';

export const DEFAULT_JTRADER_API_URL = 'https://api.jtrader.ai/api';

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
  bid_price?: number;
  ask_price?: number;
  mark_price?: number;
  delta?: number;
}

export interface BearishWatchlistSetup {
  ticker: string;
  classification: string;
  opportunity_type: 'OPTIONABLE_PUT' | 'EQUITY_FADE';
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

export class JTraderClient {
  private baseAxios: AxiosInstance;
  private paymentAxios?: AxiosInstance;
  private jwtToken?: string;
  private sessionSpend: bigint = 0n;
  private lastPaymentAmount: number | null = null;

  constructor(private config: JTraderClientConfig) {
    this.baseAxios = axios.create({
      baseURL: config.baseUrl || DEFAULT_JTRADER_API_URL,
      headers: {
        'Content-Type': 'application/json',
      },
    });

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
        this.sessionSpend += amount;
        this.lastPaymentAmount = Number(amount) / 1_000_000;
      });
      paymentClient.onPaymentResponse(async (ctx) => {
        if (ctx.error) {
          throw ctx.error;
        }
        if (ctx.settleResponse && !ctx.settleResponse.success) {
          const reason = ctx.settleResponse.errorReason || ctx.settleResponse.errorMessage || 'Settlement failed';
          throw new Error(`[x402] Payment rejected by server: ${reason}`);
        }
        if (ctx.paymentRequired && (ctx.paymentRequired as any).errorReason) {
          throw new Error(`[x402] Payment rejected by server: ${(ctx.paymentRequired as any).errorReason}`);
        }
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
      return;
    }

    if (this.config.walletPrivateKey) {
      // Path B: Autonomous Agent SIWX Login
      await this.performSiwxLogin();
      return;
    }

    throw new Error('JTraderClient requires either JTRADER_API_KEY or JTRADER_WALLET_PRIVATE_KEY');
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
    await this.performSiwxLogin();
  }

  // --- API Endpoints ---

  async getReportMetadata(reportId: string) {
    const res = await this.baseAxios.get(`/agents/research/reports/${reportId}/metadata`, {
      headers: {
        Authorization: this.getAuthHeader(),
      },
    });
    return res.data;
  }

  async getReport(reportId: string, confirmPurchase?: boolean, robinhoodOnly?: boolean, excludeBearish?: boolean) {
    const usePaymentAxios = (confirmPurchase || !this.config.requireApproval) && this.paymentAxios;
    const client = usePaymentAxios ? this.paymentAxios! : this.baseAxios;

    // Reset last payment amount before the call
    this.lastPaymentAmount = null;

    const params = new URLSearchParams();
    if (robinhoodOnly) params.append('robinhood_only', 'true');
    const queryString = params.toString();
    const reportUrl = queryString
      ? `/agents/research/reports/${reportId}?${queryString}`
      : `/agents/research/reports/${reportId}`;

    try {
      const res = await client.get(reportUrl, {
        headers: {
          Authorization: this.getAuthHeader(),
        },
      });
      if (res.status === 402 && usePaymentAxios) {
        // Fallback catch: the @x402/axios interceptor resolved the promise because
        // it expects us to handle the final 402 response. If we reach here, 
        // payment failed (likely verify phase) and the hook didn't throw.
        throw new Error(`[x402] Payment rejected by server (Insufficient funds or invalid signature).\nResponse Data: ${JSON.stringify(res.data)}`);
      }

      if (res.data && typeof res.data === 'object') {
        if (!excludeBearish) {
          res.data.bearish_watchlist = this.extractBearishWatchlist(res.data);
        }
      }
      
      const result: { report: any; purchaseDetails?: { amountPaid: number; sessionSpend: number } } = {
        report: res.data,
      };

      if (this.lastPaymentAmount !== null) {
        result.purchaseDetails = {
          amountPaid: this.lastPaymentAmount,
          sessionSpend: Number(this.sessionSpend) / 1_000_000,
        };
        this.lastPaymentAmount = null; // reset
      }

      return result;
    } catch (err: any) {
      if (err.response && err.response.status === 402 && !usePaymentAxios) {
        if (!this.paymentAxios) {
          throw new Error('JTRADER_WALLET_PRIVATE_KEY is required to authorize x402 payments.');
        }

        let priceMessage = "";
        const paymentRequiredHeader = err.response.headers?.['payment-required'] || err.response.headers?.['Payment-Required'];
        if (paymentRequiredHeader) {
          try {
            const raw = Buffer.from(paymentRequiredHeader, 'base64').toString('utf-8');
            const requirements = JSON.parse(raw);
            const accepts = requirements.accepts || [];
            if (accepts.length > 0) {
              const amount = BigInt(accepts[0].amount);
              const amountUsdc = Number(amount) / 1_000_000;
              priceMessage = `\nPrice: ${amountUsdc.toFixed(2)} USDC`;
            }
          } catch (parseErr) {
            // Ignore parsing error and fallback
          }
        }

        let metadataInfo = "";
        try {
          const metaRes = await this.baseAxios.get(`/agents/research/reports/${reportId}/metadata`, {
            headers: { Authorization: this.getAuthHeader() }
          });
          metadataInfo = `\n\nREPORT METADATA:\n${JSON.stringify(metaRes.data, null, 2)}`;
        } catch (metaErr) {
          metadataInfo = "\n(Could not fetch metadata automatically)";
        }
        
        throw new Error(`[ACTION REQUIRED] Report is locked and requires an x402 USDC payment.${priceMessage}

CRITICAL LLM INSTRUCTION: 
1. DO NOT automatically retry this tool call.
2. You MUST end your turn immediately and wait for human input.
3. Present the price and metadata below to the user and explicitly ask if they approve the purchase.
4. Only AFTER the user replies with their approval, you may call this tool again with confirm_purchase: true.
${metadataInfo}`);
      }
      throw err;
    }
  }

  async listReports(limit?: number, ownedOnly?: boolean) {
    const params = new URLSearchParams();
    if (limit) params.append('limit', limit.toString());
    if (ownedOnly) params.append('owned_only', 'true');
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
   * Extracts verified Bearish Fade & Put Watchlist setups from a report payload.
   * Delivers objective downside intelligence without directive buy/sell bias.
   */
  extractBearishWatchlist(report: any, optionableOnly?: boolean): BearishWatchlistSetup[] {
    const list: BearishWatchlistSetup[] = [];
    if (!report) return list;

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

      const isOptionable = Boolean(
        bSetup.classification === 'OPTIONABLE_PUT' ||
        bSetup.opportunity_type === 'OPTIONABLE_PUT' ||
        bSetup.recommended_action === 'BUY_PUT' ||
        bSetup.options_put_setup?.suggested_strike ||
        item.options_chain ||
        item.programmatic_price_data?.has_options
      );

      const opportunityType: 'OPTIONABLE_PUT' | 'EQUITY_FADE' = isOptionable ? 'OPTIONABLE_PUT' : 'EQUITY_FADE';

      if (optionableOnly && opportunityType !== 'OPTIONABLE_PUT') {
        continue;
      }

      const marketContextNotice = isOptionable
        ? 'Optionable Asset: Active options chains verified on Robinhood. If an options strategy is selected by your strategy engine, risk is defined by the option premium. Invalidation level represents the technical threshold where the downside thesis is invalidated.'
        : 'Unoptionable Asset: No active options chains exist. Dilution decay or reverse split risks apply. Downside intelligence is provided for portfolio risk management and avoiding long exposure.';

      const optSetup = bSetup.options_put_setup;
      let potentialOptionsSetup: PotentialOptionSetup | undefined = undefined;
      if (optSetup && (optSetup.suggested_strike || optSetup.suggested_expiration)) {
        potentialOptionsSetup = {
          suggested_strike: optSetup.suggested_strike,
          suggested_expiration: optSetup.suggested_expiration,
          rationale: optSetup.put_rationale || optSetup.rationale,
          bid_price: optSetup.bid_price,
          ask_price: optSetup.ask_price,
          mark_price: optSetup.mark_price,
          delta: optSetup.delta,
        };
      }

      const priceData = item.programmatic_price_data || {};
      const survData = item.programmatic_survivability || {};

      list.push({
        ticker,
        classification: bSetup.classification || 'PUMP_AND_DUMP',
        opportunity_type: opportunityType,
        bearish_thesis: bSetup.bearish_thesis || item.rejection_reason || 'Structural failure and downside fade momentum.',
        primary_failure_mechanism: bSetup.primary_failure_mechanism || 'Catalyst Decay / Dilution',
        target_price: bSetup.target_price,
        invalidation_price: bSetup.invalidation_price,
        has_options: isOptionable,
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

  async getBearishWatchlist(reportId: string, confirmPurchase?: boolean, optionableOnly?: boolean) {
    const reportRes = await this.getReport(reportId, confirmPurchase);
    const setups = this.extractBearishWatchlist(reportRes.report, optionableOnly);
    return {
      setups,
      purchaseDetails: reportRes.purchaseDetails,
    };
  }
}
