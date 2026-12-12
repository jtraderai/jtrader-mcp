import { describe, it, expect, mock, beforeEach, spyOn } from 'bun:test';
const vi = {
  fn: mock,
  mock: mock.module,
  clearAllMocks: () => mock.restore(),
  spyOn: spyOn
};
import { JTraderClient, DEFAULT_JTRADER_API_URL, PaymentRequiredError, parseSpendLimitEnv } from '../jtraderClient.js';
import axios from 'axios';

// Mock viem and @x402/axios
vi.mock('viem/accounts', () => ({
  privateKeyToAccount: vi.fn().mockReturnValue({
    address: '0x123',
    signMessage: vi.fn().mockResolvedValue('0xsignature'),
  }),
}));

vi.mock('@x402/evm/exact/client', () => ({
  ExactEvmScheme: vi.fn(),
}));

const mockRegisterPolicy = vi.fn();
const mockOnAfterPaymentCreation = vi.fn();
const mockOnPaymentResponse = vi.fn();

vi.mock('@x402/axios', () => {
  return {
    wrapAxiosWithPayment: vi.fn().mockReturnValue({
      get: vi.fn(),
      interceptors: { response: { use: vi.fn() } }
    }),
    x402Client: class MockX402Client {
      register = vi.fn();
      registerPolicy = mockRegisterPolicy;
      onAfterPaymentCreation = mockOnAfterPaymentCreation;
      onPaymentResponse = mockOnPaymentResponse;
    },
  };
});

describe('JTraderClient', () => {
  const MOCK_PRIVATE_KEY = '0x1234567890123456789012345678901234567890123456789012345678901234';

  beforeEach(() => {
    vi.clearAllMocks();
    mockRegisterPolicy.mockClear();
    mockOnAfterPaymentCreation.mockClear();
    mockOnPaymentResponse.mockClear();
  });

  describe('Policies', () => {
    it('should filter payment requirements exceeding maxSpendLimit', () => {
      new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
        maxSpendLimit: 5.0, // 5 USDC = 5_000_000n
        network: 'base-sepolia'
      });

      const policy = mockRegisterPolicy.mock.calls[0][0];

      const reqs = [
        { amount: '4000000', network: 'eip155:84532' }, // Allowed (4 USDC)
        { amount: '6000000', network: 'eip155:84532' }, // Blocked (6 USDC)
      ];

      const filtered = policy(1, reqs as any);
      expect(filtered).toHaveLength(1);
      expect(filtered[0].amount).toBe('4000000');
    });

    it('should filter payment requirements exceeding maxSessionSpend', () => {
      new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
        maxSessionSpend: 10.0, // 10 USDC
        network: 'base-sepolia'
      });

      const policy = mockRegisterPolicy.mock.calls[0][0];
      const afterCreationHook = mockOnAfterPaymentCreation.mock.calls[0][0];

      // Simulate 8 USDC spend
      afterCreationHook({
        selectedRequirements: { amount: '8000000' }
      });

      // Now try to spend 3 USDC more (total 11)
      const reqs = [
        { amount: '3000000', network: 'eip155:84532' }, // Blocked
      ];

      const filtered = policy(1, reqs as any);
      expect(filtered).toHaveLength(0);
    });

    it('should filter payment requirements with mismatched networks', () => {
      new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
        network: 'base'
      });

      const policy = mockRegisterPolicy.mock.calls[0][0];

      const reqs = [
        { amount: '1000000', network: 'eip155:8453' }, // Base Mainnet (Allowed)
        { amount: '1000000', network: 'eip155:84532' }, // Base Sepolia (Blocked)
      ];

      const filtered = policy(1, reqs as any);
      expect(filtered).toHaveLength(1);
      expect(filtered[0].network).toBe('eip155:8453');
    });
  });

  describe('Report Fetching', () => {
    it('should return wrapped report if fetch succeeds without payment', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const reportData = { id: 'report-1', content: 'Premium content' };
      const mockBaseAxiosGet = vi.fn().mockResolvedValue({
        data: reportData,
      });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet };

      const res = await client.getReport('report-1');
      expect(res).toEqual({ report: reportData });
    });

    it('should throw an explicit error if requireApproval is true and 402 is returned on getReport, extracting price if header is present', async () => {
      const client = new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
        requireApproval: true,
      });

      // 402 with base64 encoded requirements containing accepts[0].amount = 5000000 (5 USDC)
      const mockPaymentRequired = {
        accepts: [
          { amount: '5000000' }
        ]
      };
      const encodedHeader = Buffer.from(JSON.stringify(mockPaymentRequired)).toString('base64');

      const mockBaseAxiosGet = vi.fn().mockRejectedValue({
        response: {
          status: 402,
          headers: {
            'payment-required': encodedHeader
          }
        }
      });
      // @ts-ignore - reaching into private for test
      client.baseAxios = { get: mockBaseAxiosGet, interceptors: { request: { use: vi.fn() } } };

      await expect(client.getReport('report-1')).rejects.toThrow(/\[ACTION REQUIRED\] Report is locked and requires an x402 USDC payment\.\nPrice: 5\.00 USDC/);
    });

    it('should return purchaseDetails when lastPaymentAmount is populated', async () => {
      const client = new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
        requireApproval: false,
      });

      const reportData = { id: 'report-1', content: 'Premium content' };
      const mockPaymentAxiosGet = vi.fn().mockImplementation(() => {
        // Simulate the onAfterPaymentCreation hook setting the payment amount during execution
        // @ts-ignore
        client.lastPaymentAmount = 5.0;
        // @ts-ignore
        client.sessionSpend = 5000000n;
        return Promise.resolve({ data: reportData });
      });
      // @ts-ignore
      client.paymentAxios = { get: mockPaymentAxiosGet };

      const res = await client.getReport('report-1');
      expect(res).toEqual({
        report: reportData,
        purchaseDetails: {
          amountPaid: 5.0,
          sessionSpend: 5.0
        }
      });
    });

    it('should throw an error if 402 is returned but no wallet private key is configured', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' }); // No private key!
      
      const mockBaseAxiosGet = vi.fn().mockRejectedValue({
        response: { status: 402 }
      });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet, interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } } };

      await expect(client.getReport('report1')).rejects.toThrow('JTRADER_WALLET_PRIVATE_KEY is required to authorize x402 payments.');
    });

    it('should include robinhood_only=true in the request URL when robinhoodOnly is true', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const reportData = { id: 'report-rh', content: 'Robinhood content' };
      const mockBaseAxiosGet = vi.fn().mockResolvedValue({ data: reportData });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet };

      await client.getReport('report-rh', undefined, true);

      expect(mockBaseAxiosGet).toHaveBeenCalledWith(
        expect.stringContaining('robinhood_only=true'),
        expect.any(Object)
      );
    });

    it('should NOT include robinhood_only in the request URL when robinhoodOnly is false or undefined', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const reportData = { id: 'report-rh', content: 'Regular content' };
      const mockBaseAxiosGet = vi.fn().mockResolvedValue({ data: reportData });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet };

      await client.getReport('report-rh');

      expect(mockBaseAxiosGet).toHaveBeenCalledWith(
        '/agents/research/reports/report-rh',
        expect.any(Object)
      );
    });
  });

  describe('Authentication', () => {
    it('should retry a 401 response and re-authenticate via SIWX', async () => {
      const client = new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
      });

      // Mock performSiwxLogin
      const performSiwxLoginSpy = vi.spyOn(client as any, 'performSiwxLogin').mockResolvedValue(undefined);

      // We simulate an error from an axios interceptor when a request returns 401
      const mockRequestConfig = { _retry: false, headers: {} };
      const mockError = {
        config: mockRequestConfig,
        response: { status: 401 }
      };

      // Extract the response interceptor handler that was registered
      // @ts-ignore
      const interceptorHandlers = client.baseAxios.interceptors.response.handlers;
      // Depending on axios version/mock, it's either an array or mock calls.
      // Since baseAxios is created via real axios.create() in the constructor, we can access handlers.
      const rejectedHandler = interceptorHandlers![0].rejected!;

      // Use a mock adapter so the retried request doesn't hit the network
      // @ts-ignore
      mockRequestConfig.adapter = vi.fn().mockResolvedValue({ data: 'retried response' });

      const retryResult = await rejectedHandler!(mockError);

      expect(performSiwxLoginSpy).toHaveBeenCalled();
      expect(mockRequestConfig._retry).toBe(true);
      expect(retryResult.data).toBe('retried response');
    });

    it('should extract access_token from siwx-login response and set Authorization header', async () => {
      const client = new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
      });

      const mockNonce = 'test-nonce-123';
      const mockToken = 'siwx-jwt-token-xyz';

      // @ts-ignore
      client.baseAxios.get = vi.fn().mockResolvedValue({ data: { nonce: mockNonce } });
      // @ts-ignore
      client.baseAxios.post = vi.fn().mockResolvedValue({ data: { access_token: mockToken } });

      // @ts-ignore
      await client.performSiwxLogin();

      // @ts-ignore
      expect(client.jwtToken).toBe(mockToken);
      // @ts-ignore
      expect(client.getAuthHeader()).toBe(`Bearer ${mockToken}`);
    });
  });

  describe('Initialization', () => {
    it('throws error if neither API Key nor Private Key is provided', async () => {
      const client = new JTraderClient({});
      await expect(client.initialize()).rejects.toThrow('JTraderClient requires either JTRADER_API_KEY or JTRADER_WALLET_PRIVATE_KEY');
    });

    it('defaults to production API URL without localhost fallbacks', () => {
      expect(DEFAULT_JTRADER_API_URL).toBe('https://api.jtrader.ai/api');

      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      expect((client as any).baseAxios.defaults.baseURL).toBe('https://api.jtrader.ai/api');
    });

    it('constructs SIWE message targeting api.jtrader.ai domain by default', async () => {
      const client = new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
      });

      // @ts-ignore
      client.baseAxios.get = vi.fn().mockResolvedValue({ data: { nonce: 'test-nonce-123' } });
      const mockPost = vi.fn().mockResolvedValue({ data: { access_token: 'jwt-token-abc' } });
      // @ts-ignore
      client.baseAxios.post = mockPost;

      // @ts-ignore
      await client.performSiwxLogin();

      expect(mockPost).toHaveBeenCalled();
      const payload = mockPost.mock.calls[0][1];
      expect(payload.message).toContain('api.jtrader.ai wants you to sign in with your Ethereum account:');
      expect(payload.message).toContain('URI: https://api.jtrader.ai/api');
      expect(payload.message).not.toContain('localhost');
    });
  });

  describe('Bearish Fade & Put Watchlist Intelligence', () => {
    const mockReportWithBearish = {
      id: 'report-bear-123',
      created_at: '2026-09-03T12:00:00Z',
      report_type: 'moonshot',
      structured_data: {
        accepted_tickers: [
          { ticker: 'BULL1', confidence_score: 95 }
        ],
        rejected_tickers: [
          {
            ticker: 'WETO',
            bearish_setup: {
              is_bearish_candidate: true,
              classification: 'PUMP_AND_DUMP',
              bearish_thesis: 'Toxic convertible note dilution with zero revenue runway.',
              primary_failure_mechanism: 'TOXIC_DILUTION_REVERSE_SPLIT',
              target_price: 0.15,
              invalidation_price: 0.85,
              recommended_action: 'SHORT_OR_AVOID'
            },
            programmatic_price_data: { currentPrice: 0.45 },
            programmatic_survivability: { cash: 50000, debt: 1200000, runway_months: 1.2 }
          },
          {
            ticker: 'GPRO',
            bearish_setup: {
              is_bearish_candidate: true,
              classification: 'OPTIONABLE_PUT',
              bearish_thesis: 'Extreme blow-off top 65% above historical floor with severe RSI exhaustion.',
              primary_failure_mechanism: 'EXTREME_RSI_BLOWOUT_ABOVE_CASH_FLOOR',
              target_price: 1.10,
              invalidation_price: 1.70,
              recommended_action: 'BUY_PUT',
              options_put_setup: {
                suggested_strike: 1.50,
                suggested_expiration: '2026-09-18',
                put_rationale: 'Near the money put with strong negative delta.',
                bid_price: 0.20,
                ask_price: 0.25,
                mark_price: 0.23,
                delta: -0.46
              }
            },
            programmatic_price_data: { currentPrice: 1.47, has_options: true }
          },
          {
            ticker: 'NEUTRAL1',
            rejection_reason: 'Screened out due to insufficient catalyst volume.',
            bearish_setup: {
              is_bearish_candidate: false
            }
          }
        ]
      }
    };

    it('should extract bearish setups and distinguish between OPTIONABLE_PUT and EQUITY_FADE', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const setups = client.extractBearishWatchlist(mockReportWithBearish);

      expect(setups).toHaveLength(2);

      const weto = setups.find(s => s.ticker === 'WETO')!;
      expect(weto).toBeDefined();
      expect(weto.opportunity_type).toBe('EQUITY_FADE');
      expect(weto.has_options).toBe(false);
      expect(weto.market_context_notice).toContain('Equity Fade');
      expect(weto.target_price).toBe(0.15);
      expect(weto.invalidation_price).toBe(0.85);
      expect(weto.fundamental_context.cash_equivalents).toBe(50000);

      const gpro = setups.find(s => s.ticker === 'GPRO')!;
      expect(gpro).toBeDefined();
      expect(gpro.opportunity_type).toBe('OPTIONABLE_PUT');
      expect(gpro.has_options).toBe(true);
      expect(gpro.market_context_notice).toContain('Optionable Asset');
      expect(gpro.potential_options_setup?.suggested_strike).toBe(1.50);
      expect(gpro.potential_options_setup?.delta).toBe(-0.46);
    });

    it('should filter to optionable_only when flag is true', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const setups = client.extractBearishWatchlist(mockReportWithBearish, true);

      expect(setups).toHaveLength(1);
      expect(setups[0].ticker).toBe('GPRO');
      expect(setups[0].opportunity_type).toBe('OPTIONABLE_PUT');
    });

    it('should enrich getReport with top-level bearish_watchlist', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const mockBaseAxiosGet = vi.fn().mockResolvedValue({ data: { ...mockReportWithBearish } });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet };

      const res = await client.getReport('report-bear-123');
      expect(res.report.bearish_watchlist).toHaveLength(2);
      expect(res.report.bearish_watchlist[0].ticker).toBe('WETO');
      expect(res.report.bearish_watchlist[1].ticker).toBe('GPRO');
    });

    it('should exclude bearish_watchlist when excludeBearish is true', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const mockBaseAxiosGet = vi.fn().mockResolvedValue({ data: { ...mockReportWithBearish } });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet };

      const res = await client.getReport('report-bear-123', false, false, true);
      expect(res.report.bearish_watchlist).toBeUndefined();
    });

    it('should return setups directly via getBearishWatchlist', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const mockBaseAxiosGet = vi.fn().mockResolvedValue({ data: { ...mockReportWithBearish } });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet };

      const res = await client.getBearishWatchlist('report-bear-123', false, true);
      expect(res.setups).toHaveLength(1);
      expect(res.setups[0].ticker).toBe('GPRO');
    });

    it('should populate fundamental_context from research_engine item properties (latest_cash_usd, total_debt_usd, estimated_runway_months)', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const reportFromResearchEngine = {
        id: 'report-re-1',
        research_results: {
          DIFF: {
            bearish_setup: {
              is_bearish_candidate: true,
              classification: 'OPTIONABLE_PUT',
              target_price: 5.0,
            },
            current_price: 12.5,
            market_cap: 500000000,
            latest_cash_usd: 85000000,
            total_debt_usd: 15000000,
            estimated_runway_months: 24.5,
            options_chain: true,
          }
        }
      };

      const setups = client.extractBearishWatchlist(reportFromResearchEngine);
      expect(setups).toHaveLength(1);
      const diff = setups[0];
      expect(diff.ticker).toBe('DIFF');
      expect(diff.fundamental_context.current_price).toBe(12.5);
      expect(diff.fundamental_context.market_cap).toBe(500000000);
      expect(diff.fundamental_context.cash_equivalents).toBe(85000000);
      expect(diff.fundamental_context.total_debt).toBe(15000000);
      expect(diff.fundamental_context.runway_months).toBe(24.5);
    });

    it('should keep growth structural-risk flags as EQUITY_FADE even when the ticker has listed options', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const growthReport = {
        id: 'report-growth-1',
        strategy_version: 'growth_v1',
        research_results: {
          BIGCO: {
            accepted: false,
            rejection_reason: 'Guidance cut and a pending equity offering.',
            bearish_setup: {
              is_bearish_candidate: true,
              classification: 'STRUCTURAL_RISK',
              opportunity_type: 'EQUITY_FADE',
              bearish_thesis: 'Guidance cut and a pending equity offering.',
              primary_failure_mechanism: 'Dilution',
              recommended_action: 'SHORT_OR_AVOID',
            },
            programmatic_price_data: { currentPrice: 42.0, has_options: true },
          },
        },
      };

      const setups = client.extractBearishWatchlist(growthReport);
      expect(setups).toHaveLength(1);
      expect(setups[0].opportunity_type).toBe('EQUITY_FADE');
      expect(setups[0].has_options).toBe(true);
      expect(setups[0].strategy_version).toBe('growth_v1');
      expect(setups[0].market_context_notice).toContain('Structural Risk Flag');
      expect(setups[0].potential_options_setup).toBeUndefined();

      // Not a put play, so the optionable-only view is empty
      expect(client.extractBearishWatchlist(growthReport, true)).toHaveLength(0);
    });

    it('should tag setups from untagged reports as legacy', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const setups = client.extractBearishWatchlist(mockReportWithBearish);
      expect(setups.every(s => s.strategy_version === 'moonshot_legacy')).toBe(true);
    });

    // Shapes copied from a real bearish-pass report (GME put, TR fade), trimmed.
    const bearishPassReport = {
      id: 'report-bp-1',
      strategy_version: 'growth_v1',
      research_results: {
        GME: {
          accepted: false,
          strategy_version: 'bearish_v1',
          research_pass: 'bearish',
          bearish_rank: 1,
          rejection_reason: 'Year-over-year revenue growth is below 15%.',
          current_price: 26.44,
          market_cap: 13_339_006_175,
          bearish_setup: {
            classification: 'OPTIONABLE_PUT',
            play_type: 'options_put',
            is_bearish_candidate: true,
            source: 'bearish_pass',
            primary_failure_mechanism: 'Shrinking Core Revenue + Stretched Valuation After Rally',
            screen: { revenue_growth: -0.187, runup_10d_pct: 8.5, rank: 1, reasons: ['shrinking_revenue'] },
            opportunity_type: 'OPTIONABLE_PUT',
            horizon: '20-40 trading days',
            bearish_thesis: 'Core revenue is shrinking while the multiple is stretched.',
            options_put_setup: {
              put_rationale: '5% out of the money, 32 days to expiry.',
              delta: -0.329,
              days_to_expiry: 32,
              open_interest: 4076,
              implied_volatility: 55.8,
              breakeven_price: 23.97,
              suggested_expiration: '2026-11-20',
              instrument_id: '47de4e30',
              underlying_price: 26.39,
              volume: 440,
              quoted_at: '2026-10-20T02:46:35+00:00',
              ask: 1.1,
              breakeven_move_pct: -9.2,
              premium_per_contract: 103.0,
              mark: 1.03,
              spread_pct: 13.6,
              bid: 0.96,
              suggested_strike: 25.0,
            },
            recommended_action: 'SHORT_OR_AVOID',
            invalidation_price: 28.5,
            target_price: 23.24,
          },
        },
        TR: {
          accepted: false,
          strategy_version: 'bearish_v1',
          research_pass: 'bearish',
          bearish_rank: 2,
          rejection_reason: 'Year-over-year revenue growth is below 15%.',
          bearish_setup: {
            classification: 'STRUCTURAL_RISK',
            play_type: 'equity_fade',
            is_bearish_candidate: true,
            source: 'bearish_pass',
            opportunity_type: 'EQUITY_FADE',
            horizon: '20-40 trading days',
            bearish_thesis: 'Zero growth at a 30x multiple.',
            primary_failure_mechanism: 'Stretched Valuation on Zero-Growth / Margin Compression',
            options_put_setup: null,
            recommended_action: 'SHORT_OR_AVOID',
            invalidation_price: 40.0,
            target_price: 34.44,
          },
        },
        BE: { accepted: true, strategy_version: 'growth_v1', confidence_score: 1.0, structured_data: { key_risks: [] } },
      },
    };

    it('should map a bearish-pass put setup with the full contract snapshot', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const setups = client.extractBearishWatchlist(bearishPassReport);
      const gme = setups.find(s => s.ticker === 'GME')!;
      expect(gme.opportunity_type).toBe('OPTIONABLE_PUT');
      expect(gme.source).toBe('bearish_pass');
      expect(gme.strategy_version).toBe('bearish_v1');
      expect(gme.play_type).toBe('options_put');
      expect(gme.bearish_rank).toBe(1);
      expect(gme.horizon).toBe('20-40 trading days');
      expect(gme.target_price).toBe(23.24);
      expect(gme.invalidation_price).toBe(28.5);
      expect(gme.screen?.reasons).toEqual(['shrinking_revenue']);
      expect(gme.market_context_notice).toContain('Bearish Pass Put Setup');
      expect(gme.potential_options_setup).toMatchObject({
        suggested_strike: 25.0,
        suggested_expiration: '2026-11-20',
        bid_price: 0.96,
        ask_price: 1.1,
        mark_price: 1.03,
        delta: -0.329,
        days_to_expiry: 32,
        implied_volatility: 55.8,
        open_interest: 4076,
        spread_pct: 13.6,
        premium_per_contract: 103.0,
        breakeven_price: 23.97,
        breakeven_move_pct: -9.2,
        quoted_at: '2026-10-20T02:46:35+00:00',
      });
    });

    it('should map a bearish-pass equity fade as a deliberate pick, not a growth structural-risk flag', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const tr = client.extractBearishWatchlist(bearishPassReport).find(s => s.ticker === 'TR')!;
      expect(tr.opportunity_type).toBe('EQUITY_FADE');
      expect(tr.source).toBe('bearish_pass');
      expect(tr.play_type).toBe('equity_fade');
      expect(tr.has_options).toBe(false);
      expect(tr.potential_options_setup).toBeUndefined();
      expect(tr.market_context_notice).toContain('Bearish Pass Equity Fade');
      expect(tr.market_context_notice).not.toContain('Structural Risk Flag');

      // Only the put setup survives the optionable-only view
      expect(client.extractBearishWatchlist(bearishPassReport, true).map(s => s.ticker)).toEqual(['GME']);
    });

    it('should label growth verdict flags and keep legacy option field names working', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const growthFlag = client.extractBearishWatchlist({
        strategy_version: 'growth_v1',
        research_results: {
          RISKY: { accepted: false, bearish_setup: { is_bearish_candidate: true, classification: 'STRUCTURAL_RISK' } },
        },
      });
      expect(growthFlag[0].source).toBe('growth_verdict');

      const legacy = client.extractBearishWatchlist(mockReportWithBearish);
      expect(legacy.every(s => s.source === 'legacy')).toBe(true);
      const gpro = legacy.find(s => s.ticker === 'GPRO')!;
      expect(gpro.potential_options_setup?.bid_price).toBe(0.20);
      expect(gpro.potential_options_setup?.mark_price).toBe(0.23);
    });

    it('should mark bearish-pass tickers in the growth picks avoid list', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const result = client.extractGrowthPicks(bearishPassReport);
      expect(result.picks.map(p => p.ticker)).toEqual(['BE']);
      const byTicker = Object.fromEntries(result.rejected.map(r => [r.ticker, r]));
      expect(byTicker.GME.bearish_pick).toBe(true);
      expect(byTicker.GME.structural_risk).toBe(true);
      expect(byTicker.TR.bearish_pick).toBe(true);
    });
  });

  describe('Growth Picks', () => {
    const growthReport = {
      id: 'report-g-1',
      strategy_version: 'growth_v1',
      horizon_trading_days: 20,
      created_at: '2026-10-15T11:00:00Z',
      research_results: {
        MIDCO: {
          accepted: true,
          confidence_score: 0.62,
          growth_score: 0.41,
          growth_features: { revenue_growth: 0.22 },
          sector: 'Industrials',
          current_price: 48.1,
          market_cap: 3_200_000_000,
          structured_data: {
            risk_rating: 'Moderate Risk',
            catalyst_timeframe: 'Medium-term (1-2 months)',
            primary_catalyst: 'Backlog up 30% year over year.',
            buy_thesis: 'Compounding backlog with expanding margins.',
            key_risks: ['Business risk: a', 'Valuation risk: b', 'Financial risk: c', 'Market risk: d'],
          },
        },
        TOPCO: {
          accepted: true,
          confidence_score: 0.95,
          growth_score: 0.88,
          current_price: 120.5,
          structured_data: { key_risks: ['Valuation risk: rich multiple'] },
        },
        SMALLCO: {
          accepted: false,
          rejection_reason: 'Market cap below the $1B floor.',
          gate_flags: ['small_cap'],
          bearish_setup: { is_bearish_candidate: false },
        },
        RISKCO: {
          accepted: false,
          rejection_reason: 'Pending equity offering.',
          gate_flags: [],
          bearish_setup: { is_bearish_candidate: true, classification: 'STRUCTURAL_RISK' },
        },
      },
    };

    it('should return accepted picks best-first with trading fields and an avoid list', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const res = client.extractGrowthPicks(growthReport);

      expect(res.report_id).toBe('report-g-1');
      expect(res.strategy_version).toBe('growth_v1');
      expect(res.is_legacy).toBe(false);
      expect(res.horizon_trading_days).toBe(20);
      expect(res.picks.map(p => p.ticker)).toEqual(['TOPCO', 'MIDCO']);

      const mid = res.picks[1];
      expect(mid.score_percentile).toBe(0.62);
      expect(mid.price_at_selection).toBe(48.1);
      expect(mid.risk_rating).toBe('Moderate Risk');
      expect(mid.catalyst_timeframe).toBe('Medium-term (1-2 months)');
      expect(mid.key_risks).toHaveLength(4);
      expect(mid.growth_features).toEqual({ revenue_growth: 0.22 });

      const small = res.rejected.find(r => r.ticker === 'SMALLCO')!;
      expect(small.gate_flags).toEqual(['small_cap']);
      expect(small.structural_risk).toBe(false);
      expect(res.rejected.find(r => r.ticker === 'RISKCO')!.structural_risk).toBe(true);
      expect(res.notes[0]).toContain('20 trading days');
    });

    it('should flag legacy moonshot reports and give them no horizon', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const res = client.extractGrowthPicks({
        id: 'old-1',
        research_results: { OLD: { accepted: true, confidence_score: 88 } },
      });
      expect(res.strategy_version).toBe('moonshot_legacy');
      expect(res.is_legacy).toBe(true);
      expect(res.horizon_trading_days).toBeNull();
      expect(res.notes[0]).toContain('Legacy moonshot report');
    });

    it('should say so when a run accepted no picks', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const res = client.extractGrowthPicks({ id: 'empty-1', strategy_version: 'growth_v1', research_results: {} });
      expect(res.picks).toHaveLength(0);
      expect(res.horizon_trading_days).toBe(20);
      expect(res.notes.some(n => n.includes('valid outcome'))).toBe(true);
    });

    it('should fetch the report (robinhood filtered, without the watchlist) for getGrowthPicks', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const mockBaseAxiosGet = vi.fn().mockResolvedValue({ data: { ...growthReport } });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet };

      const { result } = await client.getGrowthPicks('report-g-1', false, true);
      expect(mockBaseAxiosGet.mock.calls[0][0]).toBe('/agents/research/reports/report-g-1?robinhood_only=true');
      expect(result.picks[0].ticker).toBe('TOPCO');
      expect((result as any).bearish_watchlist).toBeUndefined();
    });

    it('should include rules_version, growth_rank, and pool_size on extracted picks when present', () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const res = client.extractGrowthPicks({
        id: 'report-meta-1',
        strategy_version: 'growth_v1',
        research_results: {
          NVDA: {
            accepted: true,
            confidence_score: 0.99,
            growth_score: 0.92,
            rules_version: 'growth_rules_2026_11',
            growth_rank: 1,
            pool_size: 42,
            structured_data: { key_risks: [] },
          },
        },
      });
      expect(res.picks[0].rules_version).toBe('growth_rules_2026_11');
      expect(res.picks[0].growth_rank).toBe(1);
      expect(res.picks[0].pool_size).toBe(42);
    });
  });

  describe('Modern Client Enhancements', () => {
    it('should roll back sessionSpend if settlement fails in onPaymentResponse', async () => {
      new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
        maxSessionSpend: 10.0,
        network: 'base-sepolia',
      });

      const policy = mockRegisterPolicy.mock.calls[0][0];
      const afterCreationHook = mockOnAfterPaymentCreation.mock.calls[0][0];
      const paymentResponseHook = mockOnPaymentResponse.mock.calls[0][0];

      await afterCreationHook({ selectedRequirements: { amount: '8000000' } });

      // Simulate settlement failure — should throw AND roll back sessionSpend to 0
      await expect(
        paymentResponseHook({ settleResponse: { success: false, errorReason: 'insufficient_funds' } })
      ).rejects.toThrow(/insufficient_funds/);

      // A subsequent 8 USDC purchase should now still fit under the 10 USDC session limit
      const filtered = policy(1, [{ amount: '8000000', network: 'eip155:84532' }] as any);
      expect(filtered).toHaveLength(1);
    });

    it('should throw PaymentRequiredError with structured price and metadata on 402', async () => {
      const client = new JTraderClient({
        walletPrivateKey: MOCK_PRIVATE_KEY,
        requireApproval: true,
        network: 'base',
      });
      const encodedHeader = Buffer.from(
        JSON.stringify({ accepts: [{ amount: '2500000' }] })
      ).toString('base64');

      const mockBaseAxiosGet = vi.fn().mockImplementation((url: string) => {
        if (url.endsWith('/metadata')) {
          return Promise.resolve({
            data: { id: 'rep-402', strategy_version: 'growth_v1', accepted_tickers_count: 3 },
          });
        }
        return Promise.reject({
          response: { status: 402, headers: { 'payment-required': encodedHeader } },
        });
      });
      // @ts-ignore
      client.baseAxios = { get: mockBaseAxiosGet };

      try {
        await client.getReport('rep-402');
        throw new Error('Expected PaymentRequiredError');
      } catch (err) {
        expect(err).toBeInstanceOf(PaymentRequiredError);
        const payErr = err as PaymentRequiredError;
        expect(payErr.reportId).toBe('rep-402');
        expect(payErr.priceUsdc).toBe(2.5);
        expect(payErr.network).toBe('base');
        expect(payErr.metadata?.accepted_tickers_count).toBe(3);
      }
    });

    it('should pass cursor_id to listReports when provided', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const mockGet = vi.fn().mockResolvedValue({ data: [{ id: 'rep-2' }] });
      // @ts-ignore
      client.baseAxios = { get: mockGet };

      await client.listReports(10, true, 'rep-1');
      expect(mockGet).toHaveBeenCalledWith(
        '/agents/research/reports?limit=10&owned_only=true&cursor_id=rep-1',
        expect.any(Object)
      );
    });

    it('should fetch agent entitlements from /agents/entitlements', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const mockGet = vi.fn().mockResolvedValue({ data: { owned_report_ids: ['r1', 'r2'] } });
      // @ts-ignore
      client.baseAxios = { get: mockGet };

      const res = await client.getEntitlements();
      expect(res).toEqual({ owned_report_ids: ['r1', 'r2'] });
      expect(mockGet).toHaveBeenCalledWith('/agents/entitlements', expect.any(Object));
    });

    it('should lazily initialize once via ensureInitialized and retry after transient failure', async () => {
      const client = new JTraderClient({ walletPrivateKey: MOCK_PRIVATE_KEY });
      let attempts = 0;
      const loginSpy = vi.spyOn(client as any, 'performSiwxLogin').mockImplementation(async () => {
        attempts++;
        if (attempts === 1) throw new Error('temporary network error');
      });

      await expect(client.ensureInitialized()).rejects.toThrow('temporary network error');
      await client.ensureInitialized();
      await client.ensureInitialized(); // cached, should not re-login

      expect(loginSpy).toHaveBeenCalledTimes(2);
    });

    it('should fail closed on malformed spend limit env vars and constructor NaN', () => {
      expect(parseSpendLimitEnv(undefined, 5.0, 'JTRADER_MAX_SPEND_LIMIT')).toBe(5.0);
      expect(parseSpendLimitEnv('7.5', 5.0, 'JTRADER_MAX_SPEND_LIMIT')).toBe(7.5);
      expect(parseSpendLimitEnv('-1', 5.0, 'JTRADER_MAX_SPEND_LIMIT')).toBe(-1);
      expect(() => parseSpendLimitEnv('$5', 5.0, 'JTRADER_MAX_SPEND_LIMIT')).toThrow(/Invalid JTRADER_MAX_SPEND_LIMIT/);
      expect(() => parseSpendLimitEnv('abc', 5.0, 'JTRADER_MAX_SPEND_LIMIT')).toThrow(/Invalid JTRADER_MAX_SPEND_LIMIT/);
      expect(() => new JTraderClient({ apiKey: 'k', maxSpendLimit: Number.NaN })).toThrow(/Invalid maxSpendLimit/);
    });

    it('should URL-encode report_id in metadata and report paths', async () => {
      const client = new JTraderClient({ apiKey: 'jtr_live_123' });
      const mockGet = vi.fn().mockResolvedValue({ data: { id: 'safe' } });
      // @ts-ignore
      client.baseAxios = { get: mockGet };

      await client.getReportMetadata('../admin?x=1');
      await client.getReport('../admin#frag');

      expect(mockGet.mock.calls[0][0]).toBe('/agents/research/reports/..%2Fadmin%3Fx%3D1/metadata');
      expect(mockGet.mock.calls[1][0]).toBe('/agents/research/reports/..%2Fadmin%23frag');
    });

    it('should clear bindingToken even if bindAccount fails', async () => {
      const client = new JTraderClient({ walletPrivateKey: MOCK_PRIVATE_KEY });
      vi.spyOn(client as any, 'performSiwxLogin').mockRejectedValue(new Error('invalid token'));

      await expect(client.bindAccount('bad-token')).rejects.toThrow('invalid token');
      expect((client as any).config.bindingToken).toBeUndefined();
    });

    it('should default requireApproval to true (fail-safe) when omitted in config', async () => {
      const client = new JTraderClient({ walletPrivateKey: MOCK_PRIVATE_KEY });
      const mockGet = vi.fn().mockRejectedValue({ response: { status: 402, headers: {} } });
      // @ts-ignore
      client.baseAxios = { get: mockGet };

      await expect(client.getReport('rep-locked')).rejects.toBeInstanceOf(PaymentRequiredError);
    });
  });
});
