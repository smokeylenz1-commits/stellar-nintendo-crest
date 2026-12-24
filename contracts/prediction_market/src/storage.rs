use soroban_sdk::{Address, Env, String};

use crate::{DataKey, Market, MarketPool, MarketStatic, Position};

/// Minimum remaining TTL (in ledgers) before a persistent entry is bumped.
pub const TTL_THRESHOLD: u32 = 100_000;
/// TTL (in ledgers) applied when bumping a persistent entry.
pub const TTL_BUMP: u32 = 500_000;

/// Bump the TTL of a persistent entry that is known to exist.
fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_BUMP);
}

/// Persist immutable market metadata once at creation time.
pub fn set_market_static(env: &Env, id: u64, market_static: &MarketStatic) {
    let key = DataKey::MarketStatic(id);
    env.storage().persistent().set(&key, market_static);
    bump_persistent(env, &key);
}

/// Load immutable market metadata.
pub fn get_market_static(env: &Env, id: u64) -> Option<MarketStatic> {
    let key = DataKey::MarketStatic(id);
    let value: Option<MarketStatic> = env.storage().persistent().get(&key);
    if value.is_some() {
        bump_persistent(env, &key);
    }
    value
}

/// Persist the dynamic pool totals for a market.
pub fn set_market_pool(env: &Env, id: u64, pool: &MarketPool) {
    let key = DataKey::MarketPool(id);
    env.storage().persistent().set(&key, pool);
    bump_persistent(env, &key);
}

/// Load the dynamic pool totals for a market.
pub fn get_market_pool(env: &Env, id: u64) -> Option<MarketPool> {
    let key = DataKey::MarketPool(id);
    let value: Option<MarketPool> = env.storage().persistent().get(&key);
    if value.is_some() {
        bump_persistent(env, &key);
    }
    value
}

/// Persist a user position for a market.
pub fn set_position(env: &Env, id: u64, owner: &Address, position: &Position) {
    let key = DataKey::Position(id, owner.clone());
    env.storage().persistent().set(&key, position);
    bump_persistent(env, &key);
}

/// Load a user position for a market.
pub fn get_position(env: &Env, id: u64, owner: &Address) -> Option<Position> {
    let key = DataKey::Position(id, owner.clone());
    let value: Option<Position> = env.storage().persistent().get(&key);
    if value.is_some() {
        bump_persistent(env, &key);
    }
    value
}

/// Write both the static metadata and the initial pool totals at creation.
pub fn set_market(env: &Env, id: u64, market: &Market) {
    let market_static = MarketStatic {
        id: market.id,
        question: market.question.clone(),
        creator: market.creator.clone(),
        token: market.token.clone(),
    };
    let pool = MarketPool {
        total_yes: market.total_yes,
        total_no: market.total_no,
        claimed: market.claimed,
        resolved: market.resolved,
        outcome: market.outcome,
        escrowed_bonds: market.escrowed_bonds,
    };
    set_market_static(env, id, &market_static);
    set_market_pool(env, id, &pool);
}

/// Reassemble a full `Market` from its static metadata and dynamic pool.
pub fn get_market(env: &Env, id: u64) -> Option<Market> {
    let market_static = get_market_static(env, id)?;
    let pool = get_market_pool(env, id)?;
    Some(Market {
        id: market_static.id,
        question: market_static.question,
        creator: market_static.creator,
        token: market_static.token,
        total_yes: pool.total_yes,
        total_no: pool.total_no,
        claimed: pool.claimed,
        resolved: pool.resolved,
        outcome: pool.outcome,
        escrowed_bonds: pool.escrowed_bonds,
    })
}

/// Update only the dynamic pool totals, leaving static metadata untouched.
pub fn update_market_pool(env: &Env, id: u64, pool: &MarketPool) {
    set_market_pool(env, id, pool);
}

/// Convenience accessor for the market question string.
pub fn get_market_question(env: &Env, id: u64) -> Option<String> {
    get_market_static(env, id).map(|m| m.question)
}

/// Convenience accessor for the market creator address.
pub fn get_market_creator(env: &Env, id: u64) -> Option<Address> {
    get_market_static(env, id).map(|m| m.creator)
}

/// Convenience accessor for the market settlement token address.
pub fn get_market_token(env: &Env, id: u64) -> Option<Address> {
    get_market_static(env, id).map(|m| m.token)
}

// ---------------------------------------------------------------------------
// Instance storage helpers
// ---------------------------------------------------------------------------

/// Read the next market id from instance storage (defaults to 0).
pub fn get_next_id(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::NextId)
        .unwrap_or(0)
}

/// Write the next market id to instance storage.
pub fn set_next_id(env: &Env, next_id: u64) {
    env.storage().instance().set(&DataKey::NextId, &next_id);
}

/// Read the configured settlement token from instance storage.
pub fn get_token(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::Token)
}

/// Write the configured settlement token to instance storage.
pub fn set_token(env: &Env, token: &Address) {
    env.storage().instance().set(&DataKey::Token, token);
}

/// Read the protocol configuration from instance storage.
pub fn get_config<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env) -> Option<T> {
    env.storage().instance().get(&DataKey::Config)
}

/// Write the protocol configuration to instance storage.
pub fn set_config<T: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, config: &T) {
    env.storage().instance().set(&DataKey::Config, config);
}

/// Read the accumulated fee balance from instance storage (defaults to 0).
pub fn get_accumulated_fees(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::AccumulatedFees)
        .unwrap_or(0)
}

/// Write the accumulated fee balance to instance storage.
pub fn set_accumulated_fees(env: &Env, fees: i128) {
    env.storage()
        .instance()
        .set(&DataKey::AccumulatedFees, &fees);
}

/// Read the incremental aggregate pool liability (defaults to 0).
pub fn get_total_pool_liability(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::TotalPoolLiability)
        .unwrap_or(0)
}

/// Write the incremental aggregate pool liability.
pub fn set_total_pool_liability(env: &Env, total: i128) {
    env.storage()
        .instance()
        .set(&DataKey::TotalPoolLiability, &total);
}

/// Read the incremental aggregate escrowed bonds (defaults to 0).
pub fn get_total_escrowed_bonds(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::TotalEscrowedBonds)
        .unwrap_or(0)
}

/// Write the incremental aggregate escrowed bonds.
pub fn set_total_escrowed_bonds(env: &Env, total: i128) {
    env.storage()
        .instance()
        .set(&DataKey::TotalEscrowedBonds, &total);
}
