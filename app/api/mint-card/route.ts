/**
 * POST /api/mint-card
 *
 * Verifies a SHIFT token payment transaction on Solana and records/executes the mint.
 * 1. Checks that the payment transaction exists, succeeded, and contains a token transfer
 *    of at least 500 SHIFT to the treasury wallet.
 * 2. Decodes the base64 card canvas image and uploads it to Pinata (IPFS).
 * 3. Formats card details to Metaplex metadata standard and uploads to Pinata (IPFS).
 * 4. Mints the playable NFT on-chain using Metaplex Token Metadata and transfers it
 *    directly to the user's Solana wallet.
 *
 * Request body: { signature: string, wallet: string, card: object }
 *
 * Response (success): {
 *   success: true,
 *   mintAddress: string,
 *   metadataUrl: string,
 *   imageUrl: string,
 *   signature: string
 * }
 */

import { Connection, PublicKey, Keypair } from '@solana/web3.js';
import { Metaplex, keypairIdentity } from '@metaplex-foundation/js';
import { NextResponse } from 'next/server';
import bs58 from 'bs58';
import { toMetaplexMetadata } from '@/adapters/nft-adapter.js';
import { Buffer } from 'buffer';
import { verifyWalletProof } from '@/lib/walletProof';
import { checkNftOwnership, isValidPublicKey } from '@/lib/ownership';
import { checkRateLimit, getClientIp, isValidSolanaAddress } from '@/lib/security';

const SHIFT_TOKEN_MINT = process.env.SHIFT_TOKEN_MINT || 'GG1HVvRUMeE3behg1zrXKTT3dwinGhZeWHPJekSCqiqA';
const CULTURE_TOKEN_MINT = 'BtpQ3WZsA5rpA45iNWxQJ9djSurnXhrDYMYnyNc1LDrK';
const RPC_ENDPOINTS = [
  process.env.RPC_URL ||
    (process.env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` : ''),
  'https://solana-rpc.publicnode.com',
  'https://api.mainnet-beta.solana.com',
].filter((u, i, a) => Boolean(u) && a.indexOf(u) === i);

// In-memory lock set to prevent race condition duplicate mints
// (protects the window between Pinata check and Pinata marker write)
const mintingInProgress = new Set<string>();

// Payment-signature locks auto-expire (60s) so a failed/timed-out attempt can never block a retry for long.
const paymentLocks = new Map<string, number>();
const PAYMENT_LOCK_MS = 60 * 1000;
function isPaymentLocked(sig: string): boolean {
  const t = paymentLocks.get(sig);
  if (!t) return false;
  if (Date.now() - t > PAYMENT_LOCK_MS) { paymentLocks.delete(sig); return false; }
  return true;
}

async function runWithRpcFallback<T>(queryFn: (conn: Connection) => Promise<T>): Promise<T> {
  let lastError: any = null;
  for (const rpcUrl of RPC_ENDPOINTS) {
    try {
      const conn = new Connection(rpcUrl, {
        commitment: 'confirmed',
        ...(rpcUrl.includes('helius-rpc.com') ? { httpHeaders: { Origin: 'https://www.shiftforge.io' } } : {}),
        confirmTransactionInitialTimeout: 45000,
        fetchMiddleware: (url, options, fetch) => {
          // Retry individual RPC calls up to 3 times on transient network errors
          const attemptFetch = async (attempt: number): Promise<any> => {
            try {
              return await fetch(url, options);
            } catch (err: any) {
              if (attempt < 3) {
                console.warn(`[RPC fetchMiddleware] Attempt ${attempt} failed for ${rpcUrl}: ${err.message}. Retrying in ${attempt * 500}ms...`);
                await new Promise(r => setTimeout(r, attempt * 500));
                return attemptFetch(attempt + 1);
              }
              throw err;
            }
          };
          return attemptFetch(1);
        },
      });
      // Replace WebSocket-based confirmTransaction with HTTP polling to avoid serverless `ws error: 403` hangs
      conn.confirmTransaction = (async (strategy: any, commitment: any = 'confirmed') => {
        const sig = typeof strategy === 'string' ? strategy : strategy?.signature;
        if (!sig) throw new Error('Missing transaction signature for confirmation');
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          const stRes = await conn.getSignatureStatuses([sig], { searchTransactionHistory: false });
          const st = stRes?.value?.[0];
          if (st) {
            if (st.err) {
              return { context: stRes.context, value: { err: st.err } };
            }
            const ok =
              commitment === 'finalized'
                ? st.confirmationStatus === 'finalized'
                : st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized';
            if (ok) {
              return { context: stRes.context, value: { err: null } };
            }
          }
          await new Promise((r) => setTimeout(r, 1200));
        }
        throw new Error(`Transaction ${sig} confirmation timed out after 45s`);
      }) as any;
      return await queryFn(conn);
    } catch (err: any) {
      console.warn(`RPC call failed on ${rpcUrl}: ${err.message || err}. Trying next endpoint...`);
      lastError = err;
    }
  }
  throw lastError || new Error('All Solana RPC endpoints failed.');
}

async function fetchWithRetry(url: string, options: RequestInit, retries = 3, delay = 1000): Promise<Response> {
  let lastError: any = null;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      if (res.status >= 400 && res.status < 500) return res;
      lastError = new Error(`HTTP error ${res.status}: ${await res.text()}`);
    } catch (err: any) {
      console.warn(`Fetch failed for ${url} (attempt ${i + 1}/${retries}): ${err.message || err}`);
      lastError = err;
    }
    if (i < retries - 1) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError || new Error(`Failed to fetch ${url} after ${retries} attempts.`);
}

/**
 * Utility to decode and construct the mint authority keypair.
 * Supports both standard base58 strings and JSON arrays.
 */
export function getMintAuthorityKeypair(): Keypair {
  const secret = process.env.MINT_AUTHORITY_SECRET;
  if (!secret) {
    // Never fall back to a random keypair: that would silently mint with an unfunded, unrelated authority.
    throw new Error('MINT_AUTHORITY_SECRET is not configured');
  }

  const trimmedSecret = secret.trim();

  // JSON array format
  if (trimmedSecret.startsWith('[')) {
    try {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(trimmedSecret)));
    } catch {
      throw new Error('MINT_AUTHORITY_SECRET is not a valid JSON keypair');
    }
  }

  // Base58 format
  try {
    return Keypair.fromSecretKey(bs58.decode(trimmedSecret));
  } catch {
    throw new Error('MINT_AUTHORITY_SECRET is not a valid base58 keypair');
  }
}
// In-memory cache for the official collection mint address
let cachedCollectionMint: string | null = null;

/**
 * Retrieves the official "SHIFT Card Game" Collection NFT mint address,
 * or creates it on-chain with Metaplex if it does not exist yet.
 * The mint address is pinned to Pinata so it persists across serverless executions.
 */
export async function getOrCreateCollectionMint(
  conn: Connection,
  mintAuthorityKeypair: Keypair,
  pinataJwt: string
): Promise<string | null> {
  // 1. Environment variable override
  if (process.env.COLLECTION_MINT) {
    return process.env.COLLECTION_MINT;
  }
  // 2. In-memory cache
  if (cachedCollectionMint) {
    return cachedCollectionMint;
  }
  // 3. Query Pinata for pinned collection marker
  try {
    const searchUrl = `https://api.pinata.cloud/data/pinList?status=pinned&metadata[name]=shift-collection-mint&pageLimit=1`;
    const checkRes = await fetchWithRetry(searchUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${pinataJwt}` },
    });
    if (checkRes.ok) {
      const checkData = await checkRes.json();
      if ((checkData.rows?.length ?? 0) > 0) {
        const ipfsHash = checkData.rows[0].ipfs_pin_hash;
        const markerRes = await fetchWithRetry(`https://gateway.pinata.cloud/ipfs/${ipfsHash}`, {
          method: 'GET',
        });
        if (markerRes.ok) {
          const markerData = await markerRes.json();
          if (markerData.collectionMint) {
            console.log('Found existing SHIFT collection mint in Pinata:', markerData.collectionMint);
            cachedCollectionMint = markerData.collectionMint;
            return markerData.collectionMint;
          }
        }
      }
    }
  } catch (err: any) {
    console.warn('Could not query Pinata for existing collection mint:', err.message || err);
  }

  // 4. Create the on-chain SHIFT Card Game Collection NFT if not found
  try {
    console.log('Creating official SHIFT Card Game Collection NFT on Solana...');
    const metaplex = Metaplex.make(conn).use(keypairIdentity(mintAuthorityKeypair));

    const collectionMetadata = {
      name: 'SHIFT Card Game',
      symbol: 'SHIFT',
      description: 'The official on-chain playable NFT collection for the SHIFT Fantasy Card Game.',
      image: 'https://gateway.pinata.cloud/ipfs/QmVRNu9YQGSPEoEGnJykXBgKaz2fax4bRvE6XVvSn6zNNn',
      external_url: 'https://www.shiftforge.io',
      seller_fee_basis_points: 500,
      properties: {
        category: 'image',
        files: [
          {
            uri: 'https://gateway.pinata.cloud/ipfs/QmVRNu9YQGSPEoEGnJykXBgKaz2fax4bRvE6XVvSn6zNNn',
            type: 'image/png',
          },
        ],
        creators: [
          {
            address: mintAuthorityKeypair.publicKey.toBase58(),
            share: 100,
          },
        ],
      },
    };

    const pinMetaRes = await fetchWithRetry('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pinataJwt}`,
      },
      body: JSON.stringify({
        pinataContent: collectionMetadata,
        pinataMetadata: { name: 'SHIFT Card Game Collection Metadata' },
      }),
    });

    if (!pinMetaRes.ok) {
      throw new Error(`Failed to pin collection metadata to Pinata: ${pinMetaRes.statusText}`);
    }

    const pinMetaData = await pinMetaRes.json();
    const collectionMetadataUri = `https://gateway.pinata.cloud/ipfs/${pinMetaData.IpfsHash}`;

    // Custom storage driver to avoid network calls during metaplex operation
    metaplex.use({
      install(metaplexInstance) {
        metaplexInstance.storage().setDriver({
          getUploadPrice: async () => ({ basisPoints: 0, currency: { symbol: 'SOL', decimals: 9 } } as any),
          upload: async () => 'mock-uri',
          download: async (uri: string) => {
            const buffer = Buffer.from(JSON.stringify(collectionMetadata));
            return {
              buffer,
              fileName: 'metadata.json',
              mimeType: 'application/json',
              displayName: 'Metadata',
              uniqueName: 'metadata.json',
              extension: 'json',
            } as any;
          },
        });
      },
    });

    const { nft: collectionNft } = await metaplex.nfts().create({
      uri: collectionMetadataUri,
      name: 'SHIFT Card Game',
      symbol: 'SHIFT',
      sellerFeeBasisPoints: 500,
      isCollection: true,
      isMutable: true,
    });

    const colAddress = collectionNft.address.toBase58();
    console.log('Successfully created SHIFT Card Game Collection NFT on-chain:', colAddress);

    // Pin marker to Pinata for persistence across all serverless instances
    await fetchWithRetry('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pinataJwt}`,
      },
      body: JSON.stringify({
        pinataContent: {
          collectionMint: colAddress,
          createdAt: new Date().toISOString(),
        },
        pinataMetadata: { name: 'shift-collection-mint' },
      }),
    });

    cachedCollectionMint = colAddress;
    return colAddress;
  } catch (err: any) {
    console.error('Failed to create on-chain collection NFT:', err.message || err);
    return null;
  }
}

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request);
    const rl = checkRateLimit(`mint-card:${ip}`, 10, 60_000);
    if (rl.limited) {
      return NextResponse.json(
        { error: 'Too many mint attempts. Please wait a moment.' },
        { status: 429, headers: { 'Retry-After': String(rl.resetSeconds) } }
      );
    }

    const body = await request.json().catch(() => null);

    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { signature, wallet, card, proof } = body as {
      signature?: string;
      wallet?: string;
      card?: Record<string, any>;
      proof?: { message: string; signature: string };
    };

    // --- Input validation ---
    if (!signature || typeof signature !== 'string' || signature.length < 64 || signature.length > 120) {
      return NextResponse.json({ error: 'Missing or invalid payment signature' }, { status: 400 });
    }
    if (!wallet || !isValidSolanaAddress(wallet)) {
      return NextResponse.json({ error: 'Missing or invalid "wallet"' }, { status: 400 });
    }
    if (!card || typeof card !== 'object') {
      return NextResponse.json({ error: 'Missing or invalid "card"' }, { status: 400 });
    }
    if (card.imageDataUrl && typeof card.imageDataUrl === 'string' && card.imageDataUrl.length > 15 * 1024 * 1024) {
      return NextResponse.json({ error: 'Card image exceeds 15MB size limit' }, { status: 413 });
    }
    if (card.nftMint != null && !isValidSolanaAddress(card.nftMint)) {
      return NextResponse.json({ error: 'Invalid source NFT address' }, { status: 400 });
    }
    if (card.name != null && (typeof card.name !== 'string' || card.name.length > 100)) {
      return NextResponse.json({ error: 'Invalid card name' }, { status: 400 });
    }
    if (JSON.stringify({ ...card, imageDataUrl: undefined }).length > 200_000) {
      return NextResponse.json({ error: 'Card data too large' }, { status: 413 });
    }

    // --- Wallet verification: the player must have signed the connect-wallet message ---
    const walletProof = verifyWalletProof(wallet, proof);
    if (!walletProof.ok) {
      return NextResponse.json(
        { error: `Wallet verification failed: ${walletProof.error}. Please reconnect your wallet and try again.` },
        { status: 401 },
      );
    }

    // Ensure server-side credentials are present before charging user/performing on-chain actions
    const pinataJwt = process.env.PINATA_JWT;
    if (!pinataJwt) {
      return NextResponse.json(
        { error: 'Server configuration error: PINATA_JWT is not set.' },
        { status: 500 }
      );
    }

    let mintAuthorityKeypair: Keypair;
    try {
      mintAuthorityKeypair = getMintAuthorityKeypair();
    } catch (err: any) {
      console.error('Server configuration error loading mint authority:', err?.message || err);
      return NextResponse.json(
        { error: 'Server configuration error: Mint authority keypair could not be loaded.' },
        { status: 500 }
      );
    }

    const SHIFT_TREASURY = process.env.SHIFT_TREASURY || 'CC5bjHvxKBmGsoSnCY6nyC24jDzqUcU51Vq8gwc1pv2n';
    const SHIFT_MINT_FEE = 33;
    const SOL_MINT_FEE = 0.13;
    const CULTURE_MINT_FEE = 1000000;

    // --- Fetch the on-chain transaction using RPC fallback ---
    const tx = await runWithRpcFallback(async (conn) => {
      return await conn.getTransaction(signature, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });
    });

    if (!tx) {
      return NextResponse.json(
        { error: 'Transaction not found. It may not be confirmed yet.' },
        { status: 402 },
      );
    }

    if (tx.meta?.err) {
      return NextResponse.json(
        { error: 'Transaction failed on-chain', details: tx.meta.err },
        { status: 402 },
      );
    }

    // --- Verify payment (SHIFT tokens, native SOL, or CULTURE SHIFT tokens) ---
    // 1. Verify SHIFT token transfer
    const preBalances = tx.meta?.preTokenBalances ?? [];
    const postBalances = tx.meta?.postTokenBalances ?? [];
    let treasuryReceived = 0;

    for (const post of postBalances) {
      const isTreasuryOwner = post.owner === SHIFT_TREASURY;
      const isShiftMint = post.mint === SHIFT_TOKEN_MINT;

      if (isTreasuryOwner && isShiftMint) {
        const postAmount = post.uiTokenAmount?.uiAmount ?? 0;
        const pre = preBalances.find(
          (p) => p.accountIndex === post.accountIndex && p.mint === SHIFT_TOKEN_MINT,
        );
        const preAmount = pre?.uiTokenAmount?.uiAmount ?? 0;
        treasuryReceived += postAmount - preAmount;
      }
    }

    // 2. Verify CULTURE SHIFT token transfer
    let cultureReceived = 0;
    for (const post of postBalances) {
      const isTreasuryOwner = post.owner === SHIFT_TREASURY;
      const isCultureMint = post.mint === CULTURE_TOKEN_MINT;

      if (isTreasuryOwner && isCultureMint) {
        const postAmount = post.uiTokenAmount?.uiAmount ?? 0;
        const pre = preBalances.find(
          (p) => p.accountIndex === post.accountIndex && p.mint === CULTURE_TOKEN_MINT,
        );
        const preAmount = pre?.uiTokenAmount?.uiAmount ?? 0;
        cultureReceived += postAmount - preAmount;
      }
    }

    // 3. Verify native SOL transfer
    const accountKeys = tx.transaction.message.getAccountKeys
      ? tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses })
      : (tx.transaction.message.accountKeys as any);

    let treasuryAccountIndex = -1;
    const numKeys = typeof accountKeys.length === 'number' ? accountKeys.length : 0;
    for (let i = 0; i < numKeys; i++) {
      const key = typeof accountKeys.get === 'function' ? accountKeys.get(i) : accountKeys[i];
      if (key?.toString() === SHIFT_TREASURY) {
        treasuryAccountIndex = i;
        break;
      }
    }

    let solReceived = 0;
    if (treasuryAccountIndex !== -1 && tx.meta?.preBalances && tx.meta?.postBalances) {
      const preSol = tx.meta.preBalances[treasuryAccountIndex] ?? 0;
      const postSol = tx.meta.postBalances[treasuryAccountIndex] ?? 0;
      solReceived = (postSol - preSol) / 1e9;
    }

    const paidShift = treasuryReceived >= SHIFT_MINT_FEE;
    const paidSol = solReceived >= SOL_MINT_FEE;
    const paidCulture = cultureReceived >= CULTURE_MINT_FEE;

    if (!paidShift && !paidSol && !paidCulture) {
      return NextResponse.json(
        {
          error: `Insufficient payment. Expected either ${SHIFT_MINT_FEE} SHIFT (received ${treasuryReceived}), ${SOL_MINT_FEE} SOL (received ${solReceived.toFixed(4)}), or ${CULTURE_MINT_FEE.toLocaleString()} CULTURE SHIFT (received ${cultureReceived.toLocaleString()}).`,
        },
        { status: 402 },
      );
    }

    // --- Payment must come from the verified wallet (blocks someone reusing another player's payment) ---
    const feePayerKey = typeof accountKeys.get === 'function' ? accountKeys.get(0) : accountKeys[0];
    if (!feePayerKey || feePayerKey.toString() !== wallet) {
      return NextResponse.json(
        { error: 'Payment was not made by the connected wallet.' },
        { status: 403 },
      );
    }

    // --- One payment = one mint: reject a payment signature that was already used ---
    const paymentLockKey = signature;
    if (isPaymentLocked(paymentLockKey)) {
      return NextResponse.json(
        { error: 'This payment is already being processed. Please wait for the mint to complete.' },
        { status: 409 },
      );
    }
    try {
      const payMarkerUrl = `https://api.pinata.cloud/data/pinList?status=pinned&metadata[name]=${encodeURIComponent(`shift-payment-${signature}`)}&pageLimit=1`;
      const payCheck = await fetchWithRetry(payMarkerUrl, { method: 'GET', headers: { Authorization: `Bearer ${pinataJwt}` } });
      if (payCheck.ok) {
        const payData = await payCheck.json();
        if ((payData.rows?.length ?? 0) > 0) {
          return NextResponse.json(
            { error: 'This payment was already used for a mint. Please pay again to forge another card.' },
            { status: 409 },
          );
        }
      }
    } catch (err: any) {
      console.warn('Payment replay check unavailable:', err?.message || err);
      return NextResponse.json(
        { error: 'Unable to verify payment uniqueness right now. Please retry in a moment — you have not been double-charged.' },
        { status: 503 },
      );
    }
    paymentLocks.set(paymentLockKey, Date.now());

    // --- Server-side ownership check: the wallet must really own the NFT being forged ---
    const ownershipTarget = card.nftMint || card.ownership?.nft || '';
    if (ownershipTarget && isValidPublicKey(ownershipTarget)) {
      const own = await checkNftOwnership(wallet, ownershipTarget);
      if (own.owned === false) {
        paymentLocks.delete(paymentLockKey);
        return NextResponse.json(
          { error: 'The connected wallet does not own this NFT, so it cannot be forged.' },
          { status: 403 },
        );
      }
      if (own.owned === null) {
        paymentLocks.delete(paymentLockKey);
        return NextResponse.json(
          { error: 'Could not verify NFT ownership right now. Please retry in a moment.' },
          { status: 503 },
        );
      }
    }
    // --- Step 0: Server-side Duplicate Forge Check ---
    // Prioritize card.nftMint (explicit mint address from client) over ownership.nft (may be name)
    const sourceNft = card.nftMint || card.ownership?.nft || '';
    if (sourceNft && pinataJwt) {
      // Check in-memory lock first (race condition protection)
      if (mintingInProgress.has(sourceNft)) {
        paymentLocks.delete(paymentLockKey);
        return NextResponse.json(
          { error: 'This NFT is currently being forged. Please wait for the mint to complete.' },
          { status: 409 }
        );
      }

      const markerName = `shift-forge-${sourceNft}`;
      const searchUrl = `https://api.pinata.cloud/data/pinList?status=pinned&metadata[name]=${encodeURIComponent(markerName)}&pageLimit=1`;
      try {
        const checkRes = await fetchWithRetry(searchUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${pinataJwt}`,
          },
        });
        if (checkRes.ok) {
          const checkData = await checkRes.json();
          if ((checkData.rows?.length ?? 0) > 0) {
            paymentLocks.delete(paymentLockKey);
            return NextResponse.json(
              { error: 'This NFT has already been forged into a SHIFT Playable card.' },
              { status: 400 }
            );
          }
        }
      } catch (err: any) {
        console.error('Failed to perform server-side duplicate forge check:', err);
        // Fallback: do not completely block minting if Pinata API is down/rate-limited,
        // but log the error for diagnostics.
      }

      // Add to in-memory lock set — cleared after mint completes or fails
      mintingInProgress.add(sourceNft);
    }

    // --- Step 1: Upload Card Image to Pinata IPFS ---
    let imageUrl = '';
    const imageDataUrl = card.imageDataUrl;

    if (typeof imageDataUrl === 'string' && imageDataUrl.startsWith('data:image/')) {
      try {
        const base64Data = imageDataUrl.replace(/^data:image\/\w+;base64,/, '');
        const imageBuffer = Buffer.from(base64Data, 'base64');
        const blob = new Blob([imageBuffer], { type: 'image/png' });

        const formData = new FormData();
        formData.append('file', blob, `${card.slug || 'card'}.png`);

        const pinataImageRes = await fetchWithRetry('https://api.pinata.cloud/pinning/pinFileToIPFS', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${pinataJwt}`,
          },
          body: formData,
        });

        if (!pinataImageRes.ok) {
          const errText = await pinataImageRes.text();
          throw new Error(`Pinata image pinning failed status: ${pinataImageRes.status}. Details: ${errText}`);
        }

        const pinataImageData = await pinataImageRes.json();
        imageUrl = `https://gateway.pinata.cloud/ipfs/${pinataImageData.IpfsHash}`;
      } catch (err: any) {
        console.error('Failed to pin card image to Pinata:', err);
        if (sourceNft) mintingInProgress.delete(sourceNft);
        paymentLocks.delete(paymentLockKey);
        return NextResponse.json(
          { error: `IPFS Image upload failed: ${err.message}` },
          { status: 500 }
        );
      }
    } else {
      // Fallback to standard adapter resolution if no canvas base64 was passed
      imageUrl = card.images?.fullArt || card.images?.medium || '';
    }

    // --- Step 2: Format & Upload Metaplex Metadata JSON to Pinata IPFS ---
    // Enforce all minted SHIFT playables to be Level 1 Base Cards with 0 XP
    if (card.objective) {
      card.objective.currentLevel = 1;
      card.objective.xpValue = 0;
      card.objective.atWinThreshold = false;
    }
    card.level = 1;
    card.evoLevel = 1;
    card.xp = 0;
    card.xpValue = 0;
    if (typeof card.basePower === 'number') {
      card.stats = card.stats || {};
      card.stats.attack = card.basePower;
      card.power = card.basePower;
    }
    if (typeof card.baseHealth === 'number') {
      card.stats = card.stats || {};
      card.stats.hp = card.baseHealth;
      card.health = card.baseHealth;
    }

    let metadataUrl = '';
    let metaplexMetadata: any;

    // Resolve the official on-chain collection mint
    let collectionMint: string | null = null;
    try {
      collectionMint = await runWithRpcFallback(async (conn) => {
        return await getOrCreateCollectionMint(conn, mintAuthorityKeypair, pinataJwt);
      });
    } catch (colErr: any) {
      console.warn('Collection mint resolution note:', colErr.message || colErr);
    }

    try {
      if (!card.ownership || typeof card.ownership !== 'object') card.ownership = {};
      card.ownership.wallet = wallet;
      card.ownership.chain = 'solana';
      card.ownership.verified = true;
      card.ownership.note = 'Verified on-chain at mint.';

      metaplexMetadata = toMetaplexMetadata(card);

      // Brand all Forge-minted NFTs
      metaplexMetadata.description = 'Forged Shift Playable';

      // Enforce official SHIFT Card Game collection so all cards group into the same wallet folder
      metaplexMetadata.collection = {
        name: 'SHIFT Card Game',
        family: 'SHIFT Card Game',
        ...(collectionMint ? { address: collectionMint } : {}),
      };

      // Inject the newly generated IPFS image URL
      if (imageUrl) {
        metaplexMetadata.image = imageUrl;
        metaplexMetadata.properties.files = [
          { uri: imageUrl, type: 'image/png' }
        ];
      }

      const metadataBody = {
        pinataContent: metaplexMetadata,
        pinataMetadata: {
          name: `${card.name || 'SHIFT Card'} Metadata`,
        },
      };

      const pinataMetaRes = await fetchWithRetry('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pinataJwt}`,
        },
        body: JSON.stringify(metadataBody),
      });

      if (!pinataMetaRes.ok) {
        const errText = await pinataMetaRes.text();
        throw new Error(`Pinata metadata JSON pinning failed status: ${pinataMetaRes.status}. Details: ${errText}`);
      }

      const pinataMetaData = await pinataMetaRes.json();
      metadataUrl = `https://gateway.pinata.cloud/ipfs/${pinataMetaData.IpfsHash}`;
    } catch (err: any) {
      console.error('Failed to pin card metadata to Pinata:', err);
      if (sourceNft) mintingInProgress.delete(sourceNft);
      paymentLocks.delete(paymentLockKey);
      return NextResponse.json(
        { error: `IPFS Metadata upload failed: ${err.message}` },
        { status: 500 }
      );
    }

    // --- Step 3: Mint the NFT on Solana using Metaplex SDK ---
    let mintAddress = '';
    try {
      const recipientPublicKey = new PublicKey(wallet);

      // Process creators array mapping (addresses must be PublicKeys)
      const creators = metaplexMetadata.properties?.creators?.map((c: any) => ({
        address: new PublicKey(c.address),
        share: c.share,
        verified: c.address === mintAuthorityKeypair.publicKey.toBase58(),
      })) || [
        {
          address: mintAuthorityKeypair.publicKey,
          share: 100,
          verified: true,
        }
      ];

      // Limit name length to 32 characters as per Metaplex standards
      const displayName = (card.name || 'SHIFT Card').substring(0, 32);

      // Pre-generate the mint Keypair so we know the mint address even if the SDK's post-mint fetch fails due to node propagation delay
      let mintKeypair = Keypair.generate();
      mintAddress = mintKeypair.publicKey.toBase58();

      const { nft } = await runWithRpcFallback(async (conn) => {
        // Guard against retrying `create` on a second RPC when the first RPC already landed the mint on-chain
        const alreadyCreated = await conn.getAccountInfo(mintKeypair.publicKey).catch(() => null);
        if (alreadyCreated) {
          console.log(`Mint ${mintAddress} already exists on-chain from previous RPC attempt; skipping duplicate create.`);
          return { nft: { address: mintKeypair.publicKey } } as any;
        }

        const metaplex = Metaplex.make(conn).use(keypairIdentity(mintAuthorityKeypair));
        
        // Use custom storage driver to return metadata from memory without external network requests
        metaplex.use({
          install(metaplexInstance) {
            metaplexInstance.storage().setDriver({
              getUploadPrice: async () => ({ basisPoints: 0, currency: { symbol: 'SOL', decimals: 9 } } as any),
              upload: async () => 'mock-uri',
              download: async (uri: string) => {
                if (uri === metadataUrl) {
                  const buffer = Buffer.from(JSON.stringify(metaplexMetadata));
                  return {
                    buffer,
                    fileName: 'metadata.json',
                    mimeType: 'application/json',
                    displayName: 'Metadata',
                    uniqueName: 'metadata.json',
                    extension: 'json',
                  } as any;
                }
                // Return a mock small 1x1 empty PNG buffer for any other URI
                // (e.g. image URLs) so we never touch the network!
                const mockImageBuffer = Buffer.from(
                  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
                  'base64'
                );
                return {
                  buffer: mockImageBuffer,
                  fileName: 'file.png',
                  mimeType: 'image/png',
                  displayName: 'Image',
                  uniqueName: 'file.png',
                  extension: 'png',
                } as any;
              }
            });
          }
        });

        const createInput: any = {
          uri: metadataUrl,
          name: displayName,
          sellerFeeBasisPoints: metaplexMetadata.seller_fee_basis_points ?? 500,
          symbol: 'SHIFT',
          tokenOwner: recipientPublicKey,
          creators: creators,
          isMutable: true,
          useNewMint: mintKeypair,
        };

        if (collectionMint) {
          createInput.collection = new PublicKey(collectionMint);
          createInput.collectionAuthority = mintAuthorityKeypair;
        }

        try {
          return await metaplex.nfts().create(createInput);
        } catch (createErr: any) {
          const msg = String(createErr?.message || '');
          if (msg.includes('0xc7') || msg.includes('Expected account to be uninitialized')) {
            const existsNow = await conn.getAccountInfo(mintKeypair.publicKey).catch(() => null);
            if (existsNow) {
              console.log(`Mint ${mintAddress} landed on-chain despite 0xc7 on retry; returning existing mint.`);
              return { nft: { address: mintKeypair.publicKey } } as any;
            }
            // Account does not exist on-chain yet; rotate to a fresh mint keypair for the next RPC
            mintKeypair = Keypair.generate();
            mintAddress = mintKeypair.publicKey.toBase58();
          }
          throw createErr;
        }
      });

      // If fetch succeeds immediately, update mintAddress just in case
      mintAddress = nft.address.toBase58();

      // Ensure on-chain collection verification
      if (collectionMint && mintAddress) {
        try {
          await runWithRpcFallback(async (conn) => {
            const metaplex = Metaplex.make(conn).use(keypairIdentity(mintAuthorityKeypair));
            await metaplex.nfts().verifyCollection({
              mintAddress: new PublicKey(mintAddress),
              collectionMintAddress: new PublicKey(collectionMint!),
              collectionAuthority: mintAuthorityKeypair,
            });
          });
          console.log(`Collection verified on-chain for ${mintAddress}`);
        } catch (vErr: any) {
          console.log('Collection verification check:', vErr.message || vErr);
        }
      }
    } catch (err: any) {
      const isRecoverableError = 
        err.name === 'AccountNotFoundError' || 
        err.message?.includes('was not found') ||
        err.message?.includes('type [r]') ||
        err.message?.includes('fetch failed') ||
        err.message?.includes('TypeError') ||
        err.message?.includes('failed to get info about account') ||
        err.message?.includes('503') ||
        err.message?.includes('502') ||
        err.message?.includes('Service unavailable');

      if (isRecoverableError && mintAddress) {
        console.warn('Solana on-chain mint likely succeeded but post-mint verification failed (RPC/network error). Proceeding with pre-generated mintAddress:', mintAddress, 'Error:', err.message);
      } else {
        console.error('Solana on-chain NFT minting failed:', err);
        if (sourceNft) mintingInProgress.delete(sourceNft);
        paymentLocks.delete(signature);
        return NextResponse.json(
          { error: `On-chain NFT minting failed: ${err.message}` },
          { status: 500 }
        );
      }
    }

    // --- Step 4: Pin a forge marker to Pinata to prevent duplicate mints ---
    if (sourceNft && pinataJwt) {
      try {
        const markerBody = {
          pinataContent: {
            sourceNft,
            mintAddress,
            wallet,
            forgedAt: new Date().toISOString(),
          },
          pinataMetadata: {
            name: `shift-forge-${sourceNft}`,
          },
        };

        await fetchWithRetry('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${pinataJwt}`,
          },
          body: JSON.stringify(markerBody),
        });
      } catch (markerErr) {
        // Non-fatal — mint succeeded, marker is just a convenience
        console.warn('Failed to pin forge marker:', markerErr);
      } finally {
        // Release the in-memory lock now that the marker is written (or attempted)
        mintingInProgress.delete(sourceNft);
      }
    }

    // --- Step 5: Pin a payment marker so this payment signature can never mint twice ---
    try {
      await fetchWithRetry('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pinataJwt}` },
        body: JSON.stringify({
          pinataContent: { signature, wallet, mintAddress, usedAt: new Date().toISOString() },
          pinataMetadata: { name: `shift-payment-${signature}` },
        }),
      });
    } catch (payMarkerErr) {
      console.warn('Failed to pin payment marker:', payMarkerErr);
    } finally {
      paymentLocks.delete(signature);
    }
    // Return full success details
    return NextResponse.json({
      success: true,
      minted: true,
      mintAddress,
      collectionMint,
      metadataUrl,
      imageUrl,
      signature,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Internal server error';
    console.error('Unexpected error in mint-card route:', error);
    // Release the in-memory lock on unexpected errors
    try {
      const body2 = await request.clone().json().catch(() => null);
      const failedNft = body2?.card?.nftMint || body2?.card?.ownership?.nft || '';
      if (failedNft) mintingInProgress.delete(failedNft);
      if (body2?.signature) paymentLocks.delete(body2.signature);
    } catch { /* ignore cleanup errors */ }
    return NextResponse.json({ error: 'Failed to complete mint. Please try again.' }, { status: 500 });
  }
}
