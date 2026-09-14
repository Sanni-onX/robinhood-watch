// Compiles contracts/HoneypotSim.sol and writes its *deployed* (runtime) bytecode to
// src/safety/sim.bytecode.json. Runtime, not creation: we inject it at an address via
// eth_call state override, we never run a constructor.
import solc from 'solc';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'contracts', 'HoneypotSim.sol'), 'utf8');

const input = {
  language: 'Solidity',
  sources: { 'HoneypotSim.sol': { content: source } },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { '*': { '*': ['evm.deployedBytecode.object', 'abi'] } },
  },
};

const out = JSON.parse(solc.compile(JSON.stringify(input)));
const errs = (out.errors ?? []).filter((e) => e.severity === 'error');
if (errs.length) {
  for (const e of errs) console.error(e.formattedMessage);
  process.exit(1);
}
for (const w of out.errors ?? []) console.warn(w.formattedMessage);

const c = out.contracts['HoneypotSim.sol']['HoneypotSim'];
const runtime = '0x' + c.evm.deployedBytecode.object;

mkdirSync(join(root, 'src', 'safety'), { recursive: true });
writeFileSync(
  join(root, 'src', 'safety', 'sim.bytecode.json'),
  JSON.stringify({ deployedBytecode: runtime, abi: c.abi }, null, 2),
);
console.log(`ok: runtime bytecode ${(runtime.length - 2) / 2} bytes -> src/safety/sim.bytecode.json`);
