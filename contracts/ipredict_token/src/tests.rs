#![cfg(test)]

use crate::{IPredictTokenContract, IPredictTokenContractClient};
use soroban_sdk::{testutils::Address as _, Address, Env, String};

// ── Helpers ───────────────────────────────────────────────────────────────────

/// Deploy a fresh IPredictToken contract and return its client.
fn setup(env: &Env) -> IPredictTokenContractClient<'_> {
    let id = env.register_contract(None, IPredictTokenContract);
    IPredictTokenContractClient::new(env, &id)
}

/// Initialize with standard IPREDICT metadata and return the admin address.
fn init(env: &Env, client: &IPredictTokenContractClient<'_>) -> Address {
    let admin = Address::generate(env);
    client.initialize(
        &admin,
        &String::from_str(env, "IPREDICT"),
        &String::from_str(env, "IPRED"),
        &7,
    );
    admin
}

// ═══════════════════════════════════════════════════════════════════════════════
//  1. Initialize with metadata
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_initialize_with_metadata() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    assert_eq!(client.name(), String::from_str(&env, "IPREDICT"));
    assert_eq!(client.symbol(), String::from_str(&env, "IPRED"));
    assert_eq!(client.decimals(), 7);
    assert_eq!(client.total_supply(), 0_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  2. Add multiple authorized minters via set_minter
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_add_multiple_minters() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter1 = Address::generate(&env); // e.g. PredictionMarket
    let minter2 = Address::generate(&env); // e.g. ReferralRegistry

    // Both succeed — no panic
    client.set_minter(&minter1);
    client.set_minter(&minter2);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  3. Mint by first authorized minter (PredictionMarket)
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_mint_by_first_minter() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let recipient = Address::generate(&env);
    client.mint(&minter, &recipient, &10_0000000_i128);

    assert_eq!(client.balance(&recipient), 10_0000000_i128);
    assert_eq!(client.total_supply(), 10_0000000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  4. Mint by second authorized minter (ReferralRegistry)
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_mint_by_second_minter() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter1 = Address::generate(&env);
    let minter2 = Address::generate(&env);
    client.set_minter(&minter1);
    client.set_minter(&minter2);

    let recipient = Address::generate(&env);
    client.mint(&minter1, &recipient, &10_0000000_i128);
    client.mint(&minter2, &recipient, &1_0000000_i128);

    assert_eq!(client.balance(&recipient), 11_0000000_i128);
    assert_eq!(client.total_supply(), 11_0000000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  5. Reject mint by non-minter
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn test_reject_mint_by_non_minter() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let not_a_minter = Address::generate(&env);
    let recipient = Address::generate(&env);

    client.mint(&not_a_minter, &recipient, &10_0000000_i128); // panics
}

// ═══════════════════════════════════════════════════════════════════════════════
//  6. Remove minter via remove_minter and reject subsequent mint
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn test_remove_minter_then_reject() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let recipient = Address::generate(&env);

    // Should work before removal
    client.mint(&minter, &recipient, &5_0000000_i128);
    assert_eq!(client.balance(&recipient), 5_0000000_i128);

    // Remove authorization
    client.remove_minter(&minter);

    // Should fail after removal
    client.mint(&minter, &recipient, &5_0000000_i128); // panics
}

// ═══════════════════════════════════════════════════════════════════════════════
//  7. Balance check after mint
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_balance_check_after_mint() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let user_a = Address::generate(&env);
    let user_b = Address::generate(&env);

    // Zero before minting
    assert_eq!(client.balance(&user_a), 0_i128);
    assert_eq!(client.balance(&user_b), 0_i128);

    client.mint(&minter, &user_a, &100_0000000_i128);
    client.mint(&minter, &user_b, &50_0000000_i128);

    assert_eq!(client.balance(&user_a), 100_0000000_i128);
    assert_eq!(client.balance(&user_b), 50_0000000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  8. Transfer between accounts
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_transfer_between_accounts() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let alice = Address::generate(&env);
    let bob = Address::generate(&env);

    client.mint(&minter, &alice, &100_0000000_i128);

    client.transfer(&alice, &bob, &30_0000000_i128);

    assert_eq!(client.balance(&alice), 70_0000000_i128);
    assert_eq!(client.balance(&bob), 30_0000000_i128);
    // Transfer does not change total supply
    assert_eq!(client.total_supply(), 100_0000000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  9. Reject transfer with insufficient balance
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_reject_transfer_insufficient_balance() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let alice = Address::generate(&env);
    let bob = Address::generate(&env);

    client.mint(&minter, &alice, &10_0000000_i128);

    // Attempt to transfer more than balance
    client.transfer(&alice, &bob, &20_0000000_i128); // panics
}

// ═══════════════════════════════════════════════════════════════════════════════
//  10. Burn tokens
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_burn_tokens() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let user = Address::generate(&env);
    client.mint(&minter, &user, &50_0000000_i128);

    client.burn(&user, &20_0000000_i128);

    assert_eq!(client.balance(&user), 30_0000000_i128);
    assert_eq!(client.total_supply(), 30_0000000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  10a. Burn reduces caller balance and total supply by the burned amount
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_burn_reduces_balance_and_supply() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let user = Address::generate(&env);
    client.mint(&minter, &user, &100_0000000_i128);
    assert_eq!(client.balance(&user), 100_0000000_i128);
    assert_eq!(client.total_supply(), 100_0000000_i128);

    client.burn(&user, &40_0000000_i128);

    assert_eq!(client.balance(&user), 60_0000000_i128);
    assert_eq!(client.total_supply(), 60_0000000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  10b. Reject burn exceeding caller balance
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_reject_burn_insufficient_balance() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let user = Address::generate(&env);
    client.mint(&minter, &user, &10_0000000_i128);

    // Attempt to burn more than balance
    client.burn(&user, &20_0000000_i128); // panics
}

// ═══════════════════════════════════════════════════════════════════════════════
//  10c. Reject burn of zero amount
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_reject_burn_zero_amount() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let user = Address::generate(&env);
    client.mint(&minter, &user, &10_0000000_i128);

    client.burn(&user, &0_i128); // panics
}

// ═══════════════════════════════════════════════════════════════════════════════
//  10d. Reject burn of negative amount
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_reject_burn_negative_amount() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let user = Address::generate(&env);
    client.mint(&minter, &user, &10_0000000_i128);

    client.burn(&user, &-1_0000000_i128); // panics
}

// ═══════════════════════════════════════════════════════════════════════════════
//  10e. Burn emits ("token", "burned") event with correct from and amount
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_burn_emits_event() {
    use soroban_sdk::{symbol_short, IntoVal, Symbol, Val, Vec};

    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let user = Address::generate(&env);
    client.mint(&minter, &user, &50_0000000_i128);

    client.burn(&user, &20_0000000_i128);

    let events = env.events().all();
    let expected_topics: Vec<Val> = (symbol_short!("token"), symbol_short!("burned")).into_val(&env);
    let expected_data: Val = (user.clone(), 20_0000000_i128).into_val(&env);

    let mut found = false;
    for i in 0..events.len() {
        let (_, topics, data) = events.get(i).unwrap();
        if topics == expected_topics && data == expected_data {
            found = true;
            break;
        }
    }
    assert!(found, "expected (\"token\", \"burned\") event was not emitted");
}

// ═══════════════════════════════════════════════════════════════════════════════
//  11. Total supply tracking across mint, transfer, and burn
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_total_supply_tracking() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let alice = Address::generate(&env);
    let bob = Address::generate(&env);

    // Mint 100 to Alice → supply = 100
    client.mint(&minter, &alice, &100_0000000_i128);
    assert_eq!(client.total_supply(), 100_0000000_i128);

    // Mint 50 to Bob → supply = 150
    client.mint(&minter, &bob, &50_0000000_i128);
    assert_eq!(client.total_supply(), 150_0000000_i128);

    // Transfer 20 from Alice to Bob → supply unchanged = 150
    client.transfer(&alice, &bob, &20_0000000_i128);
    assert_eq!(client.total_supply(), 150_0000000_i128);

    // Alice burns 30 → supply = 120
    client.burn(&alice, &30_0000000_i128);
    assert_eq!(client.total_supply(), 120_0000000_i128);

    // Bob burns 10 → supply = 110
    client.burn(&bob, &10_0000000_i128);
    assert_eq!(client.total_supply(), 110_0000000_i128);

    // Final: Alice = 100 - 20 - 30 = 50, Bob = 50 + 20 - 10 = 60
    assert_eq!(client.balance(&alice), 50_0000000_i128);
    assert_eq!(client.balance(&bob), 60_0000000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Issue #293 — Inter-contract call authorization boundaries for mint_rewards
// ═══════════════════════════════════════════════════════════════════════════════

// 12. set_market_contract stores the market address retrievable via getter
#[test]
fn test_set_market_contract_stores_address() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let market = Address::generate(&env);
    client.set_market_contract(&admin, &market);

    assert_eq!(client.get_market_contract(), Some(market));
}

// 13. mint_rewards succeeds when caller equals the registered market contract
#[test]
fn test_mint_rewards_by_market_contract_succeeds() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let market = Address::generate(&env);
    client.set_market_contract(&admin, &market);

    let recipient = Address::generate(&env);
    client.mint_rewards(&market, &recipient, &5_0000000_i128);

    assert_eq!(client.balance(&recipient), 5_0000000_i128);
    assert_eq!(client.total_supply(), 5_0000000_i128);
}

// 14. mint_rewards rejected when no market contract has been registered
#[test]
#[should_panic(expected = "Error(Contract, #7)")]
fn test_mint_rewards_rejected_when_no_market_registered() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    // Market contract has never been set
    let fake_caller = Address::generate(&env);
    let recipient = Address::generate(&env);
    client.mint_rewards(&fake_caller, &recipient, &1_0000000_i128);
}

// 15. mint_rewards rejected for a caller that is not the registered market contract
#[test]
#[should_panic(expected = "Error(Contract, #7)")]
fn test_mint_rewards_rejected_for_unregistered_caller() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let market = Address::generate(&env);
    client.set_market_contract(&admin, &market);

    // A different address tries to call mint_rewards
    let attacker = Address::generate(&env);
    let victim = Address::generate(&env);
    client.mint_rewards(&attacker, &victim, &100_0000000_i128);
}

// 16. Direct external unauthorized calls to mint_rewards are rejected (issue #293 AC2)
#[test]
#[should_panic(expected = "Error(Contract, #7)")]
fn test_mint_rewards_direct_external_call_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let market = Address::generate(&env);
    client.set_market_contract(&admin, &market);

    // Simulate a direct external call: caller is an arbitrary end-user address,
    // not the registered market contract.
    let external_user = Address::generate(&env);
    let target = Address::generate(&env);
    client.mint_rewards(&external_user, &target, &50_0000000_i128);
}

// 17. set_market_contract is admin-only; non-admin is rejected
#[test]
#[should_panic(expected = "Error(Contract, #6)")]
fn test_set_market_contract_non_admin_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let rando = Address::generate(&env);
    let market = Address::generate(&env);
    client.set_market_contract(&rando, &market);
}

// 18. get_market_contract returns None when not set
#[test]
fn test_get_market_contract_none_when_not_set() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    assert_eq!(client.get_market_contract(), None);
}

// 19. mint_rewards with zero amount is rejected
#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_mint_rewards_zero_amount_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let market = Address::generate(&env);
    client.set_market_contract(&admin, &market);

    let recipient = Address::generate(&env);
    client.mint_rewards(&market, &recipient, &0_i128);
}

// 20. set_market_contract can be updated to a new address; old address can no longer mint_rewards
#[test]
#[should_panic(expected = "Error(Contract, #7)")]
fn test_mint_rewards_old_market_rejected_after_update() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let old_market = Address::generate(&env);
    let new_market = Address::generate(&env);

    client.set_market_contract(&admin, &old_market);

    // Verify old market can mint
    let recipient = Address::generate(&env);
    client.mint_rewards(&old_market, &recipient, &1_0000000_i128);
    assert_eq!(client.balance(&recipient), 1_0000000_i128);

    // Update to a new market address
    client.set_market_contract(&admin, &new_market);

    // Old market address should now be rejected
    client.mint_rewards(&old_market, &recipient, &1_0000000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Issue #383 — Vesting schedule overwrite protection
// ═══════════════════════════════════════════════════════════════════════════════

// 21. Creating a second schedule for a beneficiary with unclaimed tokens is rejected
#[test]
#[should_panic(expected = "Error(Contract, #8)")]
fn test_create_vesting_schedule_rejects_active_schedule() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let beneficiary = Address::generate(&env);
    client.create_vesting_schedule(&admin, &beneficiary, &100_0000000_i128, &0_u64, &1000_u64);

    // Second schedule must be rejected while the first is still unclaimed
    client.create_vesting_schedule(&admin, &beneficiary, &50_0000000_i128, &0_u64, &1000_u64);
}

// 22. Rejected overwrite mints nothing and leaves the original schedule intact
#[test]
fn test_create_vesting_schedule_rejection_strands_no_tokens() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let beneficiary = Address::generate(&env);
    client.create_vesting_schedule(&admin, &beneficiary, &100_0000000_i128, &0_u64, &1000_u64);

    let supply_before = client.total_supply();
    let contract_balance_before = client.balance(&client.address);

    // Attempt to overwrite the active schedule; must be rejected
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        client.create_vesting_schedule(&admin, &beneficiary, &50_0000000_i128, &0_u64, &1000_u64);
    }));
    assert!(result.is_err(), "expected overwrite to be rejected");

    // No additional tokens were minted and the original schedule is preserved
    assert_eq!(client.total_supply(), supply_before);
    assert_eq!(client.balance(&client.address), contract_balance_before);

    let schedule = client.get_vesting_schedule(&beneficiary).unwrap();
    assert_eq!(schedule.total, 100_0000000_i128);
    assert_eq!(schedule.claimed, 0_i128);
}

// 23. A fully claimed schedule can be replaced by a new schedule
#[test]
fn test_create_vesting_schedule_replaces_fully_claimed_schedule() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let beneficiary = Address::generate(&env);
    client.create_vesting_schedule(&admin, &beneficiary, &100_0000000_i128, &0_u64, &0_u64);

    // Claim everything so the schedule is complete
    client.claim_vested(&beneficiary);
    assert_eq!(client.balance(&beneficiary), 100_0000000_i128);

    let schedule = client.get_vesting_schedule(&beneficiary).unwrap();
    assert_eq!(schedule.claimed, schedule.total);

    // Now a new schedule may be created for the same beneficiary
    client.create_vesting_schedule(&admin, &beneficiary, &25_0000000_i128, &0_u64, &0_u64);
    let new_schedule = client.get_vesting_schedule(&beneficiary).unwrap();
    assert_eq!(new_schedule.total, 25_0000000_i128);
    assert_eq!(new_schedule.claimed, 0_i128);
}

// 24. create_vesting_schedule emits a vesting_created event
#[test]
fn test_create_vesting_schedule_emits_event() {
    use soroban_sdk::{symbol_short, IntoVal, Val, Vec};

    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let beneficiary = Address::generate(&env);
    client.create_vesting_schedule(&admin, &beneficiary, &100_0000000_i128, &0_u64, &1000_u64);

    let events = env.events().all();
    let expected_topics: Vec<Val> =
        (symbol_short!("vesting"), symbol_short!("created")).into_val(&env);

    let mut found = false;
    for i in 0..events.len() {
        let (_, topics, _) = events.get(i).unwrap();
        if topics == expected_topics {
            found = true;
            break;
        }
    }
    assert!(found, "expected vesting_created event was not emitted");
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Issue #384 — SEP-41 events, supply cap, and TTL extension
// ═══════════════════════════════════════════════════════════════════════════════

// 25. mint publishes a SEP-41 ("mint", minter, to) -> amount event
#[test]
fn test_mint_emits_sep41_event() {
    use soroban_sdk::{symbol_short, IntoVal, Val, Vec};

    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let recipient = Address::generate(&env);
    client.mint(&minter, &recipient, &10_0000000_i128);

    let events = env.events().all();
    let expected_topics: Vec<Val> =
        (symbol_short!("mint"), minter.clone(), recipient.clone()).into_val(&env);
    let expected_data: Val = 10_0000000_i128.into_val(&env);

    let mut found = false;
    for i in 0..events.len() {
        let (_, topics, data) = events.get(i).unwrap();
        if topics == expected_topics && data == expected_data {
            found = true;
            break;
        }
    }
    assert!(found, "expected SEP-41 mint event was not emitted");
}

// 26. mint_rewards publishes a SEP-41 ("mint", minter, to) -> amount event
#[test]
fn test_mint_rewards_emits_sep41_event() {
    use soroban_sdk::{symbol_short, IntoVal, Val, Vec};

    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let market = Address::generate(&env);
    client.set_market_contract(&admin, &market);

    let recipient = Address::generate(&env);
    client.mint_rewards(&market, &recipient, &5_0000000_i128);

    let events = env.events().all();
    let expected_topics: Vec<Val> =
        (symbol_short!("mint"), market.clone(), recipient.clone()).into_val(&env);
    let expected_data: Val = 5_0000000_i128.into_val(&env);

    let mut found = false;
    for i in 0..events.len() {
        let (_, topics, data) = events.get(i).unwrap();
        if topics == expected_topics && data == expected_data {
            found = true;
            break;
        }
    }
    assert!(found, "expected SEP-41 mint event from mint_rewards was not emitted");
}

// 27. transfer publishes a SEP-41 ("transfer", from, to) -> amount event
#[test]
fn test_transfer_emits_sep41_event() {
    use soroban_sdk::{symbol_short, IntoVal, Val, Vec};

    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    client.mint(&minter, &alice, &100_0000000_i128);

    client.transfer(&alice, &bob, &30_0000000_i128);

    let events = env.events().all();
    let expected_topics: Vec<Val> =
        (symbol_short!("transfer"), alice.clone(), bob.clone()).into_val(&env);
    let expected_data: Val = 30_0000000_i128.into_val(&env);

    let mut found = false;
    for i in 0..events.len() {
        let (_, topics, data) = events.get(i).unwrap();
        if topics == expected_topics && data == expected_data {
            found = true;
            break;
        }
    }
    assert!(found, "expected SEP-41 transfer event was not emitted");
}

// 28. Minting beyond MAX_SUPPLY is rejected with a typed error
#[test]
#[should_panic(expected = "Error(Contract, #9)")]
fn test_mint_exceeding_max_supply_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let recipient = Address::generate(&env);
    client.mint(&minter, &recipient, &(crate::MAX_SUPPLY + 1));
}

// 29. mint_rewards beyond MAX_SUPPLY is rejected with a typed error
#[test]
#[should_panic(expected = "Error(Contract, #9)")]
fn test_mint_rewards_exceeding_max_supply_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let market = Address::generate(&env);
    client.set_market_contract(&admin, &market);

    let recipient = Address::generate(&env);
    client.mint_rewards(&market, &recipient, &(crate::MAX_SUPPLY + 1));
}

// 30. create_vesting_schedule beyond MAX_SUPPLY is rejected with a typed error
#[test]
#[should_panic(expected = "Error(Contract, #9)")]
fn test_create_vesting_schedule_exceeding_max_supply_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let admin = init(&env, &client);

    let beneficiary = Address::generate(&env);
    client.create_vesting_schedule(
        &admin,
        &beneficiary,
        &(crate::MAX_SUPPLY + 1),
        &0_u64,
        &1000_u64,
    );
}

// 31. Balance mutations extend the persistent TTL of the balance entry
#[test]
fn test_balance_ttl_extended_on_mutation() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let recipient = Address::generate(&env);
    client.mint(&minter, &recipient, &10_0000000_i128);

    let ttl = env.as_contract(&client.address, || {
        env.storage()
            .persistent()
            .get_ttl(&crate::DataKey::Balance(recipient.clone()))
    });
    assert!(
        ttl >= crate::TTL_THRESHOLD,
        "balance entry TTL should be extended past the threshold"
    );
}

// 32. Instance storage TTL is extended on config mutations
#[test]
fn test_instance_ttl_extended_on_mutation() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let _admin = init(&env, &client);

    let minter = Address::generate(&env);
    client.set_minter(&minter);

    let ttl = env.as_contract(&client.address, || env.storage().instance().get_ttl());
    assert!(
        ttl >= crate::TTL_THRESHOLD,
        "instance TTL should be extended past the threshold"
    );
}




#[test]
fn token_error_codes_and_upgrade_delay_are_consistent() {
    assert_eq!(DEFAULT_UPGRADE_DELAY, 48 * 60 * 60);
    assert_eq!(TokenError::UnauthorizedCaller as u32, 7);
    assert_eq!(error_codes::TOKEN_BASE, 200);
}
