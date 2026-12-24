// Safe math utilities for prediction market calculations.

use soroban_sdk::{contracterror, U256};

/// Errors returned by the checked arithmetic helpers.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum MathError {
    /// An arithmetic operation overflowed or underflowed the target type.
    Overflow = 1,
    /// A division by zero was attempted.
    DivisionByZero = 2,
    /// A basis-points value was outside the valid `0..=10_000` range.
    InvalidBps = 3,
}

/// Number of basis points in 100%.
pub const BPS_DENOMINATOR: i128 = 10_000;

/// Checked addition for `i128` values.
pub fn checked_add(a: i128, b: i128) -> Result<i128, MathError> {
    a.checked_add(b).ok_or(MathError::Overflow)
}

/// Checked subtraction for `i128` values.
pub fn checked_sub(a: i128, b: i128) -> Result<i128, MathError> {
    a.checked_sub(b).ok_or(MathError::Overflow)
}

/// Overflow-safe floor division of `a * b / denom`.
///
/// Uses `i128` checked multiplication first and falls back to `U256`
/// arithmetic when the intermediate product would overflow `i128`.
/// Returns `MathError::DivisionByZero` when `denom == 0`.
pub fn mul_div_floor(a: i128, b: i128, denom: i128) -> Result<i128, MathError> {
    if denom == 0 {
        return Err(MathError::DivisionByZero);
    }

    if let Some(product) = a.checked_mul(b) {
        return product.checked_div(denom).ok_or(MathError::Overflow);
    }

    // Fall back to wide arithmetic for large intermediate products.
    let wide_a = i128_to_u256(a)?;
    let wide_b = i128_to_u256(b)?;
    let wide_denom = i128_to_u256(denom)?;

    let product = wide_a.checked_mul(&wide_b).ok_or(MathError::Overflow)?;
    let quotient = product.checked_div(&wide_denom).ok_or(MathError::Overflow)?;

    u256_to_i128(quotient)
}

/// Computes `amount * bps / 10_000` with checked arithmetic.
///
/// `bps` must be within `0..=10_000`; otherwise `MathError::InvalidBps` is returned.
pub fn bps_of(amount: i128, bps: i128) -> Result<i128, MathError> {
    if !(0..=BPS_DENOMINATOR).contains(&bps) {
        return Err(MathError::InvalidBps);
    }
    mul_div_floor(amount, bps, BPS_DENOMINATOR)
}

fn i128_to_u256(value: i128) -> Result<U256, MathError> {
    if value < 0 {
        // Negative values are not expected in wide-path pool math.
        return Err(MathError::Overflow);
    }
    Ok(U256::from_u128(value as u128))
}

fn u256_to_i128(value: U256) -> Result<i128, MathError> {
    let as_u128 = value.to_u128();
    i128::try_from(as_u128).map_err(|_| MathError::Overflow)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_add_ok() {
        assert_eq!(checked_add(2, 3), Ok(5));
        assert_eq!(checked_add(-5, 2), Ok(-3));
    }

    #[test]
    fn checked_add_overflow() {
        assert_eq!(checked_add(i128::MAX, 1), Err(MathError::Overflow));
    }

    #[test]
    fn checked_sub_ok() {
        assert_eq!(checked_sub(5, 3), Ok(2));
        assert_eq!(checked_sub(0, 7), Ok(-7));
    }

    #[test]
    fn checked_sub_underflow() {
        assert_eq!(checked_sub(i128::MIN, 1), Err(MathError::Overflow));
    }

    #[test]
    fn mul_div_floor_basic() {
        assert_eq!(mul_div_floor(10, 3, 4), Ok(7));
        assert_eq!(mul_div_floor(7, 1, 2), Ok(3));
    }

    #[test]
    fn mul_div_floor_division_by_zero() {
        assert_eq!(mul_div_floor(10, 3, 0), Err(MathError::DivisionByZero));
    }

    #[test]
    fn mul_div_floor_wide_path() {
        // Product overflows i128 but the quotient fits.
        let a = i128::MAX / 2;
        let b = 4;
        let denom = 2;
        assert_eq!(mul_div_floor(a, b, denom), Ok(a * 2));
    }

    #[test]
    fn mul_div_floor_overflow() {
        assert_eq!(
            mul_div_floor(i128::MAX, i128::MAX, 1),
            Err(MathError::Overflow)
        );
    }

    #[test]
    fn bps_of_ok() {
        assert_eq!(bps_of(1_000, 250), Ok(25));
        assert_eq!(bps_of(1_000, 10_000), Ok(1_000));
        assert_eq!(bps_of(1_000, 0), Ok(0));
    }

    #[test]
    fn bps_of_rounds_down() {
        assert_eq!(bps_of(1, 5_000), Ok(0));
        assert_eq!(bps_of(3, 3_333), Ok(0));
        assert_eq!(bps_of(10_001, 1), Ok(1));
    }

    #[test]
    fn bps_of_invalid_bps() {
        assert_eq!(bps_of(1_000, -1), Err(MathError::InvalidBps));
        assert_eq!(bps_of(1_000, 10_001), Err(MathError::InvalidBps));
    }
}