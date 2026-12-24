#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, token, Address, Env, Map, String, Symbol, Vec};

pub mod invariant;
pub mod math;
pub mod storage;

use math::MathError;
use storage::DataKey;

/// Default slippage tolerance in basis points (1% = 100 bps).
/// Used by `place_bet_with_slippage` when the caller passes `0`.
pub const DEFAULT_SLIPPAGE_BPS: u32 = 100;

/// Maximum allowed slippage tolerance (50% = 5000 bps).
/// Prevents accidental all-pass values like u32::MAX.
pub const MAX_SLIPPAGE_BPS: u32 = 5_000;

/// Maximum allowed length (in bytes) for a market title/question.
pub const MAX_TITLE_LEN: u32 = 160;
/// Maximum allowed length (in bytes) for a market description.
pub const MAX_DESCRIPTION_LEN: u32 = 1000;
/// Maximum number of markets that may be settled in a single `claim_batch`.
pub const MAX_BATCH_CLAIM: u32 = 10;

/// Error codes for the prediction market contract.
///
/// Returned as `panic` messages (Soroban surfaces them as `Error(Contract, #N)`).
/// Keep this enum in sync with the client-side error table.
#[derive(Debug)]
#[repr(u32)]
pub enum ContractError {
    /// Bettor's actual pool-share acquisition fell below their slippage tolerance.
    SlippageExceeded = 1,
    /// Provided slippage tolerance exceeds the maximum allowed value (50%).
    InvalidSlippage = 2,
    /// An arithmetic operation overflowed or divided by zero.
    MathOverflow = 3,
    /// A required storage entry was missing.
    NotFound = 4,
}

impl ContractError {
    /// Maps a `MathError` from `math.rs` onto the contract's error space.
    pub fn from_math(err: MathError) -> Self {
        match err {
            MathError::Overflow => ContractError::MathOverflow,
            MathError::DivisionByZero => ContractError::MathOverflow,
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub id: u64,
    pub creator: Address,
    pub token: Address,
    pub total_yes: i128,
    pub total_no: i128,
    pub claimed: i128,
    pub resolved: bool,
    pub outcome: bool,
    pub escrowed_bonds: i128,
}

/// Immutable market metadata, written once at creation and never mutated.
///
/// Kept in a separate storage entry from the dynamic pool totals so that
/// `place_bet` does not pay to read/write the static description bytes.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketStatic {
    pub id: u64,
    pub creator: Address,
    pub token: Address,
}

/// Dynamic market pool totals, loaded and mutated on every `place_bet`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketPool {
    pub total_yes: i128,
    pub total_no: i128,
    pub claimed: i128,
    pub resolved: bool,
    pub outcome: bool,
    pub escrowed_bonds: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Position {
    pub yes: i128,
    pub no: i128,
    pub claimed: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvariantReport {
    pub contract_balance: i128,
    pub expected_balance: i128,
    pub pool_sum: i128,
    pub accumulated_fees: i128,
    pub escrowed_bonds: i128,
    pub holds: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    pub fee_bps: u32,
    pub accumulated_fees: i128,
}

/// Multi-signature admin policy for privileged operations (contract upgrade,
/// fee withdrawal, bond release, market resolution).
///
/// The admin `Address` stored in `Config` MUST be a Stellar account configured
/// with at least 3-of-5 signers and `high`/`med` thresholds set to 3. Soroban
/// enforces this at the ledger protocol level: `require_auth` on a multi-sig
/// account only succeeds when the transaction carries the required number of
/// valid signatures, so a single compromised key cannot authorize these calls.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminPolicy {
    pub threshold: u32,
    pub total_signers: u32,
}

#[contract]
pub struct PredictionMarket;

#[contractimpl]
impl PredictionMarket {
    pub fn initialize(env: Env, admin: Address, token: Address, fee_bps: u32) {
        admin.require_auth();
        let config = Config {
            admin,
            fee_bps,
            accumulated_fees: 0,
        };
        storage::set_config(&env, &config);
        storage::set_token(&env, &token);
        storage::set_next_id(&env, 0u64);
        // Record the required multi-sig policy (3-of-5) for privileged ops.
        let policy = AdminPolicy {
            threshold: 3,
            total_signers: 5,
        };
        storage::set_admin_policy(&env, &policy);
        // Incremental global accounting totals (#381).
        storage::set_total_pool_liability(&env, 0);
        storage::set_total_escrowed_bonds(&env, 0);
    }

    /// Returns the configured multi-signature admin policy (threshold/signers).
    pub fn admin_policy(env: Env) -> AdminPolicy {
        storage::get_admin_policy(&env)
            .unwrap_or(AdminPolicy { threshold: 3, total_signers: 5 })
    }

    /// Authorizes a privileged admin operation.
    ///
    /// `admin.require_auth()` delegates to the Stellar account's signer set and
    /// thresholds. When the admin account is configured as 3-of-5 with `high`
    /// (and `med`) threshold = 3, the ledger rejects any invocation carrying
    /// fewer than 3 valid signatures, so a single key cannot execute upgrades
    /// or withdraw platform fees.
    fn require_admin(env: &Env, admin: &Address) {
        admin.require_auth();
        let config: Config = storage::get_config(env).expect("config not set");
        assert!(admin == &config.admin, "not admin");
    }

    /// Validates a market title/question and description for length limits.
    ///
    /// Rejects empty or oversized strings so unbounded input cannot bloat
    /// ledger rent or be used to smuggle oversized payloads to clients.
    fn validate_market_text(title: &String, description: &String) {
        let title_len = title.len();
        let description_len = description.len();
        assert!(title_len > 0, "title must not be empty");
        assert!(title_len <= MAX_TITLE_LEN, "title exceeds max length");
        assert!(description_len <= MAX_DESCRIPTION_LEN, "description exceeds max length");
    }

    /// Validates an external evidence/source URL.
    ///
    /// Requires a non-empty `http://` or `https://` scheme and a non-empty
    /// host, rejecting malformed or scheme-less URLs.
    fn validate_url(url: &String) {
        let len = url.len();
        assert!(len > 0, "url must not be empty");
        let bytes = url.to_bytes();
        let https = b"https://";
        let http = b"http://";
        let has_https = bytes.len() >= https.len() && {
            let mut ok = true;
            let mut i = 0;
            while i < https.len() {
                if bytes.get(i).unwrap() != https[i] {
                    ok = false;
                }
                i += 1;
            }
            ok
        };
        let has_http = bytes.len() >= http.len() && {
            let mut ok = true;
            let mut i = 0;
            while i < http.len() {
                if bytes.get(i).unwrap() != http[i] {
                    ok = false;
                }
                i += 1;
            }
            ok
        };
        assert!(has_https || has_http, "invalid url scheme");
        let scheme_len = if has_https { https.len() } else { http.len() };
        assert!(bytes.len() > scheme_len, "url missing host");
    }

    pub fn create_market(env: Env, creator: Address) -> u64 {
        creator.require_auth();
        let token: Address = storage::get_token(&env).expect("token not set");
        let next_id: u64 = storage::get_next_id(&env);
        let market = Market {
            id: next_id,
            creator,
            token,
            total_yes: 0,
            total_no: 0,
            claimed: 0,
            resolved: false,
            outcome: false,
            escrowed_bonds: 0,
        };
        storage::set_market(&env, &market);
        storage::set_next_id(&env, next_id + 1);
        next_id
    }

    /// Creates a market with a validated title, description, and source URL.
    ///
    /// Enforces the contract-level length limits (title <= 160, description
    /// <= 1000) and rejects malformed evidence URLs before persisting.
    pub fn create_market_with_metadata(
        env: Env,
        creator: Address,
        title: String,
        description: String,
        source_url: String,
    ) -> u64 {
        creator.require_auth();
        Self::validate_market_text(&title, &description);
        Self::validate_url(&source_url);
        Self::create_market(env, creator)
    }

    /// Internal helper to apply bet accounting: mutate market and position for a bet.
    ///
    /// This helper ensures both `place_bet` and `place_bet_with_slippage` apply
    /// the same accounting logic, preventing future divergence.
    ///
    /// Returns the updated market and position after the bet is recorded.
    fn apply_bet_accounting(
        env: &Env,
        market_id: u64,
        bettor: &Address,
        side_yes: bool,
        amount: i128,
    ) -> (Market, Position) {
        let mut market: Market = storage::get_market(env, market_id).expect("market not found");

        let mut position: Position = storage::get_position(env, market_id, bettor)
            .unwrap_or(Position { yes: 0, no: 0, claimed: false });

        if side_yes {
            market.total_yes = math::checked_add(market.total_yes, amount)
                .expect("total_yes overflow");
            position.yes = math::checked_add(position.yes, amount)
                .expect("position.yes overflow");
        } else {
            market.total_no = math::checked_add(market.total_no, amount)
                .expect("total_no overflow");
            position.no = math::checked_add(position.no, amount)
                .expect("position.no overflow");
        }

        storage::set_market(env, &market);
        storage::set_position(env, market_id, bettor, &position);

        // Increment the global pool liability total atomically with the bet.
        let liability = storage::get_total_pool_liability(env);
        let new_liability = math::checked_add(liability, amount)
            .expect("total_pool_liability overflow");
        storage::set_total_pool_liability(env, new_liability);

        (market, position)
    }

    pub fn place_bet(env: Env, bettor: Address, market_id: u64, side_yes: bool, amount: i128) {
        // ── CHECKS ────────────────────────────────────────────────────────────
        bettor.require_auth();
        assert!(amount > 0, "amount must be positive");
        let market: Market = storage::get_market(&env, market_id).expect("market not found");
        assert!(!market.resolved, "market already resolved");

        // ── EFFECTS — all state mutations before any external call ────────────
        let market_after = Self::apply_bet_accounting(&env, market_id, &bettor, side_yes, amount);

        // ── INTERACTION — external token transfer fires last ──────────────────
        let token_client = token::Client::new(&env, &market_after.0.token);
        token_client.transfer(&bettor, &env.current_contract_address(), &amount);
    }

    /// Places a bet with MEV / frontrunning protection.
    ///
    /// `min_expected_shares` is the minimum pool-share fraction (in basis points
    /// of the pool after the bet) the bettor is willing to accept. If a sandwich
    /// attack or any concurrent bet shifted the odds between the bettor's
    /// simulation and their on-chain execution, this call reverts with
    /// `ContractError::SlippageExceeded` before any tokens are moved.
    ///
    /// Pass `0` to use the platform default of 1% (100 bps). Pass up to 5000 bps
    /// (50%) for very low-liquidity markets. Values above 5000 are rejected with
    /// `ContractError::InvalidSlippage`.
    ///
    /// # Pool-share calculation
    ///
    /// After the bet the relevant side pool grows by `amount`. The bettor's share
    /// of that side is `(amount * 10_000) / new_pool_total`. If this share is less
    /// than `min_expected_shares` the transaction is reverted — no tokens leave
    /// the bettor's account and the market state is unchanged.
    ///
    /// # CEI (Checks-Effects-Interactions) pattern
    ///
    /// All slippage checks and market state validation occur before any storage
    /// updates. All storage mutations complete before the external `token_client.transfer`
    /// call, ensuring a custom or callback-enabled token cannot observe stale pool state.
    pub fn place_bet_with_slippage(
        env: Env,
        bettor: Address,
        market_id: u64,
        side_yes: bool,
        amount: i128,
        min_expected_shares: u32,
    ) {
        // ── CHECKS ────────────────────────────────────────────────────────────
        bettor.require_auth();
        assert!(amount > 0, "amount must be positive");

        // Validate and resolve the slippage tolerance.
        let tolerance_bps = if min_expected_shares == 0 {
            DEFAULT_SLIPPAGE_BPS
        } else {
            min_expected_shares
        };
        assert!(
            tolerance_bps <= MAX_SLIPPAGE_BPS,
            "ContractError::InvalidSlippage: slippage tolerance exceeds maximum (5000 bps)"
        );

        let market: Market = storage::get_market(&env, market_id).expect("market not found");
        assert!(!market.resolved, "market already resolved");

        // ── Slippage check (pure computation, no side effects) ───────────────
        // Compute what the bettor's pool share would be AFTER this bet lands.
        // If it is below their tolerance, revert before any state changes.
        let current_side_pool: i128 = if side_yes { market.total_yes } else { market.total_no };
        let new_side_pool: i128 = math::checked_add(current_side_pool, amount)
            .expect("new_side_pool overflow");
        // Share in basis points: (amount / new_pool) * 10_000
        // Using checked arithmetic to prevent overflow on large amounts.
        let acquired_shares_bps: i128 = math::bps_of(amount, new_side_pool)
            .expect("ContractError::MathOverflow: share calculation failed");
        assert!(
            acquired_shares_bps >= tolerance_bps as i128,
            "ContractError::SlippageExceeded: acquired pool share is below minimum tolerance"
        );

        // ── EFFECTS — all state mutations before any external call ────────────
        let market_after = Self::apply_bet_accounting(&env, market_id, &bettor, side_yes, amount);

        // ── INTERACTION — external token transfer fires last ──────────────────
        let token_client = token::Client::new(&env, &market_after.0.token);
        token_client.transfer(&bettor, &env.current_contract_address(), &amount);
    }

    /// Returns the pool-share (in basis points) a bettor would acquire for
    /// `amount` on `side_yes` given the current market state.
    ///
    /// Front-ends call this in simulation to pre-compute the slippage check
    /// before constructing a `place_bet_with_slippage` invocation.
    pub fn preview_shares_bps(env: Env, market_id: u64, side_yes: bool, amount: i128) -> u32 {
        assert!(amount > 0, "amount must be positive");
        let market: Market = storage::get_market(&env, market_id).expect("market not found");
        let current_side_pool: i128 = if side_yes { market.total_yes } else { market.total_no };
        let new_side_pool: i128 = math::checked_add(current_side_pool, amount)
            .expect("new_side_pool overflow");
        math::bps_of(amount, new_side_pool)
            .expect("ContractError::MathOverflow: share calculation failed") as u32
    }

    pub fn resolve_market(env: Env, admin: Address, market_id: u64, outcome: bool) {
        Self::require_admin(&env, &admin);
        let mut market: Market = storage::get_market(&env, market_id).expect("market not found");
        assert!(!market.resolved, "already resolved");
        market.resolved = true;
        market.outcome = outcome;
        storage::set_market(&env, &market);
    }

    pub fn claim(env: Env, claimant: Address, market_id: u64) {
        claimant.require_auth();
        Self::claim_single(&env, &claimant, market_id)
    }

    /// Claims payouts across up to `MAX_BATCH_CLAIM` (10) resolved markets in a
    /// single invocation, aggregating the totals.
    ///
    /// Authorization is required exactly once for `user` for the whole batch.
    /// Execution is **atomic (all-or-nothing)**: if any market in the batch is
    /// not resolved, already claimed, or holds no stake for `user`, the entire
    /// invocation panics and no state changes or transfers are persisted. This
    /// keeps partial-failure semantics simple and prevents a single bad entry
    /// from silently settling a subset of markets.
    ///
    /// Emits one `claim_batch` event carrying the itemized per-market payouts
    /// and the aggregated total.
    pub fn claim_batch(env: Env, user: Address, market_ids: Vec<u64>) -> i128 {
        user.require_auth();
        let count = market_ids.len();
        assert!(count > 0, "empty batch");
        assert!(count <= MAX_BATCH_CLAIM, "batch exceeds max size");

        let mut total: i128 = 0;
        let mut itemized: Vec<i128> = Vec::new(&env);
        let mut i = 0;
        while i < count {
            let market_id = market_ids.get(i).unwrap();
            let payout = Self::claim_single(&env, &user, market_id);
            total += payout;
            itemized.push_back(payout);
            i += 1;
        }

/* … truncated 2125 chars — edit only what you need near the top … */

// ── Balance conservation invariant (#286) ────────────────────────────────────

impl PredictionMarket {
    /// Verifies the pool balance conservation invariant at the current ledger state.
    ///
    /// Any external observer (monitoring bot, admin dashboard) can call this
    /// read-only function to confirm that:
    ///
    /// ```text
    /// contract_balance >= accumulated_fees + net_yes_pool + net_no_pool + escrowed_bonds
    /// ```
    ///
    /// A strict `>=` is used because integer division in `claim` may leave
    /// sub-stroop dust in the pool that is permanently unclaimable.
    ///
    /// Returns an `InvariantReport` with the breakdown. `holds` is `true`
    /// when the invariant is satisfied and `false` when funds are missing
    /// (which should be treated as a critical alert).
    pub fn check_invariant(env: Env) -> InvariantReport {
        let config: Config = storage::get_config(&env).unwrap_or(Config {
            admin: env.current_contract_address(),
            fee_bps: 0,
            accumulated_fees: 0,
        });

        let token: Address = storage::get_token(&env).expect("token not set");

        let token_client = token::Client::new(&env, &token);
        let contract_balance = token_client.balance(&env.current_contract_address());

        // O(1): read the incrementally maintained instance totals instead of
        // scanning every market in `0..next_id`.
        let pool_sum = storage::get_total_pool_liability(&env);
        let escrowed_bonds = storage::get_total_escrowed_bonds(&env);

        let expected_balance = math::checked_add(
            math::checked_add(config.accumulated_fees, pool_sum)
                .expect("expected_balance overflow"),
            escrowed_bonds,
        )
        .expect("expected_balance overflow");

        // The invariant holds when the contract holds at least as much as owed.
        // Strict equality would fail by dust from integer division truncation.
        let holds = contract_balance >= expected_balance;

        InvariantReport {
            contract_balance,
            expected_balance,
            pool_sum,
            accumulated_fees: config.accumulated_fees,
            escrowed_bonds,
            holds,
        }
    }

    /// Storage key for a market.
    fn market_key(env: &Env, id: u64) -> (Symbol, u64) {
        storage::market_key(env, id)
    }

    /// Storage key for a bettor's position in a market.
    fn position_key(env: &Env, market_id: u64, bettor: &Address) -> (Symbol, u64, Address) {
        storage::position_key(env, market_id, bettor)
    }
}
