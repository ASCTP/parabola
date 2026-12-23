import { useMemo } from "react";
import {
  stellarSignerFromKit,
  type StellarSigner,
  type StellarWalletsKitLike,
} from "@asctp/parabola";

/**
 * Builds a StellarSigner for the connected kit and address, or null until both are
 * available. The signer is rebuilt only when the kit or address changes, so it stays
 * referentially stable across renders.
 */
export function useStellarSigner(
  kit: StellarWalletsKitLike | null,
  address: string | null,
): StellarSigner | null {
  return useMemo(
    () => (kit && address ? stellarSignerFromKit(kit, address) : null),
    [kit, address],
  );
}
