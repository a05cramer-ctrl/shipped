// Every number SHIPPED runs on, in one place. Lamports and token units are BigInt.

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const LAMPORTS_PER_SOL = 1_000_000_000n;

// ---- key labels: wallet = ed25519 from sha256(MASTER_SEED || label) -----------------------
export const APP_LABEL_PREFIX = 'shipped:app:'; // + App Store app id (trackId): the coin's creator (vault)
export const OPS_LABEL = 'shipped:ops'; // pays network fees for vault transactions
export const BURN_LABEL = 'shipped:burn'; // receives 10%, buys $SHIPPED and burns it

// ---- launch ----------------------------------------------------------------------------------
export const TICKER_MIN = 2;
export const TICKER_MAX = 10;
export const NAME_MAX = 32; // pump.fun metadata name limit
export const MAX_DEV_BUY_LAMPORTS = 5_000_000_000n; // 5 SOL
export const LAUNCH_UNITS = 300_000; // compute units for create_v2 (+ ATA + buy)
export const LAUNCH_PRIORITY_MICROLAMPORTS = 200_000;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
export const FILEBASE_ADD_URL = 'https://rpc.filebase.io/api/v0/add?cid-version=1';
export const DESCRIPTION_SUFFIX = "The developer claims this coin's fees: shippedpad.fun";

// ---- fees ------------------------------------------------------------------------------------
export const APP_BPS = 9_000n; // 90% of every collected fee stays credited to the app's developer
export const BURN_BPS = 1_000n; // 10% goes to the burn wallet
export const MIN_COLLECT_LAMPORTS = 10_000_000n; // collect once 0.01 SOL is waiting
export const VAULT_RENT_LAMPORTS = 890_880n; // rent-exempt minimum of a plain system account: stays in the vault
export const PAYOUT_MIN_LAMPORTS = 10_000_000n; // the crank forwards a claimed app's share once 0.01 SOL is owed
export const CLAIM_PAYOUT_MIN_LAMPORTS = 1_000_000n; // a fresh claim pays out anything from 0.001 SOL
export const BURN_SEND_MIN_LAMPORTS = 1_000_000n; // the 10% is moved to the burn wallet from 0.001 SOL
export const OPS_MIN_LAMPORTS = 3_000_000n; // the ops wallet needs this much to pay for anything
export const BURN_SWAP_MIN_LAMPORTS = 50_000_000n; // the burn wallet buys $SHIPPED once it holds 0.05 SOL
export const BURN_WALLET_RESERVE_LAMPORTS = 5_000_000n; // kept in the burn wallet for fees + its token account
export const SHIPPED_DECIMALS = 6;
export const SLIPPAGE_BPS = 300;
export const MAX_SWAP_PRIORITY_LAMPORTS = 100_000;
export const PRIORITY_MICROLAMPORTS = 20_000; // our own crank transactions

// ---- the crank -------------------------------------------------------------------------------
export const CRANK_BUDGET_MS = 45_000;
export const LEASE_SECONDS = 90;
export const CRANK_CRON = '21,51 * * * *';
export const TX_WAIT_MS = 12_000; // how long one pass waits for its transactions
export const MIN_TIME_FOR_COIN_MS = 6_000; // no new coin is started with less than this left

// ---- reads -----------------------------------------------------------------------------------
export const PROFILE_CACHE_SECONDS = 6 * 3600;
export const MCAP_CACHE_MS = 60_000;
export const BOARD_DEFAULT = 50;
export const BOARD_MAX = 100;
export const LEDGER_ROWS = 100;

export const PUBLIC_RPC = 'https://solana-rpc.publicnode.com';
export const JUP_BASE = 'https://lite-api.jup.ag';
export const DEFAULT_SITE_URL = 'https://shippedpad.fun';

export const CODE_PREFIX = 'SHIPPED-';
export const CODE_CHARS = 6;
export const WELL_KNOWN_PATH = '/.well-known/shipped.txt';
