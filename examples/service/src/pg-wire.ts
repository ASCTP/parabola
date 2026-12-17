import {
  createHash,
  createHmac,
  pbkdf2Sync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { connect, type Socket } from "node:net";

export interface SqlQueryResult<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  rows: T[];
  rowCount: number;
}

export interface SqlClient {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: readonly (string | null)[],
  ): Promise<SqlQueryResult<T>>;
  close(): Promise<void>;
}

export interface PgConnectionOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export class PostgresError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "PostgresError";
    this.code = code;
  }
}

function int16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
}

function int32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
}

function cstring(value: string): Buffer {
  return Buffer.from(`${value}\0`, "utf8");
}

function message(type: string, payload: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(type, "ascii"),
    int32(payload.length + 4),
    payload,
  ]);
}

function startupMessage(user: string, database: string): Buffer {
  const body = Buffer.concat([
    cstring("user"),
    cstring(user),
    cstring("database"),
    cstring(database),
    Buffer.from([0]),
  ]);
  return Buffer.concat([int32(4 + 4 + body.length), int32(196608), body]);
}

function readCString(
  payload: Buffer,
  offset: number,
): { value: string; next: number } {
  const end = payload.indexOf(0, offset);
  if (end === -1) {
    throw new PostgresError("Malformed PostgreSQL message");
  }
  return {
    value: payload.subarray(offset, end).toString("utf8"),
    next: end + 1,
  };
}

function parseErrorFields(payload: Buffer): Map<string, string> {
  const fields = new Map<string, string>();
  let offset = 0;
  while (offset < payload.length && payload[offset] !== 0) {
    const code = String.fromCharCode(payload[offset] as number);
    offset += 1;
    const { value, next } = readCString(payload, offset);
    fields.set(code, value);
    offset = next;
  }
  return fields;
}

function postgresError(payload: Buffer): PostgresError {
  const fields = parseErrorFields(payload);
  const severity = fields.get("S") ?? "ERROR";
  const code = fields.get("C");
  const text = fields.get("M") ?? "PostgreSQL request failed";
  return new PostgresError(
    `PostgreSQL ${severity}${code ? ` ${code}` : ""}: ${text}`,
    code,
  );
}

function parseRowDescription(payload: Buffer): string[] {
  const count = payload.readInt16BE(0);
  const names: string[] = [];
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const { value, next } = readCString(payload, offset);
    names.push(value);
    offset = next + 18;
  }
  return names;
}

function parseDataRow(
  payload: Buffer,
  names: readonly string[],
): Record<string, string | null> {
  const count = payload.readInt16BE(0);
  const row: Record<string, string | null> = {};
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const length = payload.readInt32BE(offset);
    offset += 4;
    if (length === -1) {
      row[names[index] ?? `column_${index}`] = null;
      continue;
    }
    row[names[index] ?? `column_${index}`] = payload
      .subarray(offset, offset + length)
      .toString("utf8");
    offset += length;
  }
  return row;
}

function parseCommandTag(payload: Buffer): number {
  const { value } = readCString(payload, 0);
  const parts = value.trim().split(" ");
  const last = parts[parts.length - 1];
  const count = last === undefined ? Number.NaN : Number(last);
  return Number.isInteger(count) && count >= 0 ? count : 0;
}

interface BackendMessage {
  type: string;
  payload: Buffer;
}

class PgSocket {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly queued: BackendMessage[] = [];
  private waiter:
    | {
        resolve: (message: BackendMessage) => void;
        reject: (error: Error) => void;
      }
    | undefined;
  private failure: Error | undefined;

  constructor(private readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (error: Error) => this.fail(error));
    socket.on("close", () =>
      this.fail(new Error("PostgreSQL connection closed")),
    );
  }

  private onData(chunk: Buffer): void {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 5) {
      const type = String.fromCharCode(this.buffer[0] as number);
      const length = this.buffer.readInt32BE(1);
      if (length < 4) {
        this.fail(new Error("Invalid PostgreSQL message length"));
        return;
      }
      if (this.buffer.length < 1 + length) {
        return;
      }
      const payload = this.buffer.subarray(5, 1 + length);
      this.buffer = this.buffer.subarray(1 + length);
      this.deliver({ type, payload });
    }
  }

  private deliver(message: BackendMessage): void {
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter.resolve(message);
      return;
    }
    this.queued.push(message);
  }

  private fail(error: Error): void {
    if (this.failure) {
      return;
    }
    this.failure = error;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter.reject(error);
    }
  }

  next(): Promise<BackendMessage> {
    const queued = this.queued.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  write(data: Buffer): void {
    this.socket.write(data);
  }

  end(): void {
    this.socket.end();
  }
}

interface ScramState {
  clientNonce: string;
  clientFirstBare: string;
  expectedServerSignature?: string;
}

function saslEscape(value: string): string {
  return value.replace(/=/g, "=3D").replace(/,/g, "=2C");
}

function xor(left: Buffer, right: Buffer): Buffer {
  const result = Buffer.alloc(left.length);
  for (let index = 0; index < left.length; index += 1) {
    result[index] = (left[index] as number) ^ (right[index] as number);
  }
  return result;
}

function scramFields(value: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const part of value.split(",")) {
    const separator = part.indexOf("=");
    if (separator > 0) {
      fields.set(part.slice(0, separator), part.slice(separator + 1));
    }
  }
  return fields;
}

function encodeBind(params: readonly (string | null)[]): Buffer {
  const parts: Buffer[] = [
    cstring(""),
    cstring(""),
    int16(0),
    int16(params.length),
  ];
  for (const param of params) {
    if (param === null) {
      parts.push(int32(-1));
      continue;
    }
    const value = Buffer.from(param, "utf8");
    parts.push(int32(value.length), value);
  }
  parts.push(int16(0));
  return Buffer.concat(parts);
}

export function parsePostgresUrl(url: string): PgConnectionOptions {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use the postgres:// scheme");
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (database === "") {
    throw new Error("DATABASE_URL must include a database name");
  }
  const port = parsed.port === "" ? 5432 : Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("DATABASE_URL has an invalid port");
  }
  return {
    host: parsed.hostname || "127.0.0.1",
    port,
    user: decodeURIComponent(parsed.username || "postgres"),
    password: decodeURIComponent(parsed.password),
    database,
  };
}

// Minimal dependency-free PostgreSQL client: cleartext, MD5, and SCRAM-SHA-256
// authentication with the extended query protocol over a single connection.
// shortcut: no TLS, pipelining, or type OIDs beyond text; swap for `pg` if the
// example needs pooled or TLS production connections.
export class PgWireClient implements SqlClient {
  private pg: PgSocket | undefined;
  private connection: Promise<PgSocket> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: PgConnectionOptions) {}

  static fromUrl(url: string): PgWireClient {
    return new PgWireClient(parsePostgresUrl(url));
  }

  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params: readonly (string | null)[] = [],
  ): Promise<SqlQueryResult<T>> {
    const run = this.queue.then(() => this.runQuery<T>(text, params));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async close(): Promise<void> {
    const pg = this.pg;
    this.pg = undefined;
    this.connection = undefined;
    if (pg) {
      pg.write(message("X", Buffer.alloc(0)));
      pg.end();
    }
    await this.queue;
  }

  private async connect(): Promise<PgSocket> {
    if (this.pg) {
      return this.pg;
    }
    this.connection ??= (async () => {
      const socket = await new Promise<Socket>((resolve, reject) => {
        const candidate = connect({
          host: this.options.host,
          port: this.options.port,
        });
        const onError = (error: Error) => {
          candidate.destroy();
          reject(error);
        };
        candidate.once("error", onError);
        candidate.once("connect", () => {
          candidate.off("error", onError);
          resolve(candidate);
        });
      });
      const pg = new PgSocket(socket);
      socket.on("close", () => {
        if (this.pg === pg) {
          this.pg = undefined;
          this.connection = undefined;
        }
      });
      try {
        await this.handshake(pg);
      } catch (error) {
        socket.destroy();
        this.connection = undefined;
        throw error;
      }
      this.pg = pg;
      return pg;
    })();
    try {
      return await this.connection;
    } catch (error) {
      this.connection = undefined;
      throw error;
    }
  }

  private async handshake(pg: PgSocket): Promise<void> {
    const { user, password, database } = this.options;
    pg.write(startupMessage(user, database));
    let scram: ScramState | undefined;

    while (true) {
      const incoming = await pg.next();
      if (incoming.type === "E") {
        throw postgresError(incoming.payload);
      }
      if (incoming.type === "Z") {
        return;
      }
      if (incoming.type !== "R") {
        continue;
      }
      const code = incoming.payload.readInt32BE(0);
      if (code === 0) {
        continue;
      }
      if (code === 3) {
        pg.write(message("p", cstring(password)));
        continue;
      }
      if (code === 5) {
        const salt = incoming.payload.subarray(4, 8);
        const inner = createHash("md5")
          .update(`${password}${user}`)
          .digest("hex");
        const outer = createHash("md5")
          .update(Buffer.concat([Buffer.from(inner, "ascii"), salt]))
          .digest("hex");
        pg.write(message("p", cstring(`md5${outer}`)));
        continue;
      }
      if (code === 10) {
        const mechanisms = incoming.payload
          .subarray(4)
          .toString("utf8")
          .split("\0")
          .filter((entry) => entry !== "");
        if (!mechanisms.includes("SCRAM-SHA-256")) {
          throw new PostgresError(
            `Unsupported PostgreSQL SASL mechanisms: ${mechanisms.join(", ")}`,
          );
        }
        const clientNonce = randomBytes(18).toString("base64");
        const clientFirstBare = `n=${saslEscape(user)},r=${clientNonce}`;
        const clientFirst = `n,,${clientFirstBare}`;
        const clientFirstBuffer = Buffer.from(clientFirst, "utf8");
        pg.write(
          message(
            "p",
            Buffer.concat([
              cstring("SCRAM-SHA-256"),
              int32(clientFirstBuffer.length),
              clientFirstBuffer,
            ]),
          ),
        );
        scram = { clientNonce, clientFirstBare };
        continue;
      }
      if (code === 11) {
        if (!scram) {
          throw new PostgresError("PostgreSQL SCRAM continuation out of order");
        }
        const serverFirst = incoming.payload.subarray(4).toString("utf8");
        const fields = scramFields(serverFirst);
        const serverNonce = fields.get("r");
        const saltValue = fields.get("s");
        const iterationsValue = fields.get("i");
        if (
          !serverNonce?.startsWith(scram.clientNonce) ||
          !saltValue ||
          !iterationsValue
        ) {
          throw new PostgresError("Invalid PostgreSQL SCRAM challenge");
        }
        const iterations = Number(iterationsValue);
        if (!Number.isInteger(iterations) || iterations <= 0) {
          throw new PostgresError("Invalid PostgreSQL SCRAM iteration count");
        }
        const saltedPassword = pbkdf2Sync(
          password,
          Buffer.from(saltValue, "base64"),
          iterations,
          32,
          "sha256",
        );
        const clientKey = createHmac("sha256", saltedPassword)
          .update("Client Key")
          .digest();
        const storedKey = createHash("sha256").update(clientKey).digest();
        const serverKey = createHmac("sha256", saltedPassword)
          .update("Server Key")
          .digest();
        const clientFinalWithoutProof = `c=biws,r=${serverNonce}`;
        const authMessage = `${scram.clientFirstBare},${serverFirst},${clientFinalWithoutProof}`;
        const clientSignature = createHmac("sha256", storedKey)
          .update(authMessage)
          .digest();
        const proof = xor(clientKey, clientSignature).toString("base64");
        scram.expectedServerSignature = createHmac("sha256", serverKey)
          .update(authMessage)
          .digest("base64");
        pg.write(
          message(
            "p",
            Buffer.from(`${clientFinalWithoutProof},p=${proof}`, "utf8"),
          ),
        );
        continue;
      }
      if (code === 12) {
        const serverFinal = incoming.payload.subarray(4).toString("utf8");
        const fields = scramFields(serverFinal);
        const error = fields.get("e");
        if (error) {
          throw new PostgresError(`PostgreSQL SCRAM failed: ${error}`);
        }
        const signature = fields.get("v");
        const expected = scram?.expectedServerSignature;
        if (!signature || !expected) {
          throw new PostgresError("PostgreSQL SCRAM final message missing");
        }
        const actual = Buffer.from(signature, "utf8");
        const wanted = Buffer.from(expected, "utf8");
        if (
          actual.length !== wanted.length ||
          !timingSafeEqual(actual, wanted)
        ) {
          throw new PostgresError("PostgreSQL SCRAM server signature mismatch");
        }
        continue;
      }
      throw new PostgresError(
        `Unsupported PostgreSQL authentication method ${code}`,
      );
    }
  }

  private async runQuery<T extends Record<string, unknown>>(
    text: string,
    params: readonly (string | null)[],
  ): Promise<SqlQueryResult<T>> {
    const pg = await this.connect();
    const payload = Buffer.concat([
      message("P", Buffer.concat([cstring(""), cstring(text), int16(0)])),
      message("B", encodeBind(params)),
      message("D", Buffer.from("P\0", "ascii")),
      message("E", Buffer.concat([cstring(""), int32(0)])),
      message("S", Buffer.alloc(0)),
    ]);
    pg.write(payload);

    let names: string[] = [];
    const rows: Record<string, string | null>[] = [];
    let rowCount = 0;
    let error: PostgresError | undefined;

    while (true) {
      let incoming: BackendMessage;
      try {
        incoming = await pg.next();
      } catch (caught) {
        if (this.pg === pg) {
          this.pg = undefined;
          this.connection = undefined;
        }
        throw caught;
      }
      if (incoming.type === "T") {
        names = parseRowDescription(incoming.payload);
      } else if (incoming.type === "D") {
        rows.push(parseDataRow(incoming.payload, names));
      } else if (incoming.type === "C") {
        rowCount = parseCommandTag(incoming.payload);
      } else if (incoming.type === "E") {
        error = postgresError(incoming.payload);
      } else if (incoming.type === "Z") {
        break;
      }
    }

    if (error) {
      throw error;
    }
    return { rows: rows as T[], rowCount };
  }
}
