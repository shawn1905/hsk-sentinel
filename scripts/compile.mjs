import fs from "node:fs";
import path from "node:path";
import solc from "solc";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const contractsDir = path.join(root, "contracts");
const artifactsDir = path.join(root, "artifacts");
fs.mkdirSync(artifactsDir, { recursive: true });

const sources = {};
for (const file of fs.readdirSync(contractsDir)) {
  if (file.endsWith(".sol")) {
    sources[file] = { content: fs.readFileSync(path.join(contractsDir, file), "utf8") };
  }
}

const input = {
  language: "Solidity",
  sources,
  settings: {
    evmVersion: "paris",
    viaIR: true,
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));
if (output.errors) {
  const fatal = output.errors.filter((e) => e.severity === "error");
  for (const e of output.errors) console.error(e.formattedMessage);
  if (fatal.length > 0) process.exit(1);
}

let count = 0;
for (const [file, contracts] of Object.entries(output.contracts)) {
  for (const [name, data] of Object.entries(contracts)) {
    fs.writeFileSync(
      path.join(artifactsDir, `${name}.json`),
      JSON.stringify({ abi: data.abi, bytecode: "0x" + data.evm.bytecode.object }, null, 2)
    );
    count++;
    console.log(`Compiled ${file}:${name} (${data.evm.bytecode.object.length / 2} bytes)`);
  }
}
console.log(`Done: ${count} artifacts written to artifacts/`);
