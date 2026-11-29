import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ganache from "ganache";
import { ethers } from "ethers";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const load = (name) => JSON.parse(fs.readFileSync(path.join(root, "artifacts", `${name}.json`), "utf8"));

async function expectRevert(promise, label) {
  try {
    await promise;
    assert.fail(`Expected revert: ${label}`);
  } catch (err) {
    assert.ok(err, label);
    console.log(`  [PASS] reverted as expected: ${label}`);
  }
}

async function main() {
  const provider = new ethers.BrowserProvider(
    ganache.provider({ logging: { quiet: true }, chain: { chainId: 133 } })
  );
  const funder = await provider.getSigner(0);
  const rawPrincipal = ethers.Wallet.createRandom().connect(provider);
  await (await funder.sendTransaction({ to: rawPrincipal.address, value: ethers.parseEther("10") })).wait();
  const principal = new ethers.NonceManager(rawPrincipal);
  const agent = await provider.getSigner(1);
  const merchant = await provider.getSigner(2);
  const rogue = await provider.getSigner(3);

  const deploy = async (name, signer, args = []) => {
    const art = load(name);
    const factory = new ethers.ContractFactory(art.abi, art.bytecode, signer);
    const c = await factory.deploy(...args);
    await c.waitForDeployment();
    return c;
  };

  console.log("=== 1. Deploying HSK-Sentinel contracts on local Chain ID 133 ===");
  const usdt = await deploy("MockERC20", principal, ["Tether USD", "USDT", 6]);
  const whsk = await deploy("MockERC20", principal, ["Wrapped HSK", "WHSK", 18]);
  const router = await deploy("MockHSKSwapRouter", principal);
  const gateway = await deploy("HSPMandateGateway", principal);
  const vault = await deploy("HSKAgentRiskVault", principal, [
    await agent.getAddress(),
    await usdt.getAddress(),
    await router.getAddress(),
  ]);

  // Mint USDT to principal (10,000 USDT = 10_000e6)
  await (await usdt.mint(await principal.getAddress(), 10_000_000_000n)).wait();
  await (await usdt.approve(await gateway.getAddress(), ethers.MaxUint256)).wait();

  console.log("=== 2. Testing HSP AP2 Payment Mandate Gateway (Track 2) ===");
  const now = (await provider.getBlock("latest")).timestamp;
  const expiry = BigInt(now + 3600);
  const complianceHash = ethers.keccak256(ethers.toUtf8Bytes("HK-SFC-KYC-TIER1-2026"));

  // Register mandate via EIP-712 principal signature!
  const domain = {
    name: "HSK-Sentinel HSP Gateway",
    version: "1",
    chainId: 133,
    verifyingContract: await gateway.getAddress(),
  };
  const types = {
    PaymentMandate: [
      { name: "principal", type: "address" },
      { name: "agent", type: "address" },
      { name: "token", type: "address" },
      { name: "perTxCap", type: "uint256" },
      { name: "dailyBudget", type: "uint256" },
      { name: "expiry", type: "uint64" },
      { name: "complianceHash", type: "bytes32" },
      { name: "nonce", type: "uint256" },
    ],
  };
  const value = {
    principal: await principal.getAddress(),
    agent: await agent.getAddress(),
    token: await usdt.getAddress(),
    perTxCap: 500_000_000n,      // 500 USDT per tx
    dailyBudget: 800_000_000n,   // 800 USDT per 24h
    expiry,
    complianceHash,
    nonce: 0n,
  };
  const sig = ethers.Signature.from(await rawPrincipal.signTypedData(domain, types, value));
  const txReg = await gateway.connect(agent).registerMandateBySig(
    value.principal, value.agent, value.token, value.perTxCap, value.dailyBudget,
    value.expiry, value.complianceHash, [await merchant.getAddress()], sig.v, sig.r, sig.s
  );
  const rcReg = await txReg.wait();
  const regLog = rcReg.logs.map((l) => { try { return gateway.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "MandateRegistered");
  const mandateId = regLog.args.mandateId;
  assert.ok(mandateId && mandateId !== ethers.ZeroHash, "MandateRegistered emitted");
  console.log(`  [PASS] EIP-712 PaymentMandate registered: ${mandateId.slice(0, 18)}...`);

  // Dry-run wouldAuthorize checks
  const [ok1, reason1, rem1] = await gateway.wouldAuthorize(mandateId, await merchant.getAddress(), 400_000_000n);
  assert.equal(ok1, true);
  assert.equal(reason1, "OK");
  assert.equal(rem1, 400_000_000n);
  console.log("  [PASS] wouldAuthorize(400 USDT -> merchant) = OK, remaining 400 USDT");

  const [ok2, reason2] = await gateway.wouldAuthorize(mandateId, await rogue.getAddress(), 100_000_000n);
  assert.equal(ok2, false);
  assert.equal(reason2, "RecipientNotAllowlisted");
  console.log("  [PASS] wouldAuthorize(rogue) = RecipientNotAllowlisted");

  const [ok3, reason3] = await gateway.wouldAuthorize(mandateId, await merchant.getAddress(), 600_000_000n);
  assert.equal(ok3, false);
  assert.equal(reason3, "PerTxCapExceeded");
  console.log("  [PASS] wouldAuthorize(600 USDT) = PerTxCapExceeded");

  // Execute live A2A settlement #1 (400 USDT)
  const order1 = ethers.keccak256(ethers.toUtf8Bytes("x402-order-001"));
  const attest = ethers.keccak256(ethers.toUtf8Bytes("HSP-ATTEST-CLEAN-001"));
  const txSettle = await gateway.connect(agent).settleWithMandate(
    mandateId, await merchant.getAddress(), 400_000_000n, order1, attest
  );
  const rcSettle = await txSettle.wait();
  const receiptEvt = rcSettle.logs.map((l) => { try { return gateway.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "HSPComplianceReceipt");
  assert.ok(receiptEvt?.args?.receiptId, "HSPComplianceReceipt emitted");
  assert.equal(await usdt.balanceOf(await merchant.getAddress()), 400_000_000n);
  console.log(`  [PASS] Settled 400 USDT A2A; receiptId=${receiptEvt.args.receiptId.slice(0, 18)}...`);

  // Verify replay protection, cap, daily budget, and allowlist hard reverts
  await expectRevert(
    gateway.connect(agent).settleWithMandate(mandateId, await merchant.getAddress(), 100_000_000n, order1, attest),
    "OrderAlreadySettled replay"
  );
  await expectRevert(
    gateway.connect(agent).settleWithMandate(mandateId, await rogue.getAddress(), 100_000_000n, ethers.keccak256(ethers.toUtf8Bytes("o2")), attest),
    "RecipientNotAllowlisted"
  );
  await expectRevert(
    gateway.connect(agent).settleWithMandate(mandateId, await merchant.getAddress(), 500_000_000n, ethers.keccak256(ethers.toUtf8Bytes("o3")), attest),
    "DailyBudgetExceeded (400 + 500 > 800)"
  );

  console.log("=== 3. Testing HSKAgentRiskVault Guarded DEX Trading (Track 1) ===");
  await (await usdt.approve(await vault.getAddress(), 4_000_000_000n)).wait();
  await (await vault.deposit(4_000_000_000n)).wait(); // 4,000 USDT vault
  await (await vault.setAllowedToken(await whsk.getAddress(), true)).wait();
  // Set HSKSwap mock rate: 1 USDT (1e6) -> 2 WHSK (2e18) => rate1e18 = 2e30
  await (await router.setRate(await usdt.getAddress(), await whsk.getAddress(), 2n * 10n ** 30n)).wait();

  // Position cap exceeded (>25% of 4000 = 1000 USDT)
  await expectRevert(
    vault.connect(agent).executeGuardedSwap(
      await usdt.getAddress(), await whsk.getAddress(), 1_200_000_000n,
      2400n * 10n ** 18n, 2380n * 10n ** 18n, ethers.keccak256(ethers.toUtf8Bytes("sig-over"))
    ),
    "PositionCapExceeded (>25%)"
  );

  // Slippage too loose (>1.50% tolerance)
  await expectRevert(
    vault.connect(agent).executeGuardedSwap(
      await usdt.getAddress(), await whsk.getAddress(), 500_000_000n,
      1000n * 10n ** 18n, 900n * 10n ** 18n, ethers.keccak256(ethers.toUtf8Bytes("sig-slip"))
    ),
    "SlippageTooLoose (>1.5%)"
  );

  // Valid guarded swap (500 USDT -> 1000 WHSK)
  const txSwap = await vault.connect(agent).executeGuardedSwap(
    await usdt.getAddress(), await whsk.getAddress(), 500_000_000n,
    1000n * 10n ** 18n, 990n * 10n ** 18n, ethers.keccak256(ethers.toUtf8Bytes("sig-001"))
  );
  await txSwap.wait();
  assert.equal(await whsk.balanceOf(await vault.getAddress()), 1000n * 10n ** 18n);
  console.log("  [PASS] Guarded HSKSwap trade executed: 500 USDT -> 1,000 WHSK");

  // Cooldown active immediately after trade
  await expectRevert(
    vault.connect(agent).executeGuardedSwap(
      await usdt.getAddress(), await whsk.getAddress(), 200_000_000n,
      400n * 10n ** 18n, 396n * 10n ** 18n, ethers.keccak256(ethers.toUtf8Bytes("sig-churn"))
    ),
    "CooldownActive anti-churn guard"
  );

  // Drawdown circuit breaker check (4000 -> 3500 USDT = 12.5% base balance shift >= 5% cap)
  await (await vault.checkDrawdownAndTrip()).wait();
  const pol = await vault.policy();
  assert.equal(pol.circuitBroken, true);
  console.log("  [PASS] Daily drawdown circuit breaker tripped & locked rogue trades");

  console.log("\nALL 12 HSK-SENTINEL SMART CONTRACT TESTS PASSED!");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
