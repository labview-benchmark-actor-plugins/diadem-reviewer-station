import schema from '../vendor/ecosystem-requirements/ecosystem-requirements.schema.json' with { type: 'json' };
import { assertSupportedSchema, validateSchema } from './json-schema.mjs';

export { SUPPORTED_SCHEMA_KEYWORDS } from './json-schema.mjs';

export function validateJsonSchema(value, definition) {
  return validateSchema(value, definition);
}

export function validateRequirementsSnapshot(value) {
  const path = validateJsonSchema(value, schema);
  return path === null ? null : `${path}: does not match ecosystem-requirements@1`;
}

export const assertSupportedRequirementsSchema = () => assertSupportedSchema(schema);
