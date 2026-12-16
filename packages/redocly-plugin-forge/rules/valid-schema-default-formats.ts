import { fullFormats, type FormatName } from 'ajv-formats/dist/formats.js';
import { isPlainObject } from '../utils/resolve.ts';
import { schemaTypes } from '../utils/schema.ts';
import type { AnyNode, RuleDefinition, UserContext } from '../utils/types.ts';

// The public get() throws for unknown names and looks up inherited keys. Only
// use validators owned by the pinned table. Its regex validator compiles input.
function isCheckedFormat(name: string): name is FormatName {
  return name !== 'regex' && Object.hasOwn(fullFormats, name);
}

// Dispatch ajv-formats' synchronous full validators without compiling a schema.
function matchesFormat(name: FormatName, value: string | number): boolean {
  const format = fullFormats[name];
  if (format === true) {
    return true;
  }
  if (format instanceof RegExp) {
    return typeof value !== 'string' || format.test(value);
  }
  if (typeof format === 'function') {
    return typeof value !== 'string' || format(value);
  }
  if (typeof format === 'string' || format.async) {
    return true;
  }
  if (format.type === 'number') {
    return typeof value !== 'number' || format.validate(value);
  }
  // Ajv types make the discriminator optional even on numeric formats. All
  // numeric validators in ajv-formats declare it, and the rest default to string.
  const validate = format.validate as (value: string) => boolean;
  return typeof value !== 'string' || validate(value);
}

export const validSchemaDefaultFormats: RuleDefinition = {
  name: 'valid-schema-default-formats',
  sourceRules: [],
  severity: 'warn',
  description: 'Schema defaults must match recognized formats.',
  rule: () => ({
    Schema(schema: AnyNode, ctx: UserContext) {
      if (!isPlainObject(schema)) {
        return;
      }
      const { default: value, format } = schema;
      if (typeof format !== 'string' || !isCheckedFormat(format)) {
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

      if (!matchesFormat(format, value)) {
        ctx.report({
          message: `Default value does not match format '${format}'.`,
          location: ctx.location.child('default'),
        });
      }
    },
  }),
};
