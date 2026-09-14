import WebSocket from 'ws';
import { getAddress, type Address } from 'viem';
import { config } from '../config.js';
import { UNIV2_FACTORY, UNIV3_FACTORY, TOPIC } from '../chain/constants.js';

/**
 * Real-time launch detection. eth_getLogs is capped at ~1 second of history on the free
 * tier, so backfilling new pools is impossible — but websocket log subscriptions are NOT
 * range-limited, so we watch the two Uniswap factories live and decode PairCreated /
 * PoolCreated as they land. This is the only way to be early on this chain.
 *
 * The socket reconnects with backoff; a dropped connection means missed launches, so we
 * treat reconnection as first-class, not an afterthought.
 */
export interface NewPool {
  pool: Address;
  token0: Address;
  token1: Address;
  isV3: boolean;
  fee?: number;
  blockNumber: number;
  txHash: string;
}

type Handler = (p: NewPool) => void;

const word = (data: string, i: number) => '0x' + data.slice(2 + i * 64, 2 + (i + 1) * 64);
const addrFromWord = (w: string): Address => getAddress('0x' + w.slice(-40));
const addrFromTopic = (t: string): Address => getAddress('0x' + t.slice(-40));

function decode(log: any): NewPool | null {
  const topics: string[] = log.topics ?? [];
  const t0 = topics[0]?.toLowerCase();
  const data: string = log.data ?? '0x';
  const base = {
    blockNumber: log.blockNumber ? parseInt(log.blockNumber, 16) : 0,
    txHash: log.transactionHash ?? '',
  };
  try {
    if (t0 === TOPIC.PairCreated.toLowerCase()) {
      // PairCreated(token0 indexed, token1 indexed, pair, uint). pair = first data word.
      return {
        ...base, isV3: false,
        token0: addrFromTopic(topics[1]!),
        token1: addrFromTopic(topics[2]!),
        pool: addrFromWord(word(data, 0)),
      };
    }
    if (t0 === TOPIC.PoolCreated.toLowerCase()) {
      // PoolCreated(token0 indexed, token1 indexed, fee indexed, tickSpacing, pool).
      // data = [tickSpacing, pool] -> pool is the SECOND data word.
      return {
        ...base, isV3: true,
        token0: addrFromTopic(topics[1]!),
        token1: addrFromTopic(topics[2]!),
        fee: parseInt(topics[3] ?? '0x0', 16),
        pool: addrFromWord(word(data, 1)),
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function watchNewPools(onPool: Handler): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let backoff = 1000;
  let wsIdx = 0; // rotate across Alchemy keys on each reconnect (fail over on rate limit)

  const connect = () => {
    if (closed) return;
    const urls = config.rpcWss.length ? config.rpcWss : [config.rpcWs];
    const url = urls[wsIdx % urls.length]!;
    wsIdx++;
    ws = new WebSocket(url);

    ws.on('open', () => {
      backoff = 1000;
      // One subscription per (factory, topic). Alchemy lets logs filter by address+topics.
      const subs = [
        { address: UNIV2_FACTORY, topics: [TOPIC.PairCreated] },
        { address: UNIV3_FACTORY, topics: [TOPIC.PoolCreated] },
      ];
      subs.forEach((params, i) =>
        ws!.send(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'eth_subscribe', params: ['logs', params] })),
      );
      console.log(`[watcher] subscribed to v2 PairCreated + v3 PoolCreated`);
    });

    ws.on('message', (raw) => {
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.method !== 'eth_subscription') return;
      const log = msg.params?.result;
      if (!log) return;
      const np = decode(log);
      if (np) onPool(np);
    });

    ws.on('error', (e) => console.error('[watcher] ws error:', (e as Error).message));
    ws.on('close', () => {
      if (closed) return;
      console.error(`[watcher] disconnected, reconnecting in ${backoff}ms`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    });
  };

  connect();
  return () => { closed = true; ws?.close(); };
}
