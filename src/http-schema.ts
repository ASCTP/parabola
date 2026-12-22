import {
  HttpRequestError,
  optionalBigInt,
  optionalString,
  requireObject,
  requiredBigInt,
  requiredNumber,
  requiredPositiveInteger,
  requiredString,
} from "./http-json.js";

export interface JsonSchema {
  type?: string | readonly string[];
  description?: string;
  enum?: readonly (string | number | boolean)[];
  const?: string | number | boolean;
  minLength?: number;
  pattern?: string;
  minimum?: number;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  oneOf?: readonly JsonSchema[];
  $ref?: string;
}

export interface Schema<T> {
  readonly kind: string;
  parse(value: unknown, fieldName?: string): T;
  toJsonSchema(): JsonSchema;
}

export interface ObjectField<T = unknown> {
  schema: Schema<T>;
  required: boolean;
}

export function requiredField<T>(schema: Schema<T>): ObjectField<T> {
  return { schema, required: true };
}

export function optionalField<T>(
  schema: Schema<T>,
): ObjectField<T | undefined> {
  return { schema: schema as Schema<T | undefined>, required: false };
}

type InferField<F> = F extends ObjectField<infer T> ? T : never;

type RequiredKeys<P extends Record<string, ObjectField>> = {
  [K in keyof P]: undefined extends InferField<P[K]> ? never : K;
}[keyof P];

type OptionalKeys<P extends Record<string, ObjectField>> = {
  [K in keyof P]: undefined extends InferField<P[K]> ? K : never;
}[keyof P];

type InferObject<P extends Record<string, ObjectField>> = {
  [K in RequiredKeys<P>]: InferField<P[K]>;
} & {
  [K in OptionalKeys<P>]?: Exclude<InferField<P[K]>, undefined>;
};

function withDescription(schema: JsonSchema, description?: string): JsonSchema {
  return description ? { ...schema, description } : schema;
}

export function stringSchema(description?: string): Schema<string> {
  return {
    kind: "string",
    parse(value, fieldName = "value") {
      if (typeof value !== "string") {
        throw new HttpRequestError(400, `${fieldName} must be a string`);
      }
      return value;
    },
    toJsonSchema: () => withDescription({ type: "string" }, description),
  };
}

export function nonEmptyStringSchema(description?: string): Schema<string> {
  return {
    kind: "nonEmptyString",
    parse(value, fieldName = "value") {
      return requiredString({ [fieldName]: value }, fieldName);
    },
    toJsonSchema: () =>
      withDescription({ type: "string", minLength: 1 }, description),
  };
}

export function hexHashSchema(description?: string): Schema<`0x${string}`> {
  const pattern = "^0x[0-9a-fA-F]{64}$";
  return {
    kind: "hexHash",
    parse(value, fieldName = "value") {
      const parsed = requiredString({ [fieldName]: value }, fieldName);
      if (!new RegExp(pattern).test(parsed)) {
        throw new HttpRequestError(
          400,
          `${fieldName} must be a 0x-prefixed 32-byte hex string`,
        );
      }
      return parsed as `0x${string}`;
    },
    toJsonSchema: () =>
      withDescription({ type: "string", pattern }, description),
  };
}

export function literalEnumSchema<const T extends readonly string[]>(
  values: T,
  description?: string,
): Schema<T[number]> {
  return {
    kind: "enum",
    parse(value, fieldName = "value") {
      const parsed = requiredString({ [fieldName]: value }, fieldName);
      if (!values.includes(parsed)) {
        throw new HttpRequestError(
          400,
          `${fieldName} must be ${values.join(" or ")}`,
        );
      }
      return parsed as T[number];
    },
    toJsonSchema: () =>
      withDescription({ type: "string", enum: [...values] }, description),
  };
}

export function booleanSchema(description?: string): Schema<boolean> {
  return {
    kind: "boolean",
    parse(value, fieldName = "value") {
      if (typeof value !== "boolean") {
        throw new HttpRequestError(400, `${fieldName} must be a boolean`);
      }
      return value;
    },
    toJsonSchema: () => withDescription({ type: "boolean" }, description),
  };
}

export function numberSchema(description?: string): Schema<number> {
  return {
    kind: "number",
    parse(value, fieldName = "value") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new HttpRequestError(400, `${fieldName} must be a finite number`);
      }
      return value;
    },
    toJsonSchema: () => withDescription({ type: "number" }, description),
  };
}

export function nonNegativeIntegerSchema(description?: string): Schema<number> {
  return {
    kind: "nonNegativeInteger",
    parse(value, fieldName = "value") {
      return requiredNumber({ [fieldName]: value }, fieldName);
    },
    toJsonSchema: () =>
      withDescription(
        {
          oneOf: [
            { type: "integer", minimum: 0 },
            { type: "string", pattern: "^\\d+$" },
          ],
        },
        description,
      ),
  };
}

export function positiveIntegerSchema(description?: string): Schema<number> {
  return {
    kind: "positiveInteger",
    parse(value, fieldName = "value") {
      return requiredPositiveInteger({ [fieldName]: value }, fieldName);
    },
    toJsonSchema: () =>
      withDescription(
        {
          oneOf: [
            { type: "integer", minimum: 1 },
            { type: "string", pattern: "^[1-9]\\d*$" },
          ],
        },
        description,
      ),
  };
}

export function nonNegativeBigIntSchema(description?: string): Schema<bigint> {
  return {
    kind: "nonNegativeBigInt",
    parse(value, fieldName = "value") {
      return requiredBigInt({ [fieldName]: value }, fieldName);
    },
    toJsonSchema: () =>
      withDescription(
        {
          oneOf: [
            { type: "string", pattern: "^\\d+$" },
            { type: "integer", minimum: 0 },
          ],
        },
        description,
      ),
  };
}

export function decimalBigIntStringSchema(
  description?: string,
): Schema<string> {
  return {
    kind: "decimalBigIntString",
    parse(value, fieldName = "value") {
      const parsed = requiredString({ [fieldName]: value }, fieldName);
      if (!/^\d+$/.test(parsed)) {
        throw new HttpRequestError(
          400,
          `${fieldName} must be a non-negative integer`,
        );
      }
      return parsed;
    },
    toJsonSchema: () =>
      withDescription({ type: "string", pattern: "^\\d+$" }, description),
  };
}

export function arraySchema<T>(
  item: Schema<T>,
  description?: string,
): Schema<T[]> {
  return {
    kind: "array",
    parse(value, fieldName = "value") {
      if (!Array.isArray(value)) {
        throw new HttpRequestError(400, `${fieldName} must be an array`);
      }
      return value.map((entry, index) =>
        item.parse(entry, `${fieldName}[${index}]`),
      );
    },
    toJsonSchema: () =>
      withDescription(
        { type: "array", items: item.toJsonSchema() },
        description,
      ),
  };
}

export function refSchema<T>(name: string, target: Schema<T>): Schema<T> {
  return {
    kind: "ref",
    parse(value, fieldName) {
      return target.parse(value, fieldName);
    },
    toJsonSchema: () => ({ $ref: `#/components/schemas/${name}` }),
  };
}

export function objectSchema<P extends Record<string, ObjectField>>(
  fields: P,
  options: { additionalProperties?: boolean; description?: string } = {},
): Schema<InferObject<P>> {
  const additionalProperties = options.additionalProperties ?? false;
  return {
    kind: "object",
    parse(value) {
      const record = requireObject(value);
      const output: Record<string, unknown> = additionalProperties
        ? { ...record }
        : {};

      for (const [key, field] of Object.entries(fields)) {
        const raw = record[key];
        if (!field.required) {
          if (field.schema.kind === "nonEmptyString") {
            output[key] = optionalString(record, key);
          } else if (field.schema.kind === "nonNegativeBigInt") {
            output[key] = optionalBigInt(record, key);
          } else if (raw === undefined || raw === null) {
            output[key] = undefined;
          } else {
            output[key] = field.schema.parse(raw, key);
          }
          continue;
        }
        output[key] = field.schema.parse(raw, key);
      }

      return output as InferObject<P>;
    },
    toJsonSchema() {
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [key, field] of Object.entries(fields)) {
        properties[key] = field.schema.toJsonSchema();
        if (field.required) {
          required.push(key);
        }
      }
      // The parser accepts unknown keys whether or not they are preserved, so the
      // published schema must allow them.
      const base: JsonSchema = {
        type: "object",
        properties,
        additionalProperties: true,
      };
      if (required.length > 0) {
        base.required = required;
      }
      return withDescription(base, options.description);
    },
  };
}

export function anyObjectSchema(
  description?: string,
): Schema<Record<string, unknown>> {
  return {
    kind: "anyObject",
    parse(value) {
      return requireObject(value);
    },
    toJsonSchema: () =>
      withDescription(
        { type: "object", additionalProperties: true },
        description,
      ),
  };
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "object":
      return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      );
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "null":
      return value === null;
    default:
      return false;
  }
}

export function validateAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  components: Record<string, JsonSchema> = {},
  path = "$",
): string[] {
  if (schema.$ref) {
    const prefix = "#/components/schemas/";
    if (!schema.$ref.startsWith(prefix)) {
      return [`${path}: unsupported $ref ${schema.$ref}`];
    }
    const name = schema.$ref.slice(prefix.length);
    const target = components[name];
    if (!target) {
      return [`${path}: unresolved schema reference ${schema.$ref}`];
    }
    return validateAgainstSchema(value, target, components, path);
  }

  if (schema.oneOf) {
    const matches = schema.oneOf.filter(
      (branch) =>
        validateAgainstSchema(value, branch, components, path).length === 0,
    );
    if (matches.length !== 1) {
      return [
        `${path}: expected value to match exactly one schema (matched ${matches.length})`,
      ];
    }
    return [];
  }

  const errors: string[] = [];

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((entry) => matchesType(value, entry))) {
      errors.push(`${path}: expected type ${allowed.join(" | ")}`);
      return errors;
    }
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}`);
  }

  if (
    schema.enum !== undefined &&
    !schema.enum.includes(value as string | number | boolean)
  ) {
    errors.push(
      `${path}: expected one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(", ")}`,
    );
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: expected length >= ${schema.minLength}`);
    }
    if (
      schema.pattern !== undefined &&
      !new RegExp(schema.pattern).test(value)
    ) {
      errors.push(`${path}: expected string matching /${schema.pattern}/`);
    }
  }

  if (
    typeof value === "number" &&
    schema.minimum !== undefined &&
    value < schema.minimum
  ) {
    errors.push(`${path}: expected value >= ${schema.minimum}`);
  }

  if (Array.isArray(value) && schema.items) {
    for (let index = 0; index < value.length; index += 1) {
      errors.push(
        ...validateAgainstSchema(
          value[index],
          schema.items,
          components,
          `${path}[${index}]`,
        ),
      );
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (schema.required) {
      for (const key of schema.required) {
        if (!(key in record) || record[key] === undefined) {
          errors.push(`${path}.${key}: missing required property`);
        }
      }
    }

    const properties = schema.properties ?? {};
    for (const [key, entry] of Object.entries(record)) {
      if (entry === undefined) {
        continue;
      }
      const propSchema = properties[key];
      if (propSchema) {
        errors.push(
          ...validateAgainstSchema(
            entry,
            propSchema,
            components,
            `${path}.${key}`,
          ),
        );
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: unexpected property`);
      } else if (typeof schema.additionalProperties === "object") {
        errors.push(
          ...validateAgainstSchema(
            entry,
            schema.additionalProperties,
            components,
            `${path}.${key}`,
          ),
        );
      }
    }
  }

  return errors;
}
