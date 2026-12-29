export {
  runCancellableQuery,
  transferHookReducer,
  type AsyncQueryState,
  type TransferHookAction,
  type TransferHookState,
} from "./state.js";

export interface ParabolaProviderConfig {
  network?: "mainnet" | "testnet";
  arcRpcUrl?: string;
  stellarRpcUrl?: string;
}
