// Compiles contracts/SwapExecutor.sol -> src/execute/swap.bytecode.json.
// Emits BOTH the creation bytecode (to deploy) and the runtime bytecode (to simulate a buy
// via eth_call state-override before we ever deploy or spend real money).
import solc from 'solc';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'contracts', 'SwapExecutor.sol'), 'utf8');

const input = {
  language: 'Solidity',
  sources: { 'SwapExecutor.sol': { content: source } },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { '*': { '*': ['evm.bytecode.object', 'evm.deployedBytecode.object', 'abi'] } },
  },
};

const out = JSON.parse(solc.compile(JSON.stringify(input)));
const errs = (out.errors ?? []).filter((e) => e.severity === 'error');
if (errs.length) { for (const e of errs) console.error(e.formattedMessage); process.exit(1); }
for (const w of out.errors ?? []) console.warn(w.formattedMessage);

const c = out.contracts['SwapExecutor.sol']['SwapExecutor'];
mkdirSync(join(root, 'src', 'execute'), { recursive: true });
writeFileSync(
  join(root, 'src', 'execute', 'swap.bytecode.json'),
  JSON.stringify({ creation: '0x' + c.evm.bytecode.object, deployed: '0x' + c.evm.deployedBytecode.object, abi: c.abi }, null, 2),
);
console.log(`ok: creation ${(c.evm.bytecode.object.length) / 2}b · runtime ${(c.evm.deployedBytecode.object.length) / 2}b -> src/execute/swap.bytecode.json`);
