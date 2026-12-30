/**
 * Server-side NFT ownership check, shared by /api/verify-ownership and /api/mint-card.
 *
 * Primary: Helius DAS `getAsset` (works for legacy, Core, Token-2022 and compressed NFTs).
 * Fallback: `getParsedTokenAccountsByOwner` on the RPC for classic SPL NFTs.
 * Every network call has a hard timeout so a slow provider can never hang the Forge.
 */

import { Connection, PublicKey } from '@solana/web3.js';

const STEP_TIMEOUT_MS = 7000;

function rpcUrl(): string {
  return process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';
}

/** DAS lives on the Helius endpoint. Prefer an explicit key, else reuse the RPC URL if it is Helius. */
function dasUrl(): string | null {
  const pick = (raw?: string): string | null => {
    if (!raw) return null;
    let v = raw.trim().replace(/^["']|["']$/g, '');
    const m = v.match(/api-key=([A-Za-z0-9-]+)/);
    if (m) v = m[1];
    return /^[A-Za-z0-9-]{8,}$/.test(v) ? v : null;
  };
  const key = pick(process.env.HELIUS_API_KEY) || (rpcUrl().includes('helius-rpc.com') ? pick(rpcUrl()) : null);
  return key ? `https://mainnet.helius-rpc.com/?api-key=${key}` : null;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

export function isValidPublicKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false;
  try {
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}

export interface OwnershipResult {
  /** true/false when the chain gave a definitive answer; null when it could not be determined */
  owned: boolean | null;
  error?: string;
}

export async function checkNftOwnership(wallet: string, nft: string): Promise<OwnershipResult> {
  if (!isValidPublicKey(wallet) || !isValidPublicKey(nft)) {
    return { owned: false, error: 'Invalid wallet or NFT address' };
  }

  // --- Method 1: Helius DAS getAsset (if configured) ---
  const dasEndpoint = dasUrl();
  if (dasEndpoint) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 'verify-ownership', method: 'getAsset', params: { id: nft } });
    for (const headers of [
      { 'Content-Type': 'application/json', Origin: 'https://www.shiftforge.io' },
      { 'Content-Type': 'application/json' },
    ] as Record<string, string>[]) {
      try {
        const res = await fetch(dasEndpoint, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
        });
        if (res.ok) {
          const data = await res.json();
          const owner: string = data?.result?.ownership?.owner || '';
          if (owner) return { owned: owner === wallet };
          break;
        }
        console.warn(`[ownership] DAS getAsset HTTP ${res.status}`);
        if (res.status !== 403) break;
      } catch (err: any) {
        console.warn('[ownership] DAS getAsset failed:', err?.message || err);
        break;
      }
    }
  }

  // --- Method 2: raw RPC token accounts (try configured RPC, then public nodes without Origin) ---
  const candidates = [
    rpcUrl(),
    'https://solana-rpc.publicnode.com',
    'https://api.mainnet-beta.solana.com',
  ].filter((u, i, a) => Boolean(u) && a.indexOf(u) === i);

  let lastErr: any = null;
  for (const endpoint of candidates) {
    try {
      const opts: any = { commitment: 'confirmed' };
      if (endpoint.includes('helius-rpc.com')) {
        opts.httpHeaders = { Origin: 'https://www.shiftforge.io' };
      }
      const connection = new Connection(endpoint, opts);
      const accounts = await withTimeout(
        connection.getParsedTokenAccountsByOwner(new PublicKey(wallet), { mint: new PublicKey(nft) }),
        STEP_TIMEOUT_MS,
        'RPC token lookup',
      );
      const owned = accounts.value.some((ta) => {
        const ui = (ta.account.data as any)?.parsed?.info?.tokenAmount?.uiAmount ?? 0;
        return ui >= 1;
      });
      return { owned };
    } catch (err: any) {
      lastErr = err;
      console.warn(`[ownership] RPC token lookup failed on ${endpoint}:`, err?.message || err);
    }
  }
  return { owned: null, error: lastErr?.message || 'Ownership lookup unavailable' };
}
