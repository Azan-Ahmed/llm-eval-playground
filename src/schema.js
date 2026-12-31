'use strict';
/**
 * A real JSON-Schema subset validator, implemented from scratch.
 * Supported keywords: type (single or array), enum, const, required,
 * properties, additionalProperties (boolean or schema), items,
 * minItems/maxItems, minimum/maximum, exclusiveMinimum/exclusiveMaximum
 * (numeric form), minLength/maxLength, pattern, minProperties/maxProperties.
 * Unsupported keywords ($ref, allOf/anyOf/oneOf, format, ...) are ignored —
 * documented in README; they never silently pass a *supported* check.
 * Returns { valid, errors: [{ path, message }] } collecting all errors.
 */
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v; // string | boolean | object
}
function matchesType(v, t) {
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (t === 'integer') return typeof v === 'number' && Number.isInteger(v);
  return typeOf(v) === t;
}
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (typeof a === 'object') {
    const ka = Object.keys(a); const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

function validate(value, schema, path, errors) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push({ path, message: `must equal ${JSON.stringify(schema.const)}` });
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => deepEqual(value, e))) {
    errors.push({ path, message: `must be one of ${JSON.stringify(schema.enum)}` });
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push({ path, message: `expected type ${types.join('|')}, got ${typeOf(value)}` });
      return; // further keyword checks would be noise on the wrong type
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push({ path, message: `must be >= ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) errors.push({ path, message: `must be <= ${schema.maximum}` });
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push({ path, message: `must be > ${schema.exclusiveMinimum}` });
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push({ path, message: `must be < ${schema.exclusiveMaximum}` });
  }
  if (typeof value === 'string') {
    // JSON Schema counts Unicode code points, not UTF-16 units.
    const len = [...value].length;
    if (schema.minLength !== undefined && len < schema.minLength) errors.push({ path, message: `length must be >= ${schema.minLength}` });
    if (schema.maxLength !== undefined && len > schema.maxLength) errors.push({ path, message: `length must be <= ${schema.maxLength}` });
    if (schema.pattern !== undefined) {
      let re;
      try { re = new RegExp(schema.pattern); } catch { errors.push({ path, message: `invalid pattern in schema: ${schema.pattern}` }); re = null; }
      if (re && !re.test(value)) errors.push({ path, message: `must match pattern ${schema.pattern}` });
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ path, message: `must have >= ${schema.minItems} items` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ path, message: `must have <= ${schema.maxItems} items` });
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, idx) => validate(item, schema.items, `${path}[${idx}]`, errors));
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          errors.push({ path, message: `missing required property "${key}"` });
        }
      }
    }
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) {
      errors.push({ path, message: `must have >= ${schema.minProperties} properties` });
    }
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) {
      errors.push({ path, message: `must have <= ${schema.maxProperties} properties` });
    }
    for (const [key, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        validate(v, props[key], `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push({ path: `${path}.${key}`, message: 'additional property not allowed' });
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validate(v, schema.additionalProperties, `${path}.${key}`, errors);
      }
    }
  }
}

function validateSchema(value, schema) {
  const errors = [];
  validate(value, schema, '$', errors);
  return { valid: errors.length === 0, errors };
}

module.exports = { validateSchema };
