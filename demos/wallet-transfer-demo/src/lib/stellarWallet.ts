import {
  isConnected,
  requestAccess,
  getAddress,
  signTransaction as freighterSignTransaction,
} from "@stellar/freighter-api";
import type { StellarWalletsKitLike } from "@asctp/parabola";

/**
 * Freighter exposed through the same signTransaction shape Stellar Wallets Kit uses, so the
 * demo's signer comes from Parabola's stellarSignerFromKit() and swaps to the real kit by
 * replacing this object. Freighter resolves failures as `{ error }` rather than throwing;
 * the adapter throws so stellarSignerFromKit() can map rejections and locked wallets to
 * typed StellarSignerError codes.
 */
export const freighterKit: StellarWalletsKitLike = {
  async signTransaction(xdr, { networkPassphrase, address }) {
    const result = await freighterSignTransaction(xdr, {
      networkPassphrase,
      address,
    });
    if (result.error) {
      throw new Error(`Freighter declined to sign: ${result.error}`);
    }
    return { signedTxXdr: result.signedTxXdr };
  },
};

export async function connectStellarWallet(): Promise<{
  kit: StellarWalletsKitLike;
  address: string;
}> {
  const connected = await isConnected();
  if (connected.error || !connected.isConnected) {
    throw new Error("Freighter not found. Install the Freighter browser extension to continue.");
  }

  const access = await requestAccess();
  if (access.error) {
    throw new Error(`Freighter access denied: ${access.error}`);
  }

  const addressResult = await getAddress();
  if (addressResult.error) {
    throw new Error(`Could not read Freighter address: ${addressResult.error}`);
  }

  return { kit: freighterKit, address: addressResult.address };
}

/**
 * Freighter exposes no disconnect or account-change event, unlike MetaMask's
 * accountsChanged. The only way to notice the user revoked access or switched
 * accounts from inside the extension is to re-check on demand. Called when the tab
 * regains focus while a Stellar wallet is marked connected in this app's state.
 */
export async function stellarWalletStillConnected(expectedAddress: string): Promise<boolean> {
  const connected = await isConnected();
  if (connected.error || !connected.isConnected) return false;

  const addressResult = await getAddress();
  if (addressResult.error) return false;

  return addressResult.address === expectedAddress;
}
