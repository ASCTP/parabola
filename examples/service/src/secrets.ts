import { registerSecret } from "@asctp/parabola/observability";

export interface SecretProvider {
  get(name: string): Promise<string | undefined>;
}

export class EnvSecretProvider implements SecretProvider {
  constructor(
    private readonly env: Readonly<
      Record<string, string | undefined>
    > = process.env,
  ) {}

  async get(name: string): Promise<string | undefined> {
    const value = this.env[name];
    return value === undefined || value === "" ? undefined : value;
  }
}

export async function requireSecret(
  secrets: SecretProvider,
  name: string,
): Promise<string> {
  const value = await secrets.get(name);
  if (value === undefined) {
    throw new Error(`Missing required secret ${name}`);
  }
  registerSecret(value);
  return value;
}
