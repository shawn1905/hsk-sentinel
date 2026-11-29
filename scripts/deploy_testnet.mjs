import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const load = (name) => JSON.parse(fs.readFileSync(path.join(root, "artifacts", `${name}.json`), "utf8"));

const RPC = process.env.HSK_RPC || "https://testnet.hsk.xyz";
const PK = process.env.DEPLOYER_PRIVATE_KEY;

if (!PK) {
  console.error("Set DEPLOYER_PRIVATE_KEY (funded with testnet HSK on Chain ID 133) to deploy.");
  process.exit(1);
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  const wallet = new ethers.Wallet(PK, provider);
  console.log(`Deploying HSK-Sentinel to Chain ID ${net.chainId} from ${wallet.address}`);

  const deploy = async (name, args = []) => {
    const art = load(name);
    const factory = new ethers.ContractFactory(art.abi, art.bytecode, wallet);
    const c = await factory.deploy(...args);
    await c.waitForDeployment();
    const addr = await c.getAddress();
    console.log(`  ${name}: ${addr}`);
    return addr;
  };

  const usdt = await deploy("MockERC20", ["Test Tether USD", "USDT", 6]);
  const router = await deploy("MockHSKSwapRouter");
  const gateway = await deploy("HSPMandateGateway");
  const vault = await deploy("HSKAgentRiskVault", [wallet.address, usdt, router]);

  const out = { chainId: Number(net.chainId), rpc: RPC, deployer: wallet.address, usdt, router, gateway, vault };
  fs.writeFileSync(path.join(root, "deployments.testnet.json"), JSON.stringify(out, null, 2));
  console.log("Saved deployments.testnet.json");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
