export const SUPPORTED_SCHEMA_KEYWORDS = Object.freeze([
  '$defs', '$ref', 'additionalProperties', 'allOf', 'anyOf', 'const', 'else', 'enum', 'if', 'items', 'maxLength',
  'maximum', 'minimum', 'minLength', 'oneOf', 'pattern', 'properties', 'required', 'then', 'type', 'uniqueItems',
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
  if (Array.isArray(type)) return type.some((item) => matchesType(value, item));
  switch (type) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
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
  if (typeof value === 'number' && currentSchema.maximum !== undefined && value > currentSchema.maximum) return path;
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
  if (currentSchema.anyOf && !currentSchema.anyOf.some((child) => check(value, child, path, root) === null)) return path;
  if (currentSchema.oneOf && currentSchema.oneOf.filter((child) => check(value, child, path, root) === null).length !== 1) return path;
  if (currentSchema.if !== undefined) {
    const branch = check(value, currentSchema.if, path, root) === null ? currentSchema.then : currentSchema.else;
    if (branch !== undefined) {
      const errorPath = check(value, branch, path, root);
      if (errorPath !== null) return errorPath;
    }
  }
  return null;
}

export function validateSchema(value, schema, root = schema) {
  return check(value, schema, '$', root);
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
      } else if (['allOf', 'anyOf', 'oneOf'].includes(keyword)) {
        value.forEach((child) => collectSchemaKeywords(child, found));
      } else if (['if', 'then', 'else', 'items', 'additionalProperties'].includes(keyword)) {
        collectSchemaKeywords(value, found);
      }
    } else if (!ANNOTATIONS.has(keyword)) {
      throw new Error(`unsupported schema keyword ${keyword}`);
    }
  }
}

export function assertSupportedSchema(schema) {
  const found = new Set();
  collectSchemaKeywords(schema, found);
  return [...found].sort();
}
