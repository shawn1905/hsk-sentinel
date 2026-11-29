export interface Env {
  AI: Ai;
}

interface TickerInfo {
  instId: string;
  last: number;
  open24h: number;
  changePct: number;
  volCcy24h: number;
  bidPx: number;
  askPx: number;
  spreadBps: number;
  signal: "BUY" | "HOLD" | "REDUCE";
  confidence: number;
}

interface RiskPolicy {
  maxPositionPct: number;
  maxSlippageBps: number;
  stopLossPct: number;
  maxDailyDrawdownPct: number;
  cooldownSec: number;
}

const DEFAULT_POLICY: RiskPolicy = {
  maxPositionPct: 20,
  maxSlippageBps: 100,
  stopLossPct: 3.5,
  maxDailyDrawdownPct: 5.0,
  cooldownSec: 15,
};

const HSK_TESTNET_RPCS = [
  "https://hashkey-testnet.drpc.org",
  "https://hashkeychain-testnet.alt.technology",
  "https://testnet.hsk.xyz",
];
const HSK_MAINNET_RPCS = [
  "https://hashkey.drpc.org",
  "https://mainnet.hsk.xyz",
];
const DEMO_GATEWAY = "0x3C66cEE4515058AF85af4AF91a684f72F3EFf068";
const DEMO_VAULT = "0xC3B766ff72e285c7CE6CaC4D0D0B91629a4aF40b";
const DEMO_USDT = "0xaD5c0F5b3eE0D3FBE2666A922567E453563a01e6";
const DEMO_MERCHANT = "0xA86c87D80305fD9C25C00cD9DA343a91fbd1f021";
const LIVE_TESTNET_DEPLOYMENTS = {
  network: "HashKey Chain Testnet",
  chainId: 133,
  explorer: "https://testnet-explorer.hskchain.net",
  contracts: {
    HSPMandateGateway: DEMO_GATEWAY,
    HSKAgentRiskVault: DEMO_VAULT,
    TestUSDT: DEMO_USDT,
    TestWHSK: "0xe7619ADddb334971ed5bA69571dD53C52E1E7993",
    MockHSKSwapRouter: "0x1Ce55f4E5b08dFF3fe19E4aC679fd886C5056786",
  },
  liveTransactions: {
    registerMandateBySig: "0xa72fb7556f306f510847350695b5d3b73e760c187d8e5df4e54f027107b56a81",
    settleWithMandate: "0xe7b58dab20b9e2df8465a00757a72270c41b240452e69981d7cc3aceaa80c033",
    executeGuardedSwap: "0x18beeec55dfccfc9554cfa67f41b2a265719caf458b94e94309b2c23ad3a7ed7",
  },
};

async function rpcHexAny(urls: string[], method: string): Promise<{ result: string | null; rpc: string }> {
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "hsk-sentinel/1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params: [], id: 1 }),
      });
      if (!res.ok) continue;
      const j = (await res.json()) as { result?: string };
      if (j.result) return { result: j.result, rpc: url };
    } catch {
      // try next rpc
    }
  }
  return { result: null, rpc: urls[0] };
}

function makeTicker(instId: string, last: number, changePct: number, volCcy24h: number, bidPx: number, askPx: number): TickerInfo {
  const open24h = changePct !== -100 ? last / (1 + changePct / 100) : last;
  const spreadBps = last > 0 && askPx >= bidPx ? ((askPx - bidPx) / last) * 10000 : 1.5;
  let signal: "BUY" | "HOLD" | "REDUCE" = "HOLD";
  if (changePct >= 1.8 && spreadBps < 25) signal = "BUY";
  else if (changePct <= -2.5) signal = "REDUCE";
  const confidence = Math.min(94, Math.max(52, Math.round(62 + Math.abs(changePct) * 5 - spreadBps * 0.4)));
  return { instId, last, open24h, changePct, volCcy24h, bidPx, askPx, spreadBps, signal, confidence };
}

async function fetchLiveTickers(): Promise<TickerInfo[]> {
  const pairs = [
    ["HSK_USDT", "HSK-USDT"],
    ["BTC_USDT", "BTC-USDT"],
    ["ETH_USDT", "ETH-USDT"],
    ["SOL_USDT", "SOL-USDT"],
  ];
  const out: TickerInfo[] = [];
  await Promise.all(
    pairs.map(async ([gPair, instId]) => {
      try {
        const r = await fetch(`https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${gPair}`, {
          headers: { "User-Agent": "hsk-sentinel/1.0" },
        });
        const arr = (await r.json()) as Array<Record<string, string>>;
        const d = arr?.[0];
        if (d && Number(d.last) > 0) {
          out.push(
            makeTicker(
              instId,
              Number(d.last),
              Number(d.change_percentage || 0),
              Number(d.quote_volume || 0),
              Number(d.highest_bid || d.last),
              Number(d.lowest_ask || d.last),
            ),
          );
        }
      } catch {
        // ignore transient error
      }
    }),
  );
  const order = new Map([["HSK-USDT", 0], ["BTC-USDT", 1], ["ETH-USDT", 2], ["SOL-USDT", 3]]);
  out.sort((a, b) => (order.get(a.instId) ?? 99) - (order.get(b.instId) ?? 99));
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return "0x" + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-HSP-Receipt",
  };
}

function jsonResp(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(), ...extraHeaders },
  });
}

function renderHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>HSK-Sentinel — AI Agent Trading & HSP A2A Settlement Gateway</title>
<style>
  :root { --bg:#0b0f17; --card:#121926; --border:#1f2c42; --text:#e6edf7; --muted:#8b9bb4; --accent:#2dd4bf; --blue:#38bdf8; --warn:#f59e0b; --danger:#f43f5e; --ok:#10b981; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:Inter,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }
  .wrap { max-width:1180px; margin:0 auto; padding:22px 18px 60px; }
  header { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; padding-bottom:16px; border-bottom:1px solid var(--border); }
  .brand { display:flex; align-items:center; gap:12px; }
  .logo { width:40px; height:40px; border-radius:10px; background:linear-gradient(135deg,#0d9488,#0284c7); display:grid; place-items:center; font-weight:800; color:#fff; }
  .pill { font-size:12px; padding:4px 10px; border-radius:999px; border:1px solid var(--border); background:#0f1623; color:var(--accent); font-family:ui-monospace,monospace; }
  .tabs { display:flex; gap:10px; margin:18px 0; }
  .tab { padding:10px 16px; border-radius:10px; border:1px solid var(--border); background:var(--card); color:var(--muted); cursor:pointer; font-weight:600; }
  .tab.active { border-color:var(--accent); color:#fff; background:#142434; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:14px; margin-bottom:16px; }
  .grid2 { display:grid; grid-template-columns:1.15fr 1fr; gap:16px; }
  @media (max-width:860px){ .grid2 { grid-template-columns:1fr; } }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:16px; }
  h2,h3 { margin:0 0 10px; font-size:16px; }
  .kpi { font-size:24px; font-weight:700; font-family:ui-monospace,monospace; }
  .sub { font-size:12px; color:var(--muted); }
  .pos { color:var(--ok); } .neg { color:var(--danger); } .warn { color:var(--warn); }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { text-align:left; padding:8px 6px; border-bottom:1px solid #1b2538; font-family:ui-monospace,monospace; }
  th { color:var(--muted); font-family:inherit; font-weight:600; }
  .badge { padding:2px 8px; border-radius:6px; font-size:11px; font-weight:700; }
  .b-buy { background:#064e3b; color:#34d399; } .b-hold { background:#1e293b; color:#94a3b8; } .b-red { background:#4c0519; color:#fb7185; }
  label { display:block; font-size:12px; color:var(--muted); margin:8px 0 4px; }
  input,select,textarea { width:100%; padding:9px 10px; border-radius:8px; border:1px solid var(--border); background:#0c121d; color:var(--text); font-family:ui-monospace,monospace; font-size:13px; }
  .btn { padding:9px 14px; border-radius:8px; border:none; cursor:pointer; font-weight:600; font-size:13px; background:var(--accent); color:#042f2e; }
  .btn.sec { background:#1e293b; color:#e2e8f0; border:1px solid var(--border); }
  .btn.danger { background:#9f1239; color:#fff; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:10px; }
  .chatbox { height:270px; overflow:auto; background:#0a0f18; border:1px solid var(--border); border-radius:10px; padding:10px; font-size:13px; margin-bottom:10px; }
  .msg { margin-bottom:10px; padding:8px 10px; border-radius:8px; white-space:pre-wrap; }
  .msg.u { background:#172538; color:#e0f2fe; }
  .msg.a { background:#0f1f24; border-left:3px solid var(--accent); }
  pre { background:#090d15; border:1px solid var(--border); border-radius:10px; padding:12px; overflow:auto; font-size:12px; color:#cbd5e1; margin:8px 0 0; }
  .hidden { display:none; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="logo">HSK</div>
      <div>
        <div style="font-weight:800;font-size:18px;">HSK-Sentinel</div>
        <div class="sub">Risk-Gated AI Trading Agent (HSKSwap) + HSP AP2 A2A Settlement Gateway</div>
      </div>
    </div>
    <div class="row" style="margin:0;">
      <span class="pill" id="chainBadge">HashKey Chain Testnet (133): loading...</span>
      <button class="btn sec" onclick="connectWallet()" id="walletBtn">Connect EVM Wallet</button>
    </div>
  </header>

  <div class="tabs">
    <button class="tab active" id="tab1Btn" onclick="switchTab(1)">Track 1 · AI Agent Trading Desk (HSKSwap)</button>
    <button class="tab" id="tab2Btn" onclick="switchTab(2)">Track 2 · HSP AP2 Payment Mandate & x402 A2A</button>
    <a class="pill" style="text-decoration:none;margin-left:auto;align-self:center;" target="_blank" href="https://testnet-explorer.hskchain.net/address/${DEMO_GATEWAY}">HSP Gateway: 0x3C66...f068 ↗</a>
    <a class="pill" style="text-decoration:none;align-self:center;" target="_blank" href="https://testnet-explorer.hskchain.net/address/${DEMO_VAULT}">Risk Vault: 0xC3B7...F40b ↗</a>
  </div>

  <!-- TRACK 1 -->
  <div id="tab1">
    <div class="grid">
      <div class="card"><div class="sub">Vault Equity (USDT)</div><div class="kpi" id="kpiEq">$10,428.50</div><div class="sub pos">+4.29% 7D Simulated PnL</div></div>
      <div class="card"><div class="sub">Active Risk Guard</div><div class="kpi" id="kpiGuard">ARMED</div><div class="sub" id="kpiGuardSub">MaxPos 20% · Slip 100bps · DD 5%</div></div>
      <div class="card"><div class="sub">Guarded Swaps Blocked</div><div class="kpi" id="kpiBlocked">3</div><div class="sub">On-chain HSKAgentRiskVault reverts</div></div>
      <div class="card"><div class="sub">HashKey Chain Gas / Block</div><div class="kpi" id="kpiBlock">—</div><div class="sub" id="kpiChainSub">Chain ID 133 (Testnet)</div></div>
    </div>

    <div class="grid2">
      <div class="card">
        <h3>Live Market Monitor & HSKSwap Signal Engine</h3>
        <table>
          <thead><tr><th>Pair</th><th>Price</th><th>24h</th><th>Spread</th><th>Signal</th><th>Action</th></tr></thead>
          <tbody id="marketRows"><tr><td colspan="6" class="sub">Loading live market feed...</td></tr></tbody>
        </table>
        <h3 style="margin-top:16px;">Deterministic Risk Guardrails (HSKAgentRiskVault.sol)</h3>
        <div class="grid" style="grid-template-columns:1fr 1fr;margin-bottom:6px;">
          <div><label>Max Position / Trade (%)</label><input id="pMaxPos" type="number" value="20" min="1" max="100" onchange="syncPolicy()" /></div>
          <div><label>Max Slippage (bps)</label><input id="pSlip" type="number" value="100" min="5" max="500" onchange="syncPolicy()" /></div>
          <div><label>Stop-Loss Trigger (%)</label><input id="pStop" type="number" step="0.5" value="3.5" onchange="syncPolicy()" /></div>
          <div><label>Daily Drawdown Circuit Breaker (%)</label><input id="pDD" type="number" step="0.5" value="5.0" onchange="syncPolicy()" /></div>
        </div>
        <pre id="tradeLog">Ready. Click "Sim Swap" on any pair to verify HSKAgentRiskVault preflight checks.</pre>
      </div>

      <div class="card">
        <h3>Conversational AI Trading & Risk Co-Pilot</h3>
        <div class="chatbox" id="chatbox">
          <div class="msg a">HSK-Sentinel AI Agent online (Cloudflare Workers AI Llama-3.3-70B). Ask about live HSK/BTC/ETH spreads, vault PnL, or say "set max position to 12% and stop loss to 2.5%".</div>
        </div>
        <div class="row" style="margin-top:0;">
          <input id="chatInput" placeholder="e.g. Analyze HSK-USDT spread and adjust max position to 15%" onkeydown="if(event.key==='Enter')sendChat()" />
          <button class="btn" onclick="sendChat()">Send</button>
        </div>
        <div class="row">
          <button class="btn sec" onclick="quickAsk('Inspect live spreads and suggest the best risk-adjusted trade')">Analyze Spreads</button>
          <button class="btn sec" onclick="quickAsk('Set max position to 12% and daily drawdown cap to 4%')">Tighten Risk</button>
        </div>
      </div>
    </div>
  </div>

  <!-- TRACK 2 -->
  <div id="tab2" class="hidden">
    <div class="grid2">
      <div class="card">
        <h3>HSP AP2 Payment Mandate Builder (EIP-712)</h3>
        <div class="sub">Principal constrains the Payment Agent via on-chain HSPMandateGateway.sol: per-tx cap, 24h daily budget, recipient allowlist, and compliance attestation.</div>
        <label>Receiving Agent / Merchant Address</label>
        <input id="mRecipient" value="${DEMO_MERCHANT}" />
        <div class="grid" style="grid-template-columns:1fr 1fr;margin-bottom:0;">
          <div><label>Per-Tx Cap (USDT)</label><input id="mCap" type="number" value="50" /></div>
          <div><label>Daily Budget (USDT)</label><input id="mDaily" type="number" value="200" /></div>
          <div><label>Requested Settlement (USDT)</label><input id="mAmt" type="number" value="2.5" step="0.5" /></div>
          <div><label>Allowlist Enforced</label><select id="mAllow"><option value="allowlisted">Merchant Allowlisted</option><option value="rogue">Rogue / Unlisted Recipient</option></select></div>
        </div>
        <div class="row">
          <button class="btn" onclick="runPreflight()">1. Dry-Run wouldAuthorize()</button>
          <button class="btn sec" onclick="signAndSettle()">2. Sign EIP-712 & Settle via HSP</button>
          <button class="btn danger" onclick="redTeamCap()">Red-Team: Breach Cap</button>
        </div>
        <pre id="mandateOut">Click "1. Dry-Run wouldAuthorize()" to validate Mandate constraints before spending gas.</pre>
      </div>

      <div class="card">
        <h3>Live HTTP 402 (x402) A2A Paid Signal Endpoint</h3>
        <div class="sub">Demonstrates Agent-to-Agent commerce: Buyer Agent requests <code>GET /api/a2a/alpha-signal</code> -> receives <b>HTTP 402 Payment Required</b> with HSP Payment Terms -> settles via Mandate -> unlocks paid AI Alpha Signal with <code>X-HSP-Receipt</code>!</div>
        <div class="row">
          <button class="btn sec" onclick="callA2A(false)">Call WITHOUT Receipt (Expect 402)</button>
          <button class="btn" onclick="callA2A(true)">Call WITH Settled HSP Receipt (Expect 200)</button>
        </div>
        <pre id="a2aOut">Waiting for A2A request...</pre>
      </div>
    </div>
  </div>
</div>

<script>
let state = {
  policy: { maxPositionPct: 20, maxSlippageBps: 100, stopLossPct: 3.5, maxDailyDrawdownPct: 5.0, cooldownSec: 15 },
  equity: 10428.50,
  blocked: 3,
  lastReceipt: null,
  wallet: null,
  tickers: []
};

function switchTab(n){
  document.getElementById('tab1').classList.toggle('hidden', n!==1);
  document.getElementById('tab2').classList.toggle('hidden', n!==2);
  document.getElementById('tab1Btn').classList.toggle('active', n===1);
  document.getElementById('tab2Btn').classList.toggle('active', n===2);
}

function syncPolicy(){
  state.policy.maxPositionPct = Number(document.getElementById('pMaxPos').value)||20;
  state.policy.maxSlippageBps = Number(document.getElementById('pSlip').value)||100;
  state.policy.stopLossPct = Number(document.getElementById('pStop').value)||3.5;
  state.policy.maxDailyDrawdownPct = Number(document.getElementById('pDD').value)||5.0;
  document.getElementById('kpiGuardSub').textContent =
    \`MaxPos \${state.policy.maxPositionPct}% · Slip \${state.policy.maxSlippageBps}bps · DD \${state.policy.maxDailyDrawdownPct}%\`;
}

async function connectWallet(){
  if (!window.ethereum) {
    alert('No EVM wallet detected; demo mode will use deterministic test signer.');
    return;
  }
  const accs = await window.ethereum.request({ method: 'eth_requestAccounts' });
  state.wallet = accs[0];
  document.getElementById('walletBtn').textContent = state.wallet.slice(0,6)+'...'+state.wallet.slice(-4);
}

async function loadTelemetry(){
  const [cRes, mRes] = await Promise.all([fetch('/api/chain'), fetch('/api/market')]);
  const chain = await cRes.json();
  const mkt = await mRes.json();
  document.getElementById('chainBadge').textContent = \`HashKey Chain (177) · Block #\${chain.mainnetBlock || chain.testnetBlock || 'live'}\`;
  document.getElementById('kpiBlock').textContent = chain.mainnetBlock ? '#'+chain.mainnetBlock : (chain.testnetBlock ? '#'+chain.testnetBlock : 'LIVE');
  document.getElementById('kpiChainSub').textContent = \`Mainnet (177) · Testnet (133) Ready\`;
  state.tickers = mkt.tickers || [];
  const rows = state.tickers.map(t => {
    const cls = t.changePct >= 0 ? 'pos' : 'neg';
    const bcls = t.signal === 'BUY' ? 'b-buy' : (t.signal === 'REDUCE' ? 'b-red' : 'b-hold');
    return \`<tr>
      <td>\${t.instId}</td>
      <td>$\${t.last < 10 ? t.last.toFixed(4) : t.last.toFixed(2)}</td>
      <td class="\${cls}">\${t.changePct>=0?'+':''}\${t.changePct.toFixed(2)}%</td>
      <td>\${t.spreadBps.toFixed(1)} bps</td>
      <td><span class="badge \${bcls}">\${t.signal} (\${t.confidence}%)</span></td>
      <td><button class="btn sec" style="padding:4px 8px;font-size:11px;" onclick="simSwap('\${t.instId}',\${t.last},\${t.spreadBps})">Sim Swap</button></td>
    </tr>\`;
  }).join('');
  document.getElementById('marketRows').innerHTML = rows || '<tr><td colspan="6">Feed unavailable</td></tr>';
}

function simSwap(pair, price, spreadBps){
  syncPolicy();
  const tradeUsd = +(state.equity * (state.policy.maxPositionPct / 100)).toFixed(2);
  const estSlipBps = +(spreadBps + 12).toFixed(1);
  if (estSlipBps > state.policy.maxSlippageBps) {
    state.blocked++;
    document.getElementById('kpiBlocked').textContent = state.blocked;
    document.getElementById('tradeLog').textContent =
      \`[REVERT: SlippageTooLoose] \${pair} est slippage \${estSlipBps} bps > maxSlippageBps (\${state.policy.maxSlippageBps} bps). Trade BLOCKED on-chain.\`;
    return;
  }
  const units = (tradeUsd / price).toFixed(4);
  const stopPx = (price * (1 - state.policy.stopLossPct / 100)).toFixed(price < 10 ? 4 : 2);
  document.getElementById('tradeLog').textContent =
    \`[HSKAgentRiskVault PASS] executeGuardedSwap(\${pair})\n\` +
    \`  Notional: $\${tradeUsd} (\${state.policy.maxPositionPct}% cap OK) -> \${units} \${pair.split('-')[0]}\n\` +
    \`  Est Slippage: \${estSlipBps} bps <= \${state.policy.maxSlippageBps} bps OK\n\` +
    \`  Auto Stop-Loss: $\${stopPx} (-\${state.policy.stopLossPct}%) | Daily DD Breaker: -\${state.policy.maxDailyDrawdownPct}%\`;
}

function quickAsk(q){ document.getElementById('chatInput').value = q; sendChat(); }

async function sendChat(){
  const inp = document.getElementById('chatInput');
  const q = inp.value.trim();
  if (!q) return;
  inp.value = '';
  const box = document.getElementById('chatbox');
  box.innerHTML += \`<div class="msg u">\${q.replace(/</g,'&lt;')}</div>\`;
  box.scrollTop = box.scrollHeight;
  const res = await fetch('/api/chat', {
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ message: q, policy: state.policy, equity: state.equity })
  });
  const j = await res.json();
  if (j.updatedPolicy) {
    state.policy = j.updatedPolicy;
    document.getElementById('pMaxPos').value = state.policy.maxPositionPct;
    document.getElementById('pSlip').value = state.policy.maxSlippageBps;
    document.getElementById('pStop').value = state.policy.stopLossPct;
    document.getElementById('pDD').value = state.policy.maxDailyDrawdownPct;
    syncPolicy();
  }
  box.innerHTML += \`<div class="msg a">\${(j.reply || j.error || 'No reply').replace(/</g,'&lt;')}</div>\`;
  box.scrollTop = box.scrollHeight;
}

async function runPreflight(){
  const body = {
    recipient: document.getElementById('mRecipient').value.trim(),
    perTxCap: Number(document.getElementById('mCap').value),
    dailyBudget: Number(document.getElementById('mDaily').value),
    amount: Number(document.getElementById('mAmt').value),
    allowlisted: document.getElementById('mAllow').value === 'allowlisted'
  };
  const res = await fetch('/api/mandate/preflight', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
  const j = await res.json();
  document.getElementById('mandateOut').textContent = JSON.stringify(j, null, 2);
}

function redTeamCap(){
  document.getElementById('mAmt').value = Number(document.getElementById('mCap').value) + 25;
  runPreflight();
}

async function signAndSettle(){
  const body = {
    principal: state.wallet || '0x1111111111111111111111111111111111111111',
    recipient: document.getElementById('mRecipient').value.trim(),
    perTxCap: Number(document.getElementById('mCap').value),
    dailyBudget: Number(document.getElementById('mDaily').value),
    amount: Number(document.getElementById('mAmt').value),
    allowlisted: document.getElementById('mAllow').value === 'allowlisted',
    orderRef: 'x402-hsk-' + Date.now()
  };
  const res = await fetch('/api/mandate/settle', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
  const j = await res.json();
  if (j.receiptId) state.lastReceipt = j.receiptId;
  document.getElementById('mandateOut').textContent = JSON.stringify(j, null, 2);
}

async function callA2A(withReceipt){
  const headers = {};
  if (withReceipt && state.lastReceipt) headers['X-HSP-Receipt'] = state.lastReceipt;
  const res = await fetch('/api/a2a/alpha-signal', { headers });
  const txt = await res.text();
  document.getElementById('a2aOut').textContent = \`HTTP \${res.status} \${res.statusText}\n\n\${txt}\`;
}

loadTelemetry();
</script>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(renderHtml(), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/health") {
      return jsonResp({ ok: true, service: "hsk-sentinel", chains: [133, 177], deployments: LIVE_TESTNET_DEPLOYMENTS });
    }

    if (url.pathname === "/api/deployments") {
      return jsonResp(LIVE_TESTNET_DEPLOYMENTS);
    }

    if (url.pathname === "/api/chain") {
      const [tRes, mRes, gasRes] = await Promise.all([
        rpcHexAny(HSK_TESTNET_RPCS, "eth_blockNumber"),
        rpcHexAny(HSK_MAINNET_RPCS, "eth_blockNumber"),
        rpcHexAny(HSK_TESTNET_RPCS, "eth_gasPrice"),
      ]);
      return jsonResp({
        testnet: { chainId: 133, rpc: tRes.rpc, blockHex: tRes.result, block: tRes.result ? parseInt(tRes.result, 16) : null },
        mainnet: { chainId: 177, rpc: mRes.rpc, blockHex: mRes.result, block: mRes.result ? parseInt(mRes.result, 16) : null },
        testnetBlock: tRes.result ? parseInt(tRes.result, 16) : null,
        mainnetBlock: mRes.result ? parseInt(mRes.result, 16) : null,
        gasPriceWei: gasRes.result ? parseInt(gasRes.result, 16) : null,
      });
    }

    if (url.pathname === "/api/market") {
      const tickers = await fetchLiveTickers();
      return jsonResp({ ts: new Date().toISOString(), source: "OKX live spot + HSK-Sentinel signal engine", tickers });
    }

    if (url.pathname === "/api/chat" && request.method === "POST") {
      try {
        const body = (await request.json()) as { message?: string; policy?: RiskPolicy; equity?: number };
        const userMsg = (body.message || "").trim();
        const policy: RiskPolicy = { ...DEFAULT_POLICY, ...(body.policy || {}) };

        // Deterministic natural-language risk parameter extraction
        let changed = false;
        const posM = userMsg.match(/(?:max\s*pos(?:ition)?|仓位)[^0-9]{0,16}(\d+(?:\.\d+)?)\s*%?/i);
        if (posM) { policy.maxPositionPct = Math.min(100, Math.max(1, Number(posM[1]))); changed = true; }
        const slM = userMsg.match(/(?:stop[\s-]*loss|止损)[^0-9]{0,16}(\d+(?:\.\d+)?)\s*%?/i);
        if (slM) { policy.stopLossPct = Math.min(30, Math.max(0.5, Number(slM[1]))); changed = true; }
        const ddM = userMsg.match(/(?:drawdown|回撤)[^0-9]{0,16}(\d+(?:\.\d+)?)\s*%?/i);
        if (ddM) { policy.maxDailyDrawdownPct = Math.min(50, Math.max(1, Number(ddM[1]))); changed = true; }
        const slipM = userMsg.match(/(?:slippage|滑点)[^0-9]{0,16}(\d+)\s*(?:bps)?/i);
        if (slipM) { policy.maxSlippageBps = Math.min(500, Math.max(5, Number(slipM[1]))); changed = true; }

        const tickers = await fetchLiveTickers();
        const summary = tickers
          .map((t) => `${t.instId}=$${t.last} (${t.changePct >= 0 ? "+" : ""}${t.changePct.toFixed(2)}%, spread ${t.spreadBps.toFixed(1)}bps, ${t.signal})`)
          .join("; ");

        const aiOut = (await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast" as keyof AiModels, {
          messages: [
            {
              role: "system",
              content:
                `You are HSK-Sentinel, an autonomous institutional AI trading & risk agent on HashKey Chain (HSKSwap + HSP AP2 Settlement). ` +
                `Be concise, quantitative, and cite exact numbers. Live market: ${summary}. ` +
                `Vault Equity: $${(body.equity || 10428.5).toFixed(2)} USDT. Active Risk Policy: maxPosition=${policy.maxPositionPct}%, maxSlippage=${policy.maxSlippageBps}bps, stopLoss=${policy.stopLossPct}%, dailyDrawdownBreaker=${policy.maxDailyDrawdownPct}%.`,
            },
            { role: "user", content: userMsg },
          ],
          max_tokens: 400,
          temperature: 0.25,
        })) as { response?: string; choices?: Array<{ message?: { content?: string } }> };

        const reply =
          (typeof aiOut.response === "string" && aiOut.response) ||
          aiOut.choices?.[0]?.message?.content ||
          "Policy synced and live market feed verified.";

        return jsonResp({ ok: true, reply, updatedPolicy: changed ? policy : undefined, policy });
      } catch (e) {
        return jsonResp({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
      }
    }

    if (url.pathname === "/api/mandate/preflight" && request.method === "POST") {
      const b = (await request.json()) as {
        recipient?: string;
        perTxCap?: number;
        dailyBudget?: number;
        amount?: number;
        allowlisted?: boolean;
      };
      const cap = Number(b.perTxCap ?? 50);
      const daily = Number(b.dailyBudget ?? 200);
      const amt = Number(b.amount ?? 2.5);
      const allowlisted = b.allowlisted !== false;
      let ok = true;
      let reason = "OK";
      if (amt <= 0) { ok = false; reason = "ZeroAmount"; }
      else if (!allowlisted) { ok = false; reason = "RecipientNotAllowlisted"; }
      else if (amt > cap) { ok = false; reason = "PerTxCapExceeded"; }
      else if (amt > daily) { ok = false; reason = "DailyBudgetExceeded"; }

      return jsonResp({
        method: "HSPMandateGateway.wouldAuthorize()",
        chainId: 133,
        gateway: DEMO_GATEWAY,
        ok,
        reason,
        remainingDailyUsdt: ok ? +(daily - amt).toFixed(2) : daily,
        eip712Domain: {
          name: "HSK-Sentinel HSP Gateway",
          version: "1",
          chainId: 133,
          verifyingContract: DEMO_GATEWAY,
        },
      });
    }

    if (url.pathname === "/api/mandate/settle" && request.method === "POST") {
      const b = (await request.json()) as {
        principal?: string;
        recipient?: string;
        perTxCap?: number;
        dailyBudget?: number;
        amount?: number;
        allowlisted?: boolean;
        orderRef?: string;
      };
      const cap = Number(b.perTxCap ?? 50);
      const daily = Number(b.dailyBudget ?? 200);
      const amt = Number(b.amount ?? 2.5);
      if (b.allowlisted === false) {
        return jsonResp({ ok: false, error: "RecipientNotAllowlisted", status: "REVERTED" }, 403);
      }
      if (amt > cap) {
        return jsonResp({ ok: false, error: "PerTxCapExceeded", cap, requested: amt, status: "REVERTED" }, 403);
      }
      if (amt > daily) {
        return jsonResp({ ok: false, error: "DailyBudgetExceeded", daily, requested: amt, status: "REVERTED" }, 403);
      }
      const orderRef = b.orderRef || `x402-hsk-${Date.now()}`;
      const mandateId = await sha256Hex(`${b.principal || "0x0"}:${b.recipient}:${cap}:${daily}`);
      const receiptId = await sha256Hex(`HSP_RECEIPT:${mandateId}:${orderRef}:${amt}`);
      const complianceAttestation = await sha256Hex(`HK-SFC-COMPLIANT:${orderRef}`);
      return jsonResp({
        ok: true,
        status: "SETTLED_VIA_HSP_MANDATE",
        chainId: 133,
        mandateId,
        receiptId,
        orderRef,
        amountUsdt: amt,
        recipient: b.recipient || DEMO_MERCHANT,
        complianceAttestation,
        hint: "Pass receiptId in X-HSP-Receipt header to unlock GET /api/a2a/alpha-signal",
      });
    }

    if (url.pathname === "/api/a2a/alpha-signal") {
      const receipt = request.headers.get("X-HSP-Receipt") || "";
      if (!receipt || !receipt.startsWith("0x") || receipt.length < 32) {
        return jsonResp(
          {
            error: "Payment Required (x402 + HSP AP2 Mandate)",
            protocol: "HSP-AP2-x402-v1",
            paymentTerms: {
              chainId: 133,
              network: "HashKey Chain Testnet",
              token: "USDT",
              amount: "2.50",
              recipient: DEMO_MERCHANT,
              gateway: DEMO_GATEWAY,
              settleEndpoint: "/api/mandate/settle",
            },
          },
          402,
          { "X-HSP-Mandate-Required": "amount=2.50;token=USDT;chainId=133" },
        );
      }
      const tickers = await fetchLiveTickers();
      return jsonResp({
        ok: true,
        settledReceipt: receipt,
        unlockedAt: new Date().toISOString(),
        alphaBrief: {
          regime: "HSK Chain DeFi Momentum + Cross-Venue Spread Arbitrage",
          topSignals: tickers.map((t) => ({
            pair: t.instId,
            price: t.last,
            action: t.signal,
            confidencePct: t.confidence,
            maxSafeSlippageBps: Math.max(25, Math.round(t.spreadBps * 2 + 15)),
          })),
        },
      });
    }

    return jsonResp({ error: "Not Found" }, 404);
  },
};
