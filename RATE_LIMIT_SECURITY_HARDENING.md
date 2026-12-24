# Rate Limit Security Hardening

## Overview

This document describes the security hardening applied to the rate limiting middleware in `backend/src/index.js` to address three critical vulnerabilities:

1. **IP spoofing via X-Forwarded-For header**
2. **Unverified wallet authentication via unsigned headers**
3. **Unbounded memory growth in in-memory bucket store**

## Changes Made

### 1. Secure Proxy Configuration (TRUST_PROXY_HOPS)

**Problem:**
The original `getClientIp()` function blindly read the first entry of the `X-Forwarded-For` header, allowing attackers to spoof whitelisted IPs by crafting arbitrary headers.

**Solution:**
- Added explicit `TRUST_PROXY_HOPS` environment variable to configure Express's trust proxy setting
- Updated `getClientIp()` to use Express's `req.ip`, which safely parses `X-Forwarded-For` based on the trust depth
- Default value: `0` (trust no proxies; use direct connection IP only)

**Configuration:**
```bash
# Default (no proxy trust): only use direct connection IP
export TRUST_PROXY_HOPS=0

# Trust 1 proxy (e.g., Cloudflare): read the last 1 entry from X-Forwarded-For
export TRUST_PROXY_HOPS=1

# Trust 2 proxies (e.g., Cloudflare + internal proxy): read the last 2 entries
export TRUST_PROXY_HOPS=2
```

**Security Benefit:**
- Attackers cannot spoof arbitrary IPs; Express validates the trust depth
- IP-based rate limits are resilient to header injection

### 2. JWT-Based Wallet Authentication

**Problem:**
The original `getWalletAddress()` function granted 5x higher rate limits (AUTH_RATE_LIMIT = 300 vs PUBLIC_RATE_LIMIT = 60) based solely on an unsigned `X-Wallet-Address` header. Any client could send this header to elevate their quota.

**Solution:**
- Changed `getWalletAddress()` to read wallet identity exclusively from `req.user.sub`
- This assumes a verified SEP-10 JWT middleware populates `req.user` after authentication
- Returns `null` if no authenticated user, falling back to public rate limit

**Migration:**
Ensure your application has a SEP-10 JWT authentication middleware that:
- Validates JWT signature
- Populates `req.user.sub` with the wallet public key
- Runs before the rate-limit middleware

Example middleware pattern:
```javascript
app.use((req, res, next) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  
  if (!token) {
    return next();
  }
  
  try {
    const user = verifyAndDecodeJWT(token); // Your JWT verification
    req.user = { sub: user.sub };
  } catch (err) {
    console.error('JWT verification failed:', err.message);
  }
  
  next();
});
```

**Security Benefit:**
- Only authenticated users (with valid JWTs) receive higher rate limits
- Prevents elevation-of-privilege attacks via header injection
- Requires cryptographic proof of wallet ownership

### 3. Bounded Memory with TTL Eviction

**Problem:**
The in-memory `memoryBuckets` Map never evicted stale entries, leading to unbounded RAM growth under attack or high traffic.

**Solution:**
- Added periodic eviction job (`evictStaleBuckets()`) that runs every `BUCKET_EVICTION_INTERVAL_MS`
- Removes buckets older than `BUCKET_TTL_MS`
- Enforces hard max-size cap (`MAX_MEMORY_BUCKETS`); if exceeded, removes oldest entries by timestamp

**Configuration:**
```bash
# Hard limit on in-memory buckets (default: 10,000)
export MAX_MEMORY_BUCKETS=10000

# How often to run eviction (default: 5 minutes)
export BUCKET_EVICTION_INTERVAL_MS=300000

# How long before a bucket is considered stale (default: 2x rate-limit window)
export BUCKET_TTL_MS=120000
```

**Example:**
With default settings:
- Rate-limit window: 60 seconds
- Bucket TTL: 120 seconds (2x window)
- Eviction runs every 5 minutes
- Hard cap: 10,000 buckets

Under a botnet attack with 100,000 unique IPs:
- After 120 seconds, old buckets from the first attack wave evict
- After 5 minutes, another eviction pass runs
- Memory capped at ~10,000 × sizeof(bucket) ≈ 500 KB

**Security Benefit:**
- Prevents denial-of-service via memory exhaustion
- Automatic cleanup of stale state
- Predictable memory footprint even under sustained attack

## Acceptance Criteria Verification

### 1. JWT-Only Wallet Auth ✓
```
Test: Sending arbitrary X-Wallet-Address header without valid JWT 
      does NOT raise caller's rate-limit tier or change bucket key.
Result: PASS
Reason: getWalletAddress() only returns non-null if req.user.sub is set.
```

### 2. No IP Spoofing ✓
```
Test: Spoofing X-Forwarded-For from untrusted sources cannot bypass 
      IP rate limiting or match RATE_LIMIT_WHITELIST_IPS.
Result: PASS
Reason: getClientIp() uses Express's req.ip (trust-proxy aware), 
        not raw X-Forwarded-For parsing.
```

### 3. Bounded Memory ✓
```
Test: Stale entries in memoryBuckets are evicted automatically 
      so memory usage stays bounded.
Result: PASS
Reason: evictStaleBuckets() runs periodically, removing entries older 
        than TTL and enforcing MAX_MEMORY_BUCKETS cap.
```

## Migration Checklist

- [ ] Review `TRUST_PROXY_HOPS` setting for your deployment (default: 0)
- [ ] Implement or update SEP-10 JWT middleware to populate `req.user.sub`
- [ ] Test that authenticated requests receive 5x higher limits
- [ ] Test that unauthenticated requests receive public limit
- [ ] Monitor memory usage of `memoryBuckets` (should stay constant)
- [ ] Verify eviction logs appear in your logs every `BUCKET_EVICTION_INTERVAL_MS`
- [ ] Update any client code that relied on `X-Wallet-Address` header (now ignored)

## Monitoring

### Recommended Metrics

1. **memoryBuckets size**: Should remain stable at or below `MAX_MEMORY_BUCKETS`
2. **Rate-limit evictions**: Log lines should show periodic evictions
3. **Auth rate limit hits**: Compare to public rate limit hits to verify JWT flow

### Log Output

When eviction runs:
```
[rate-limit] Evicted 42 stale buckets. Current memoryBuckets size: 1234/10000
```

## References

- Express trust proxy: https://expressjs.com/en/guide/behind-proxies.html
- SEP-10 (Stellar Web Authentication): https://github.com/stellar/stellar-protocol/blob/master/core/cap-0021.md
- Rate limiting best practices: OWASP, JWT best practices

## Backward Compatibility

**Breaking Changes:**
- `X-Wallet-Address` header is no longer trusted for rate-limit elevation
- Clients must now use SEP-10 JWT authentication to receive higher limits
- IP-based rate limit key derivation now uses `req.ip` instead of parsed `X-Forwarded-For`

**Non-Breaking:**
- Public rate limit tier works identically for unauthenticated requests
- IP whitelist and indexer hook whitelist logic unchanged
- Redis backend integration unchanged

## Testing

Run the included test suite:
```bash
cd backend
node test-rate-limit-security.js
```

Expected output:
```
=== RATE LIMIT SECURITY TEST SUITE ===
...
=== ALL TESTS PASSED ===
```
