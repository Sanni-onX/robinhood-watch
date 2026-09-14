import { parseEther, type Address } from 'viem';
import { simulateRoundTrip } from '../safety/simulate.js';
import { client } from '../chain/client.js';
import { WETH } from '../chain/constants.js';

// Hardcoded cases (optional). Left empty: the live discovery below is the real test,
// and pairing a token with the wrong pool would (correctly) fail-safe as a honeypot,
// which is confusing in the output. Add {name,pool,token,v3} here to pin a specific case.
const CASES: { name: string; pool: Address; token: Address; v3: boolean }[] = [];

// token0/token1 helpers so we can auto-detect which side is the token.
const T0 = '0x0dfe1681';
const T1 = '0xd21220a7';
async function slot(pool: Address, sel: string): Promise<Address> {
  const r = await client.call({ to: pool, data: sel as any });
  return ('0x' + (r.data ?? '0x').slice(-40)) as Address;
}

async function main() {
  // Discover a fresh set of pools live so the test isn't stale.
  const gt = await fetch('https://api.geckoterminal.com/api/v2/networks/robinhood/trending_pools?page=1', {
    headers: { Accept: 'application/json' },
  }).then((r) => r.json() as any);

  const discovered: typeof CASES = [];
  for (const p of (gt.data ?? []).slice(0, 12)) {
    const pool = p.id.replace('robinhood_', '') as Address;
    const dex: string = p.relationships?.dex?.data?.id ?? '';
    const v3 = dex.includes('v3');
    const t0 = await slot(pool, T0);
    const t1 = await slot(pool, T1);
    const token = (t0.toLowerCase() === WETH.toLowerCase() ? t1 : t0) as Address;
    // skip non-WETH-quoted pairs for this prover (VIRTUAL-quoted need a different input asset)
    if (t0.toLowerCase() !== WETH.toLowerCase() && t1.toLowerCase() !== WETH.toLowerCase()) continue;
    discovered.push({
      name: `${p.attributes.name}  [${v3 ? 'v3' : 'v2'}] liq=$${Math.round(p.attributes.reserve_in_usd || 0).toLocaleString()} vol=$${Math.round(p.attributes.volume_usd?.h24 || 0).toLocaleString()}`,
      pool, token, v3,
    });
  }

  const all = [...CASES, ...discovered];
  console.log(`\nSimulating buy->sell round trip on ${all.length} live pools (0.001 WETH each)\n${'='.repeat(78)}`);
  for (const c of all) {
    const rep = await simulateRoundTrip(c.pool, c.token, c.v3, parseEther('0.001'));
    const verdict = rep.isHoneypot ? '🔴 HONEYPOT' : rep.recoveryPct >= 90 ? '🟢 CLEAN' : '🟡 TAXED';
    console.log(`\n${verdict}  ${c.name}`);
    console.log(`   pool ${c.pool}`);
    console.log(`   buyTax ${rep.buyTaxPct.toFixed(1)}%  sellTax ${rep.sellTaxPct.toFixed(1)}%  recovery ${rep.recoveryPct.toFixed(1)}%  transferOk ${rep.transferOk}`);
    if (rep.reason) console.log(`   reason: ${rep.reason}`);
  }
  console.log('\n' + '='.repeat(78));
}

main().catch((e) => { console.error(e); process.exit(1); });
