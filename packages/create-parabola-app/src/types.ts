export type TemplateName = "backend" | "next" | "worker";

export type StoreKind = "file" | "postgres";

export type NetworkName = "testnet" | "mainnet";

export interface ScaffoldOptions {
  targetDir: string;
  template: TemplateName;
  store: StoreKind;
  network: NetworkName;
  force?: boolean;
}

export interface GeneratedFile {
  path: string;
  contents: string;
}

export interface ScaffoldResult {
  targetDir: string;
  template: TemplateName;
  store: StoreKind;
  network: NetworkName;
  files: string[];
}
