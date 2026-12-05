import schema from '../vendor/ecosystem-requirements/ecosystem-requirements.schema.json' with { type: 'json' };

export const SUPPORTED_SCHEMA_KEYWORDS = Object.freeze([
  '$defs', '$ref', 'additionalProperties', 'allOf', 'const', 'else', 'enum', 'if', 'items', 'maxLength', 'minimum',
  'minLength', 'pattern', 'properties', 'required', 'then', 'type', 'uniqueItems',
]);

const KEYWORDS = new Set(SUPPORTED_SCHEMA_KEYWORDS);
const ANNOTATIONS = new Set(['$id', '$schema', 'description', 'title']);
const patterns = new Map();

function childPath(path, key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function reference(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  return ref.slice(2).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce((current, part) => current?.[part], root);
}

function matchesType(value, type) {
  switch (type) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    default: return false;
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function jsonValueEqual(left, right) {
  const pending = [[left, right]];
  while (pending.length > 0) {
    const [currentLeft, currentRight] = pending.pop();
    if (currentLeft === currentRight) continue;
    if (currentLeft === null || currentRight === null
      || typeof currentLeft !== 'object' || typeof currentRight !== 'object') return false;
    const leftIsArray = Array.isArray(currentLeft);
    if (leftIsArray !== Array.isArray(currentRight)) return false;
    if (leftIsArray) {
      if (currentLeft.length !== currentRight.length) return false;
      for (let i = 0; i < currentLeft.length; i += 1) {
        pending.push([currentLeft[i], currentRight[i]]);
      }
      continue;
    }
    const leftKeys = Object.keys(currentLeft);
    const rightKeys = Object.keys(currentRight);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.hasOwn(currentRight, key)) return false;
      pending.push([currentLeft[key], currentRight[key]]);
    }
  }
  return true;
}

function check(value, currentSchema, path, root) {
  if (currentSchema === false) return path;
  if (currentSchema === true) return null;
  if (currentSchema.$ref !== undefined) {
    const target = reference(root, currentSchema.$ref);
    return target === undefined ? path : check(value, target, path, root);
  }
  if (currentSchema.type !== undefined && !matchesType(value, currentSchema.type)) return path;
  if (currentSchema.const !== undefined && !jsonValueEqual(value, currentSchema.const)) return path;
  if (currentSchema.enum !== undefined && !currentSchema.enum.some((item) => jsonValueEqual(value, item))) return path;
  if (typeof value === 'string') {
    const length = [...value].length;
    if (currentSchema.minLength !== undefined && length < currentSchema.minLength) return path;
    if (currentSchema.maxLength !== undefined && length > currentSchema.maxLength) return path;
    if (currentSchema.pattern !== undefined) {
      if (!patterns.has(currentSchema.pattern)) patterns.set(currentSchema.pattern, new RegExp(currentSchema.pattern, 'u'));
      if (!patterns.get(currentSchema.pattern).test(value)) return path;
    }
  }
  if (typeof value === 'number' && currentSchema.minimum !== undefined && value < currentSchema.minimum) return path;
  if (Array.isArray(value)) {
    if (currentSchema.items !== undefined) {
      for (let i = 0; i < value.length; i += 1) {
        const errorPath = check(value[i], currentSchema.items, `${path}[${i}]`, root);
        if (errorPath !== null) return errorPath;
      }
    }
    if (currentSchema.uniqueItems === true) {
      const seen = new Set();
      for (let i = 0; i < value.length; i += 1) {
        const key = canonicalJson(value[i]);
        if (seen.has(key)) return `${path}[${i}]`;
        seen.add(key);
      }
    }
  }
  if (matchesType(value, 'object')) {
    for (const required of currentSchema.required ?? []) {
      if (!Object.hasOwn(value, required)) return childPath(path, required);
    }
    for (const [key, propertySchema] of Object.entries(currentSchema.properties ?? {})) {
      if (Object.hasOwn(value, key)) {
        const errorPath = check(value[key], propertySchema, childPath(path, key), root);
        if (errorPath !== null) return errorPath;
      }
    }
    if (currentSchema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(currentSchema.properties ?? {}, key)) return childPath(path, key);
      }
    }
  }
  for (const child of currentSchema.allOf ?? []) {
    const errorPath = check(value, child, path, root);
    if (errorPath !== null) return errorPath;
  }
  if (currentSchema.if !== undefined) {
    const branch = check(value, currentSchema.if, path, root) === null ? currentSchema.then : currentSchema.else;
    if (branch !== undefined) {
      const errorPath = check(value, branch, path, root);
      if (errorPath !== null) return errorPath;
    }
  }
  return null;
}

export function validateJsonSchema(value, definition) {
  return check(value, definition, '$', definition);
}

export function validateRequirementsSnapshot(value) {
  const path = validateJsonSchema(value, schema);
  return path === null ? null : `${path}: does not match ecosystem-requirements@1`;
}

function collectSchemaKeywords(current, found) {
  if (current === null || typeof current !== 'object') return;
  if (Array.isArray(current)) {
    current.forEach((item) => collectSchemaKeywords(item, found));
    return;
  }
  for (const [keyword, value] of Object.entries(current)) {
    if (KEYWORDS.has(keyword)) {
      found.add(keyword);
      if (keyword === 'properties' || keyword === '$defs') {
        Object.values(value).forEach((child) => collectSchemaKeywords(child, found));
      } else if (['allOf'].includes(keyword)) {
        value.forEach((child) => collectSchemaKeywords(child, found));
      } else if (['if', 'then', 'else', 'items', 'additionalProperties'].includes(keyword)) {
        collectSchemaKeywords(value, found);
      }
    } else if (!ANNOTATIONS.has(keyword)) {
      throw new Error(`unsupported schema keyword ${keyword}`);
    }
  }
}

export function assertSupportedRequirementsSchema() {
  const found = new Set();
  collectSchemaKeywords(schema, found);
  return [...found].sort();
}
