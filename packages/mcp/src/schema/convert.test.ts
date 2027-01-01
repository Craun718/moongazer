import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { inputSchemaToTypeBox } from "./convert";

/** Plain-JSON view of a TypeBox node (symbol [Kind] etc. are dropped). */
type JsonObj = { [key: string]: any };
function json(node: unknown): JsonObj {
  return JSON.parse(JSON.stringify(node)) as JsonObj;
}

describe("inputSchemaToTypeBox - shape", () => {
  it("converts a basic object with required and optional primitives", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { name: { type: "string" }, count: { type: "integer" } },
      required: ["name"],
    });
    expect(json(t)).toEqual({
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" }, count: { type: "integer" } },
    });
  });

  it("preserves own property schemas in top-level and nested dictionaries", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: {
        title: { type: "string" },
        metadata: {
          type: "object",
          properties: { count: { type: "integer" }, label: { type: "string" } },
          required: ["count"],
        },
      },
      required: ["title", "metadata"],
    });
    expect(Object.getPrototypeOf(t.properties)).toBeNull();
    expect(Object.getPrototypeOf(t.properties.metadata!.properties)).toBeNull();
    expect(json(t)).toEqual({
      type: "object",
      properties: {
        title: { type: "string" },
        metadata: {
          type: "object",
          properties: { count: { type: "integer" }, label: { type: "string" } },
          required: ["count"],
        },
      },
      required: ["title", "metadata"],
    });
    expect(() => Value.Assert(t, { title: "sample", metadata: { count: 1 } })).not.toThrow();
    expect(() => Value.Assert(t, { title: "sample", metadata: {} })).toThrow();
  });

  it("omits `required` when every property is optional", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { a: { type: "string" } },
      required: [],
    });
    expect(json(t)).toEqual({ type: "object", properties: { a: { type: "string" } } });
  });

  it("preserves string constraints (format/pattern/minLength) verbatim", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { email: { type: "string", format: "email", pattern: "^x", minLength: 2 } },
      required: ["email"],
    });
    expect(json(t).properties.email).toEqual({
      type: "string",
      format: "email",
      pattern: "^x",
      minLength: 2,
    });
  });

  it("preserves number/integer bounds", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { n: { type: "integer", minimum: 0, maximum: 10 }, f: { type: "number" } },
      required: ["n", "f"],
    });
    expect(json(t).properties.n).toEqual({ type: "integer", minimum: 0, maximum: 10 });
    expect(json(t).properties.f).toEqual({ type: "number" });
  });

  it("converts enum -> union of literals", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { color: { type: "string", enum: ["red", "green", "blue"] } },
      required: ["color"],
    });
    expect(json(t).properties.color).toEqual({
      anyOf: [
        { const: "red", type: "string" },
        { const: "green", type: "string" },
        { const: "blue", type: "string" },
      ],
    });
  });

  it("converts const -> literal", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { mode: { const: "fast" } },
      required: ["mode"],
    });
    expect(json(t).properties.mode).toEqual({ const: "fast", type: "string" });
  });

  it("converts const null -> null type", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { x: { const: null } },
      required: ["x"],
    });
    expect(json(t).properties.x).toEqual({ type: "null" });
  });

  it("preserves object/array const verbatim (permissive)", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { point: { const: { x: 1, y: 2 } } },
      required: ["point"],
    });
    expect(json(t).properties.point).toEqual({ const: { x: 1, y: 2 } });
  });

  it("converts nested object + array", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" }, minItems: 1 },
        addr: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
      required: ["tags", "addr"],
    });
    expect(json(t).properties.tags).toEqual({
      type: "array",
      items: { type: "string" },
      minItems: 1,
    });
    expect(json(t).properties.addr).toEqual({
      type: "object",
      required: ["city"],
      properties: { city: { type: "string" } },
    });
  });

  it("validates nested objects, object array items and resolved refs", () => {
    const address = {
      type: "object",
      properties: { city: { type: "string" }, country: { type: "string", default: "CN" } },
      required: ["city"],
    };
    const t = inputSchemaToTypeBox({
      type: "object",
      $defs: { Address: address },
      properties: {
        addr: address,
        rows: { type: "array", items: { $ref: "#/$defs/Address" } },
        optional: { ...address, type: ["object", "null"] },
      },
      required: ["addr", "rows"],
    });
    expect(() => Value.Assert(t, { addr: {}, rows: [] })).toThrow();
    expect(() => Value.Assert(t, { addr: 7, rows: [] })).toThrow();
    expect(() => Value.Assert(t, { addr: { city: "Beijing" }, rows: [{ city: 7 }] })).toThrow();
    const args = Value.Default(t, { addr: { city: "Beijing" }, rows: [{ city: "Shanghai" }] });
    expect(args).toEqual({
      addr: { city: "Beijing", country: "CN" },
      rows: [{ city: "Shanghai", country: "CN" }],
    });
    expect(() => Value.Assert(t, args)).not.toThrow();
    expect(() => Value.Assert(t, { ...(args as object), optional: null })).not.toThrow();
    expect(() => Value.Assert(t, { ...(args as object), optional: {} })).toThrow();
  });

  it("preserves nested object annotations without skipping validation and defaults", () => {
    const settings = {
      type: "object",
      properties: { city: { type: "string" }, country: { type: "string", default: "CN" } },
      required: ["city"],
      examples: [{ city: "Beijing" }],
      $comment: "Example location",
      deprecated: false,
      readOnly: false,
      writeOnly: false,
    };
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { settings },
    });
    expect(json(t).properties.settings).toEqual(settings);
    expect(Value.Default(t, { settings: { city: "Beijing" } })).toEqual({
      settings: { city: "Beijing", country: "CN" },
    });
    expect(() => Value.Assert(t, { settings: { city: "Beijing" } })).not.toThrow();
    expect(() => Value.Assert(t, { settings: { city: 1 } })).toThrow();
    expect(() => Value.Assert(t, { settings: {} })).toThrow();
  });

  it("validates schema-valued additionalProperties recursively", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: {
        labels: { type: "object", additionalProperties: { type: "string" } },
        closed: { type: "object", additionalProperties: false },
      },
    });
    expect(() => Value.Assert(t, { labels: { en: "hello" }, closed: {} })).not.toThrow();
    expect(() => Value.Assert(t, { labels: { en: 1 } })).toThrow();
    expect(() => Value.Assert(t, { closed: { extra: 1 } })).toThrow();
  });

  it("preserves unsupported nested object constraints in the model schema", () => {
    const required = { type: "object", required: ["city"] };
    const propertyNames = { type: "object", propertyNames: { pattern: "^[a-z]+$" } };
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { required, propertyNames },
    });
    expect(json(t).properties.required).toEqual(required);
    expect(json(t).properties.propertyNames).toEqual(propertyNames);
    expect(() =>
      Value.Assert(t, { required: { city: "Beijing" }, propertyNames: { label: 1 } }),
    ).not.toThrow();
  });

  it("preserves boolean property schemas and validates nested values", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: {
        settings: { type: "object", properties: { allowed: true, blocked: false } },
      },
    });
    expect(json(t).properties.settings.properties).toEqual({
      allowed: {},
      blocked: { not: {} },
    });
    expect(() => Value.Assert(t, { settings: { allowed: "sample" } })).not.toThrow();
    expect(() => Value.Assert(t, { settings: { blocked: "sample" } })).toThrow();
  });

  it("preserves and validates supported contains constraints in nullable arrays", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: {
        colors: {
          type: ["array", "null"],
          items: { type: "string" },
          contains: { const: "blue" },
          minContains: 1,
          maxContains: 2,
          minItems: 1,
        },
      },
    });
    expect(json(t).properties.colors.anyOf[0]).toMatchObject({
      type: "array",
      items: { type: "string" },
      contains: { const: "blue", type: "string" },
      minContains: 1,
      maxContains: 2,
      minItems: 1,
    });
    expect(() => Value.Assert(t, { colors: ["red", "blue"] })).not.toThrow();
    expect(() => Value.Assert(t, { colors: null })).not.toThrow();
    expect(() => Value.Assert(t, { colors: ["red"] })).toThrow();
    expect(() => Value.Assert(t, { colors: ["blue", "blue", "blue"] })).toThrow();
    expect(() => Value.Assert(t, { colors: ["blue", 1] })).toThrow();
  });

  it("retains nullable empty-array semantics for items:false", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { empty: { type: ["array", "null"], items: false } },
    });
    expect(() => Value.Assert(t, { empty: [] })).not.toThrow();
    expect(() => Value.Assert(t, { empty: null })).not.toThrow();
    expect(() => Value.Assert(t, { empty: [1] })).toThrow();
  });

  it("preserves additionalProperties:false", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
      additionalProperties: false,
    });
    expect(json(t).additionalProperties).toBe(false);
  });

  it("inlines a $ref against $defs", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      $defs: {
        Addr: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
      properties: { home: { $ref: "#/$defs/Addr" } },
      required: ["home"],
    });
    expect(json(t).properties.home).toEqual({
      type: "object",
      required: ["city"],
      properties: { city: { type: "string" } },
    });
  });

  it("inlines a $ref against definitions", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      definitions: { Id: { type: "integer" } },
      properties: { id: { $ref: "#/definitions/Id" } },
      required: ["id"],
    });
    expect(json(t).properties.id).toEqual({ type: "integer" });
  });

  it("preserves an unresolvable $ref verbatim (permissive)", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { ext: { $ref: "https://example.com/schema.json" } },
      required: ["ext"],
    });
    expect(json(t).properties.ext).toEqual({ $ref: "https://example.com/schema.json" });
  });

  it("terminates a cyclic $ref instead of infinite-looping", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      $defs: {
        Node: { type: "object", properties: { next: { $ref: "#/$defs/Node" } } },
      },
      properties: { root: { $ref: "#/$defs/Node" } },
      required: ["root"],
    });
    const root = json(t).properties.root;
    // First level inlined; second-level `next` falls back to verbatim $ref.
    expect(root.properties.next).toEqual({ $ref: "#/$defs/Node" });
  });

  it("preserves `not` verbatim (permissive)", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { x: { not: { type: "string" } } },
      required: ["x"],
    });
    expect(json(t).properties.x).toEqual({ not: { type: "string" } });
  });

  it("preserves patternProperties verbatim (permissive)", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { x: { type: "object", patternProperties: { "^x": { type: "string" } } } },
      required: ["x"],
    });
    expect(json(t).properties.x.patternProperties).toEqual({ "^x": { type: "string" } });
  });

  it("preserves if/then/else verbatim (permissive)", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema `then` keyword
      properties: { x: { if: { type: "string" }, then: { const: "y" } } },
      required: ["x"],
    });
    // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema `then` keyword
    expect(json(t).properties.x).toEqual({ if: { type: "string" }, then: { const: "y" } });
  });

  it("converts allOf -> intersect", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: {
        x: { allOf: [{ type: "string" }, { minLength: 2 }] },
      },
      required: ["x"],
    });
    expect(json(t).properties.x).toEqual({
      allOf: [{ type: "string" }, { minLength: 2 }],
    });
  });

  it("converts anyOf/oneOf -> union", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { v: { anyOf: [{ type: "string" }, { type: "number" }] } },
      required: ["v"],
    });
    expect(json(t).properties.v).toEqual({ anyOf: [{ type: "string" }, { type: "number" }] });
  });

  it("converts nullable type array -> union with null", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { name: { type: ["string", "null"], minLength: 1 } },
      required: ["name"],
    });
    expect(json(t).properties.name).toEqual({
      anyOf: [{ type: "string", minLength: 1 }, { type: "null" }],
    });
  });
});

describe("inputSchemaToTypeBox - validation behavior", () => {
  it("asserts required vs optional and types", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { name: { type: "string" }, count: { type: "integer" } },
      required: ["name"],
    });
    expect(() => Value.Assert(t, { name: "x", count: 5 })).not.toThrow();
    expect(() => Value.Assert(t, { name: "x" })).not.toThrow();
    expect(() => Value.Assert(t, {})).toThrow(); // missing required `name`
    expect(() => Value.Assert(t, { name: 1 })).toThrow(); // wrong type
  });

  it("enforces additionalProperties:false", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
      additionalProperties: false,
    });
    expect(() => Value.Assert(t, { a: "x" })).not.toThrow();
    expect(() => Value.Assert(t, { a: "x", extra: 1 })).toThrow();
  });

  it("enforces string constraints", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { s: { type: "string", minLength: 2 } },
      required: ["s"],
    });
    expect(() => Value.Assert(t, { s: "ab" })).not.toThrow();
    expect(() => Value.Assert(t, { s: "a" })).toThrow();
  });

  it("accepts any value for an unsupported (Unknown) subtree", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { x: { not: { type: "string" } }, y: { type: "string" } },
      required: ["y"],
    });
    expect(() => Value.Assert(t, { y: "hi", x: 999 })).not.toThrow();
    expect(() => Value.Assert(t, { y: "hi", x: "str" })).not.toThrow();
    expect(() => Value.Assert(t, { y: "hi" })).not.toThrow();
  });

  it("accepts any value for an unresolvable $ref subtree", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { ext: { $ref: "https://example.com/s.json" } },
      required: ["ext"],
    });
    expect(() => Value.Assert(t, { ext: { anything: 1 } })).not.toThrow();
    expect(() => Value.Assert(t, { ext: 42 })).not.toThrow();
  });

  it("applies schema defaults via Value.Default", () => {
    const t = inputSchemaToTypeBox({
      type: "object",
      properties: { n: { type: "integer", default: 7 } },
      required: [],
    });
    expect(Value.Default(t, {})).toEqual({ n: 7 });
  });
});

describe("inputSchemaToTypeBox - errors", () => {
  it("throws when inputSchema is a primitive", () => {
    expect(() => inputSchemaToTypeBox({ type: "string" })).toThrow(/object/);
  });

  it("throws when inputSchema is an array", () => {
    expect(() => inputSchemaToTypeBox([1, 2, 3])).toThrow(/object/);
  });

  it("throws when inputSchema is null", () => {
    expect(() => inputSchemaToTypeBox(null)).toThrow(/object/);
  });

  it("accepts an object schema without explicit type but with properties", () => {
    const t = inputSchemaToTypeBox({ properties: { a: { type: "string" } }, required: ["a"] });
    expect(() => Value.Assert(t, { a: "x" })).not.toThrow();
  });
});
