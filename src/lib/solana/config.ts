import { clusterApiUrl } from "@solana/web3.js";

export type Cluster = "devnet" | "testnet" | "mainnet-beta";

export const CLUSTER: Cluster = (process.env.NEXT_PUBLIC_SOLANA_CLUSTER as Cluster) || "devnet";
export const RPC_URL = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || clusterApiUrl(CLUSTER);
export const MAINNET_SWAP_ENABLED = process.env.NEXT_PUBLIC_ENABLE_MAINNET_SWAP === "true";
export const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
/** Genesis hash of Solana devnet: receipts are only written after the RPC proves it is devnet. */
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const SOL_MINT = "So11111111111111111111111111111111111111112";

export function explorerTx(sig: string): string {
  return `https://explorer.solana.com/tx/${sig}${CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}`}`;
}
