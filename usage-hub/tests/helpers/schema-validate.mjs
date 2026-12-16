// Zero-dependency validator for the JSON Schema 2020-12 subset used by docs/openapi.json:
// $ref (local), type (incl. arrays + "integer"), const, enum, properties, required,
// additionalProperties (bool | schema), items, maxItems, anyOf, oneOf, minimum, maximum,
// minLength, maxLength, pattern. Returns a list of "path: message" errors (empty = valid).

export function createValidator(root) {
  function resolve(refStr) {
    if (!refStr.startsWith("#/")) throw new Error(`external $ref unsupported: ${refStr}`);
    let node = root;
    for (const part of refStr.slice(2).split("/")) {
      node = node?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
      if (node === undefined) throw new Error(`unresolvable $ref: ${refStr}`);
    }
    return node;
  }

  function typeOf(v) {
    if (v === null) return "null";
    if (Array.isArray(v)) return "array";
    if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
    return typeof v;
  }

  function typeMatches(want, v) {
    const got = typeOf(v);
    if (want === got) return true;
    if (want === "number" && got === "integer") return true;
    return false;
  }

  function validate(schema, value, at = "$", errors = []) {
    if (schema === true || schema == null) return errors;
    if (schema === false) {
      errors.push(`${at}: not allowed`);
      return errors;
    }
    if (schema.$ref) return validate(resolve(schema.$ref), value, at, errors);

    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some((t) => typeMatches(t, value))) {
        errors.push(`${at}: expected ${types.join("|")}, got ${typeOf(value)}`);
        return errors;
      }
    }
    if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) errors.push(`${at}: expected const ${JSON.stringify(schema.const)}`);
    if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) errors.push(`${at}: ${JSON.stringify(value)} not in enum`);

    if (typeof value === "string") {
      if (schema.minLength != null && value.length < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength}`);
      if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`);
      if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${at}: does not match ${schema.pattern}`);
    }
    if (typeof value === "number") {
      if (schema.minimum != null && value < schema.minimum) errors.push(`${at}: < ${schema.minimum}`);
      if (schema.maximum != null && value > schema.maximum) errors.push(`${at}: > ${schema.maximum}`);
    }
    if (Array.isArray(value)) {
      if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${at}: more than ${schema.maxItems} items`);
      if (schema.items) value.forEach((v, i) => validate(schema.items, v, `${at}[${i}]`, errors));
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const props = schema.properties || {};
      for (const k of schema.required || []) if (!(k in value)) errors.push(`${at}: missing required "${k}"`);
      for (const [k, v] of Object.entries(value)) {
        if (k in props) validate(props[k], v, `${at}.${k}`, errors);
        else if (schema.additionalProperties === false) errors.push(`${at}: unexpected property "${k}"`);
        else if (schema.additionalProperties && typeof schema.additionalProperties === "object") validate(schema.additionalProperties, v, `${at}.${k}`, errors);
      }
    }
    if (schema.anyOf) {
      const ok = schema.anyOf.some((s) => validate(s, value, at, []).length === 0);
      if (!ok) {
        const detail = schema.anyOf.map((s) => validate(s, value, at, [])[0]).join(" / ");
        errors.push(`${at}: matches none of anyOf (${detail})`);
      }
    }
    if (schema.oneOf) {
      const n = schema.oneOf.filter((s) => validate(s, value, at, []).length === 0).length;
      if (n !== 1) errors.push(`${at}: matches ${n} of oneOf (need exactly 1)`);
    }
    return errors;
  }

  /** Collect every $ref string in the document (for dangling-ref checks). */
  function allRefs(node = root, out = []) {
    if (Array.isArray(node)) node.forEach((n) => allRefs(n, out));
    else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (k === "$ref" && typeof v === "string") out.push(v);
        else allRefs(v, out);
      }
    }
    return out;
  }

  return { validate, resolve, allRefs };
}
