import { formatEther } from 'viem';
import type { NftSignal } from './engine.js';
import type { OfferFlip } from './opensea.js';
import { nftKeyboard, type InlineKeyboard } from '../alerts/telegram.js';

/** Inline keyboard for an NFT alert (explorer + re-check + mute). */
export function nftAlertKeyboard(contract: string): InlineKeyboard {
  return nftKeyboard(contract);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Compose an NFT mint alert. Mirrors the token alert shape so both feeds read alike. */
export function formatNftAlert(s: NftSignal): string {
  const name = s.collection.name || s.collection.symbol || s.collection.address.slice(0, 12);
  const supply = s.collection.maxSupply
    ? `${s.collection.totalSupply}/${s.collection.maxSupply} (${s.collection.mintProgressPct?.toFixed(0)}%)`
    : `${s.collection.totalSupply}/open`;
  const lines = [
    `🖼️ <b>NFT ${s.verdict.toUpperCase()}</b> · <b>${esc(name)}</b> · score ${s.score}/100`,
    `supply ${supply}${s.collection.mintPriceWei != null ? ` · mint ${Number(formatEther(s.collection.mintPriceWei)).toFixed(4)} ETH` : ''}`,
    `momentum: ${s.momentum.recentRatePerMin.toFixed(1)}/min · accel ${s.momentum.acceleration.toFixed(1)}x · ${(s.momentum.uniqueMinterRatio * 100).toFixed(0)}% unique minters`,
  ];
  if (s.mintOutEtaMin != null) lines.push(`mint-out ETA ~${s.mintOutEtaMin.toFixed(0)} min`);
  lines.push(`flip: ${esc(s.flip.note)}`);
  lines.push(``, `<code>${s.collection.address}</code>`);
  return lines.join('\n');
}

/**
 * Mint-now-instant-flip alert: an ongoing mint where a live OpenSea offer already exceeds the
 * mint cost — mint and accept the offer for a guaranteed profit, no waiting on a floor buyer.
 */
export function formatFlipAlert(opts: {
  name: string;
  address: string;
  mintPriceEth: number;
  remaining: number | null;
  flip: OfferFlip;
}): string {
  const { flip } = opts;
  const name = esc(opts.name);
  const lines = [
    `💰 <b>MINT → INSTANT FLIP</b> · <b>${name}</b>`,
    `mint <b>${opts.mintPriceEth.toFixed(4)} ETH</b> → live offer <b>${(flip.offerEth ?? 0).toFixed(4)} ETH</b>${opts.remaining != null ? ` · ${opts.remaining} left` : ''}`,
    `net profit <b>+${(flip.netProfitEth ?? 0).toFixed(4)} ETH</b> (${(flip.roiPct ?? 0).toFixed(0)}% ROI) after OpenSea fee`,
    ``,
    `mint, then Accept top offer from the collection's manage panel to lock it in.`,
    ``,
    `<code>${opts.address}</code>`,
  ];
  return lines.join('\n');
}
