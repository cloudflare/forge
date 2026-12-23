import type { FernExtensionLogger } from 'astro-fern';
import type { OpenApiDocumentSchema, OperationSchema } from 'astro-fern/content';
import {
  aliasProjectionSchema,
  aliasesEnvelopeSchema,
  forgeOperationDataSchema,
  removedForgeOperationFields,
  operationProjectionFieldsSchema,
  operationMetadataSchema,
  projectionSchema,
} from './schemas/operation.ts';
import type { ForgeOperationDataSchema } from './schemas/operation.ts';
import { documentExtensionsSchema } from './schemas/document.ts';

export type ParsedForgeOperation = {
  primary?: ForgeOperationDataSchema;
  aliases: ForgeOperationDataSchema[];
};

export type ForgeExtensionState = {
  operations: WeakMap<OperationSchema, ParsedForgeOperation>;
};

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const OPERATION_PROJECTION_KEYS = operationProjectionFieldsSchema.keyof().options;

type ProjectionData = Omit<
  (typeof operationProjectionFieldsSchema)['_output'],
  'x-fern-sdk-group-name' | 'x-fern-sdk-method-name'
>;
type SdkAddress = Pick<ForgeOperationDataSchema, 'sdkGroupName' | 'sdkMethodName' | 'availability'>;

function toOperationData(value: ProjectionData, { availability, ...address }: SdkAddress): ForgeOperationDataSchema {
  return forgeOperationDataSchema.parse({
    ...address,
    ...(availability !== undefined ? { availability } : {}),
    ignore: value['x-fern-ignore'] ?? false,
    hidden: value['x-forge-hidden'] ?? false,
    ...(value['x-forge-internal'] !== undefined ? { internal: value['x-forge-internal'] } : {}),
    ...(value['x-forge-epilogue'] !== undefined ? { epilogue: value['x-forge-epilogue'] } : {}),
    ...(value['x-forge-args'] !== undefined ? { args: value['x-forge-args'] } : {}),
    ...(value['x-forge-params'] !== undefined ? { params: value['x-forge-params'] } : {}),
    ...(value['x-forge-require-confirmation'] !== undefined
      ? { requireConfirmation: value['x-forge-require-confirmation'] }
      : {}),
  });
}

function parseOperation(operation: OperationSchema): ParsedForgeOperation {
  operationMetadataSchema().parse(operation);
  const aliases =
    operation['x-forge-aliases'] === undefined
      ? []
      : aliasesEnvelopeSchema.parse(operation)['x-forge-aliases'].map((entry) => {
          const alias = aliasProjectionSchema().parse(entry);
          return toOperationData(alias, {
            sdkGroupName: alias['x-forge-group-name'],
            sdkMethodName: alias['x-forge-method-name'],
            availability: alias['x-forge-availability'],
          });
        });
  const aliasAddresses = new Set<string>();
  for (const alias of aliases) {
    const address = JSON.stringify([alias.sdkGroupName, alias.sdkMethodName]);
    if (aliasAddresses.has(address)) {
      throw new Error(`x-forge-aliases contains duplicate SDK address "${alias.sdkGroupName}.${alias.sdkMethodName}"`);
    }
    aliasAddresses.add(address);
  }
  const hasPrimary =
    operation['x-fern-sdk-group-name'] !== undefined && operation['x-fern-sdk-method-name'] !== undefined;
  if (!hasPrimary) return { aliases };
  const primary = projectionSchema().parse(operation);
  return {
    primary: toOperationData(primary, {
      sdkGroupName: primary['x-fern-sdk-group-name'],
      sdkMethodName: primary['x-fern-sdk-method-name'],
      availability: primary['x-fern-availability'],
    }),
    aliases,
  };
}

export function prepareForge(
  document: OpenApiDocumentSchema,
  { logger }: { logger: FernExtensionLogger },
): ForgeExtensionState {
  documentExtensionsSchema.parse(document);
  const operations = new WeakMap<OperationSchema, ParsedForgeOperation>();
  const errors: string[] = [];
  const missingGroup: string[] = [];
  const missingMethod: string[] = [];
  const excluded: Array<{ operationId: string; fields: string[] }> = [];
  const repeatedPrimary: string[] = [];
  for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
    if (pathItem === undefined) continue;
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!operation) continue;
      const operationId = operation.operationId ?? `${method.toUpperCase()} ${path}`;
      const removedFields = removedForgeOperationFields(operation);
      if (removedFields.length > 0) {
        excluded.push({ operationId, fields: removedFields });
        continue;
      }
      const hasAliases = operation['x-forge-aliases'] !== undefined;
      const hasPrimaryMetadata = OPERATION_PROJECTION_KEYS.some((key) => operation[key] !== undefined);
      if (!hasAliases || hasPrimaryMetadata) {
        if (operation['x-fern-sdk-group-name'] === undefined) missingGroup.push(operationId);
        if (operation['x-fern-sdk-method-name'] === undefined) missingMethod.push(operationId);
      }
      try {
        const parsed = parseOperation(operation);
        const { primary } = parsed;
        const aliases = primary
          ? parsed.aliases.filter(
              (alias) => alias.sdkGroupName !== primary.sdkGroupName || alias.sdkMethodName !== primary.sdkMethodName,
            )
          : parsed.aliases;
        if (aliases.length < parsed.aliases.length) repeatedPrimary.push(operationId);
        if (primary || aliases.length > 0) operations.set(operation, { ...parsed, aliases });
      } catch (error) {
        errors.push(`operation "${operationId}": ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (errors.length > 0) throw new Error(`fern-forge: invalid OpenAPI extensions:\n- ${errors.join('\n- ')}`);
  if (excluded.length > 0) {
    const fields = [...new Set(excluded.flatMap((entry) => entry.fields))].sort().join(', ');
    const examples = excluded
      .slice(0, 3)
      .map(({ operationId }) => `"${operationId}"`)
      .join(', ');
    logger.warn(
      `Excluded ${excluded.length} operation(s) using removed Forge metadata (${fields}). Examples: ${examples}`,
    );
  }
  if (repeatedPrimary.length > 0) {
    const examples = repeatedPrimary
      .slice(0, 3)
      .map((operationId) => `"${operationId}"`)
      .join(', ');
    logger.warn(
      `Ignored x-forge-aliases entries that repeat the primary SDK address on ${repeatedPrimary.length} operation(s). Examples: ${examples}`,
    );
  }
  warnMissingRequiredField(logger, 'x-fern-sdk-group-name', missingGroup);
  warnMissingRequiredField(logger, 'x-fern-sdk-method-name', missingMethod);
  return { operations };
}

function warnMissingRequiredField(logger: FernExtensionLogger, field: string, operationIds: string[]): void {
  if (operationIds.length === 0) return;
  const examples = operationIds
    .slice(0, 3)
    .map((operationId) => `"${operationId}"`)
    .join(', ');
  logger.warn(
    `${field} is required by the Forge OpenAPI specification but missing from ${operationIds.length} operation(s); this requirement is temporarily skipped. Examples: ${examples}`,
  );
}
