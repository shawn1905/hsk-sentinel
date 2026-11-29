# HSK-Sentinel — Risk-Gated AI Trading Agent & HSP AP2 A2A Settlement Gateway

**Live Demo:** https://hsk-sentinel.x402-zero-proxy-api.workers.dev  
**Target Network:** HashKey Chain Testnet (`Chain ID 133`, `https://testnet.hsk.xyz`) & Mainnet (`Chain ID 177`)  

---

## Live Verified HashKey Chain Testnet (`Chain ID 133`) Deployments

| Component | Address / Transaction Hash | Explorer |
|---|---|---|
| **HSPMandateGateway.sol** | `0x3C66cEE4515058AF85af4AF91a684f72F3EFf068` | [View Contract](https://testnet-explorer.hskchain.net/address/0x3C66cEE4515058AF85af4AF91a684f72F3EFf068) |
| **HSKAgentRiskVault.sol** | `0xC3B766ff72e285c7CE6CaC4D0D0B91629a4aF40b` | [View Contract](https://testnet-explorer.hskchain.net/address/0xC3B766ff72e285c7CE6CaC4D0D0B91629a4aF40b) |
| **TestUSDT / TestWHSK** | `0xaD5c0F5b3eE0D3FBE2666A922567E453563a01e6` / `0xe7619ADddb334971ed5bA69571dD53C52E1E7993` | [TestUSDT](https://testnet-explorer.hskchain.net/address/0xaD5c0F5b3eE0D3FBE2666A922567E453563a01e6) |
| **MockHSKSwapRouter** | `0x1Ce55f4E5b08dFF3fe19E4aC679fd886C5056786` | [View Router](https://testnet-explorer.hskchain.net/address/0x1Ce55f4E5b08dFF3fe19E4aC679fd886C5056786) |
| **Live EIP-712 `registerMandateBySig`** | `0xa72fb7556f306f510847350695b5d3b73e760c187d8e5df4e54f027107b56a81` | [View Tx](https://testnet-explorer.hskchain.net/tx/0xa72fb7556f306f510847350695b5d3b73e760c187d8e5df4e54f027107b56a81) |
| **Live `settleWithMandate` (`HSPComplianceReceipt`)** | `0xe7b58dab20b9e2df8465a00757a72270c41b240452e69981d7cc3aceaa80c033` | [View Tx](https://testnet-explorer.hskchain.net/tx/0xe7b58dab20b9e2df8465a00757a72270c41b240452e69981d7cc3aceaa80c033) |
| **Live `executeGuardedSwap` (`500 USDT -> 1000 WHSK`)** | `0x18beeec55dfccfc9554cfa67f41b2a265719caf458b94e94309b2c23ad3a7ed7` | [View Tx](https://testnet-explorer.hskchain.net/tx/0x18beeec55dfccfc9554cfa67f41b2a265719caf458b94e94309b2c23ad3a7ed7) |

**Hackathon Tracks:**
- **Track 1 — AI Agent Trading (HSKSwap):** Autonomous live market monitoring, spread/momentum signal generation, deterministic on-chain risk guardrails (`HSKAgentRiskVault.sol`), and a conversational AI trading & risk co-pilot.
- **Track 2 — Agent Payments & A2A Settlement (HSP):** AP2-inspired EIP-712 **Payment Mandates** (`HSPMandateGateway.sol`) with dry-run `wouldAuthorize()`, per-tx caps, rolling 24h budgets, recipient allowlists, replay protection, compliance receipts, and live **HTTP 402 (`x402`)** A2A paywall settlement.

---

## System Architecture

```mermaid
flowchart LR
  User["Principal / Trader"] -->|"1. Natural Language Risk & PnL"| UI["HSK-Sentinel Dashboard (Cloudflare Workers)"]
  User -->|"2. EIP-712 Signed PaymentMandate"| GW["HSPMandateGateway.sol (HashKey Chain 133)"]
  UI -->|"Live Tickers & Spreads"| MKT["Market Signal Engine + Workers AI Co-Pilot"]
  MKT -->|"Guarded Swap Proposal"| VAULT["HSKAgentRiskVault.sol"]
  VAULT -->|"PosCap / Slippage / Cooldown / DD Check"| DEX["HSKSwap Router"]
  Buyer["Buyer AI Agent"] -->|"GET /api/a2a/alpha-signal"| API["A2A Paid Signal Endpoint"]
  API -->|"HTTP 402 Payment Required + Mandate Terms"| Buyer
  Buyer -->|"settleWithMandate()"| GW
  GW -->|"HSPComplianceReceipt"| Buyer
  Buyer -->|"X-HSP-Receipt -> HTTP 200 Alpha"| API
```

---

## Smart Contracts (Solidity 0.8.28)

1. **[`contracts/HSPMandateGateway.sol`](contracts/HSPMandateGateway.sol)**
   - **EIP-712 Principal-Signed Mandates (`registerMandateBySig`)**: Separates principal treasury keys from autonomous Payment Agent keys.
   - **Zero-Gas Preflight (`wouldAuthorize`)**: Dry-runs `MandateNotActive`, `MandateExpired`, `RecipientNotAllowlisted`, `PerTxCapExceeded`, and `DailyBudgetExceeded` before dispatch.
   - **Atomic Settlement & Compliance Receipts (`settleWithMandate`)**: Enforces replay-proof `orderRef`, rolling 24h budget accounting, ERC-20 transfer, and emits `HSPComplianceReceipt`.
2. **[`contracts/HSKAgentRiskVault.sol`](contracts/HSKAgentRiskVault.sol)**
   - **Deterministic On-Chain Risk Rails**: Enforces `maxPositionBps`, `maxSlippageBps`, `cooldownSec`, token allowlist, and automatic `maxDailyDrawdownBps` circuit breaker around HSKSwap execution (`executeGuardedSwap`).

---

## Quick Start & Verification

```bash
npm install
npm run compile
npm test
```

All **12 end-to-end tests** verify EIP-712 signature registration, `wouldAuthorize` dry-runs, live A2A settlement, replay/allowlist/cap/daily-budget reverts, guarded HSKSwap execution, slippage/position/cooldown reverts, and daily drawdown circuit-breaker tripping on local Chain ID `133`.

## Live API Endpoints
- `GET /` — Interactive Dual-Track Dashboard (Trading Desk + HSP A2A Mandate Gateway)
- `GET /api/chain` — Live HashKey Chain Testnet (`133`) & Mainnet (`177`) block height & gas price
- `GET /api/market` — Live spot market spreads & HSKSwap signal engine
- `POST /api/chat` — Conversational AI Trading & Risk Co-Pilot (auto-updates risk parameters from natural language)
- `POST /api/mandate/preflight` — Deterministic `wouldAuthorize()` constraint check + EIP-712 typed-data domain
- `POST /api/mandate/settle` — HSP Mandate verification & `HSPComplianceReceipt` issuance
- `GET /api/a2a/alpha-signal` — Live `HTTP 402` -> `X-HSP-Receipt` -> `HTTP 200` A2A commerce endpoint
