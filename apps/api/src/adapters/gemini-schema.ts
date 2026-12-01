// Zod -> Gemini responseSchema. Gemini accepts an OpenAPI-3 subset, so we convert
// from the canonical JSON Schema that Zod emits rather than maintaining a parallel
// hand-written copy that can silently drift from the contract.
import { z } from "zod";

type GeminiSchema = {
  type: string;
  properties?: Record<string, GeminiSchema>;
  items?: GeminiSchema;
  enum?: string[];
  description?: string;
  required?: string[];
  propertyOrdering?: string[];
};

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  description?: string;
  anyOf?: JsonSchema[];
};

/**
 * @param schema  the Zod object defining the model's answer
 * @param leading property names to place first — the model answers in schema order,
 *                so scratchpad fields must precede the fields they inform
 */
export function geminiResponseSchema(
  schema: z.ZodObject<z.ZodRawShape>,
  leading: string[] = [],
): GeminiSchema {
  const json = z.toJSONSchema(schema, { io: "output" }) as JsonSchema;
  const converted = convert(json);
  const keys = Object.keys(converted.properties ?? {});
  const ordered = [
    ...leading.filter((k) => keys.includes(k)),
    ...keys.filter((k) => !leading.includes(k)),
  ];
  return { ...converted, required: ordered, propertyOrdering: ordered };
}

function convert(node: JsonSchema): GeminiSchema {
  // Zod renders `.catch()` / unions as anyOf; Gemini wants a single concrete branch.
  const source = node.anyOf?.find((b) => b.type || b.enum || b.const) ?? node;
  const enumValues = source.enum ?? (source.const !== undefined ? [source.const] : undefined);

  if (enumValues) {
    return { type: "STRING", enum: enumValues.map(String), ...describe(source) };
  }
  switch (source.type) {
    case "object":
      return {
        type: "OBJECT",
        properties: Object.fromEntries(
          Object.entries(source.properties ?? {}).map(([k, v]) => [k, convert(v)]),
        ),
        ...describe(source),
      };
    case "array":
      return { type: "ARRAY", items: convert(source.items ?? {}), ...describe(source) };
    case "boolean":
      return { type: "BOOLEAN", ...describe(source) };
    case "number":
    case "integer":
      return { type: "NUMBER", ...describe(source) };
    default:
      return { type: "STRING", ...describe(source) };
  }
}

const describe = (n: JsonSchema) => (n.description ? { description: n.description } : {});
