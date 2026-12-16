import { Ajv } from '@redocly/ajv';
import { fullFormats, formatNames } from 'ajv-formats/dist/formats.js';
import { isPlainObject } from '../utils/resolve.ts';
import { schemaTypes } from '../utils/schema.ts';
import type { AnyNode, RuleDefinition, UserContext } from '../utils/types.ts';

// Use the same full formats as Redocly's example checks. Compile only the format
// keyword, once per recognized format, never a user-supplied schema.
const ajv = new Ajv({ strictTypes: false });
for (const name of formatNames) {
  ajv.addFormat(name, fullFormats[name]);
}
const validators = new Map<string, (value: unknown) => boolean>();

export const validSchemaDefaultFormats: RuleDefinition = {
  name: 'valid-schema-default-formats',
  sourceRules: [],
  severity: 'warn',
  recommended: false,
  description: 'Schema defaults must match recognized formats.',
  rule: () => ({
    Schema(schema: AnyNode, ctx: UserContext) {
      if (!isPlainObject(schema)) {
        return;
      }
      const { default: value, format } = schema;
      if (typeof format !== 'string' || !Object.hasOwn(fullFormats, format)) {
        return;
      }
      if (typeof value !== 'string' && typeof value !== 'number') {
        return;
      }

      // Leave type errors (including fractional integer defaults) to valid-schema-defaults.
      const types = schemaTypes(schema);
      if (
        schema.type !== undefined &&
        !types.includes(typeof value) &&
        !(types.includes('integer') && Number.isInteger(value))
      ) {
        return;
      }

      let validate = validators.get(format);
      if (!validate) {
        validate = ajv.compile({ format });
        validators.set(format, validate);
      }
      if (!validate(value)) {
        ctx.report({
          message: `Default value does not match format '${format}'.`,
          location: ctx.location.child('default'),
        });
      }
    },
  }),
};
