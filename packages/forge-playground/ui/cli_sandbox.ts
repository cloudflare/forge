// In-browser dry-run simulator for `cf` CLI commands (`PLUGIN_CF_CLI = 4`).
// Mirrors `CfCliPlugin` in `packages/forge-playground/src/plugins.rs` directly
// against the zero-copy `Forge` AST so authors and reviewers can test command
// routing, `<positionals>`, `--kebab-flags`, enum/number/JSON validation,
// `x-forge-require-confirmation` (`--force`), `--help`, and synthesized HTTP
// requests without executing shell commands or sending live network traffic.

import {
  type Field,
  type Forge,
  type Group,
  type Method,
  type NumberFormat,
  type ObjectType,
  type ScalarType,
  type Type,
  forgeOf,
} from '../../forge/src/forge.ts';
import type { ZeroCopyArenaView } from './arena_host.ts';

export type CliArgOrigin = 'path' | 'query' | 'header' | 'body';
export type CliYargsType = 'string' | 'number' | 'boolean' | 'array';

export interface CliArgSpec {
  readonly kebabName: string;
  readonly wireName: string;
  readonly yargsType: CliYargsType;
  readonly itemYargsType: 'string' | 'number' | 'boolean';
  readonly numberFormat: NumberFormat | undefined;
  readonly scalarKind: ScalarType['scalar'] | undefined;
  readonly isJsonValue: boolean;
  readonly typeDisplay: string;
  readonly choices: ReadonlyArray<string>;
  readonly rawEnumValues: ReadonlyArray<string | number | boolean>;
  readonly required: boolean;
  readonly deprecated: boolean;
  readonly sensitive: boolean;
  readonly queryExploded: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue: unknown;
  readonly description: string;
  readonly origin: CliArgOrigin;
  readonly isRootBody?: boolean;
}

function isJsonLikeMediaType(mediaType: string | undefined): boolean {
  if (mediaType === undefined) {
    return true;
  }
  const normalized = mediaType.split(';')[0]!.trim().toLowerCase();
  return normalized === 'application/json' || normalized.endsWith('+json');
}

export interface CliOutputFieldSpec {
  readonly path: string;
  readonly typeDisplay: string;
  readonly required: boolean;
  readonly description: string;
}

export interface CliCommandSpec {
  readonly groupTokens: ReadonlyArray<string>;
  readonly groupDir: string;
  readonly subCommand: string;
  readonly fullCommand: string;
  readonly summary: string;
  readonly httpMethod: string;
  readonly pathTemplate: string;
  readonly deprecated: boolean;
  readonly availability: string | undefined;
  readonly confirmation: string | undefined;
  readonly hasBody: boolean;
  readonly hasBodyRequired: boolean;
  readonly bodyMediaType: string | undefined;
  readonly positionals: ReadonlyArray<CliArgSpec>;
  readonly options: ReadonlyArray<CliArgSpec>;
  readonly optionsByName: ReadonlyMap<string, CliArgSpec>;
  readonly outputFields: ReadonlyArray<CliOutputFieldSpec>;
}

export interface CliGroupNode {
  readonly kebabName: string;
  readonly groupTokens: ReadonlyArray<string>;
  readonly groupDir: string;
  readonly description: string;
  readonly children: ReadonlyArray<CliGroupNode>;
  readonly hiddenMethodNames: ReadonlySet<string>;
  getCommands(): ReadonlyArray<CliCommandSpec>;
}

export interface CliHttpPreview {
  readonly method: string;
  readonly url: string;
  readonly hasUnresolvedPathParams: boolean;
  readonly headers: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly sensitive: boolean;
  }>;
  readonly bodyJson: string | null;
  readonly curlSnippet: string;
}

export type CliEvalResult =
  | {
      readonly kind: 'empty';
      readonly message: string;
    }
  | {
      readonly kind: 'group-help';
      readonly group: CliGroupNode;
      readonly helpText: string;
      readonly explicitHelp: boolean;
    }
  | {
      readonly kind: 'command-help';
      readonly command: CliCommandSpec;
      readonly helpText: string;
    }
  | {
      readonly kind: 'unknown-command';
      readonly group: CliGroupNode;
      readonly unknownToken: string;
      readonly isHiddenByExtension: boolean;
      readonly suggestions: ReadonlyArray<string>;
      readonly message: string;
    }
  | {
      readonly kind: 'dry-run';
      readonly command: CliCommandSpec;
      readonly errors: ReadonlyArray<string>;
      readonly warnings: ReadonlyArray<string>;
      readonly confirmationPrompt: string | null;
      readonly forceBypassed: boolean;
      readonly jsonFlag: boolean;
      readonly jqExpr: string | null;
      readonly http: CliHttpPreview;
      readonly boundPositionals: ReadonlyArray<{
        readonly spec: CliArgSpec;
        readonly value: string | undefined;
      }>;
      readonly boundOptions: ReadonlyArray<{
        readonly spec: CliArgSpec;
        readonly value: unknown;
      }>;
    };

export interface CliCompletionItem {
  readonly insertText: string;
  readonly label: string;
  readonly kind: 'group' | 'command' | 'positional' | 'flag' | 'choice' | 'jq';
  readonly detail: string;
  readonly replaceStart: number;
  readonly replaceEnd: number;
}

interface DescribedCliType {
  readonly yargsType: CliYargsType;
  readonly itemYargsType: 'string' | 'number' | 'boolean';
  readonly numberFormat: NumberFormat | undefined;
  readonly scalarKind: ScalarType['scalar'] | undefined;
  readonly isJsonValue: boolean;
  readonly typeDisplay: string;
  readonly choices: ReadonlyArray<string>;
  readonly rawEnumValues: ReadonlyArray<string | number | boolean>;
}
export interface ParsedToken {
  readonly value: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  readonly quotedStart: boolean;
}
interface TokenizeResult {
  readonly tokens: ReadonlyArray<ParsedToken>;
  readonly unclosedQuote: "'" | '"' | null;
}

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['errors', 'messages', 'success', 'result_info']);

const INTEGER_FORMATS: ReadonlySet<NumberFormat> = new Set([
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
]);

function cliFirstLine(s: string): string {
  const first = s.split('\n')[0] ?? '';
  return first.trim().replace(/\s+/g, ' ');
}

function describeCliType(ty: Type, depth: number): DescribedCliType {
  if (depth > 4) {
    return {
      yargsType: 'string',
      itemYargsType: 'string',
      numberFormat: undefined,
      scalarKind: 'string',
      isJsonValue: false,
      typeDisplay: 'string',
      choices: [],
      rawEnumValues: [],
    };
  }
  switch (ty.kind) {
    case 'scalar': {
      if (ty.scalar === 'boolean') {
        return {
          yargsType: 'boolean',
          itemYargsType: 'boolean',
          numberFormat: undefined,
          scalarKind: 'boolean',
          isJsonValue: false,
          typeDisplay: 'boolean',
          choices: [],
          rawEnumValues: [],
        };
      }
      if (ty.scalar === 'number') {
        return {
          yargsType: 'number',
          itemYargsType: 'number',
          numberFormat: ty.number,
          scalarKind: 'number',
          isJsonValue: false,
          typeDisplay: 'number',
          choices: [],
          rawEnumValues: [],
        };
      }
      return {
        yargsType: 'string',
        itemYargsType: 'string',
        numberFormat: undefined,
        scalarKind: ty.scalar,
        isJsonValue: false,
        typeDisplay: 'string',
        choices: [],
        rawEnumValues: [],
      };
    }
    case 'enum': {
      const choices = ty.values.map((v) => String(v));
      const disp = choices.length === 0 ? 'string' : choices.slice(0, 6).join(' | ');
      return {
        yargsType: 'string',
        itemYargsType: 'string',
        numberFormat: undefined,
        scalarKind: undefined,
        isJsonValue: false,
        typeDisplay: disp,
        choices,
        rawEnumValues: ty.values,
      };
    }
    case 'array': {
      const inner = describeCliType(ty.elem, depth + 1);
      return {
        yargsType: 'array',
        itemYargsType: inner.itemYargsType,
        numberFormat: inner.numberFormat,
        scalarKind: inner.scalarKind,
        isJsonValue: inner.isJsonValue,
        typeDisplay: `${inner.typeDisplay}[]`,
        choices: inner.choices,
        rawEnumValues: inner.rawEnumValues,
      };
    }
    case 'model':
      return describeCliType(ty.model.type, depth + 1);
    case 'object':
      return {
        yargsType: 'string',
        itemYargsType: 'string',
        numberFormat: undefined,
        scalarKind: undefined,
        isJsonValue: true,
        typeDisplay: 'json',
        choices: [],
        rawEnumValues: [],
      };
    case 'intersection': {
      const memberDescs = ty.members
        .filter((m) => !(m.kind === 'scalar' && m.scalar === 'null'))
        .map((m) => describeCliType(m, depth + 1));
      if (memberDescs.length === 0 || memberDescs.some((d) => d.isJsonValue)) {
        return {
          yargsType: 'string',
          itemYargsType: 'string',
          numberFormat: undefined,
          scalarKind: undefined,
          isJsonValue: true,
          typeDisplay: 'json',
          choices: [],
          rawEnumValues: [],
        };
      }
      const withChoices = memberDescs.find((d) => d.choices.length > 0);
      return withChoices ?? memberDescs[0]!;
    }
    case 'union': {
      const memberDescs = ty.members
        .filter((m) => !(m.kind === 'scalar' && m.scalar === 'null'))
        .map((m) => describeCliType(m, depth + 1));
      if (memberDescs.length === 0) {
        return {
          yargsType: 'string',
          itemYargsType: 'string',
          numberFormat: undefined,
          scalarKind: undefined,
          isJsonValue: false,
          typeDisplay: 'string',
          choices: [],
          rawEnumValues: [],
        };
      }
      if (memberDescs.length === 1) {
        return memberDescs[0]!;
      }
      if (memberDescs.every((d) => d.choices.length > 0)) {
        const mergedChoices: string[] = [];
        const mergedRaw: Array<string | number | boolean> = [];
        for (const d of memberDescs) {
          for (let idx = 0; idx < d.choices.length; idx++) {
            const ch = d.choices[idx]!;
            if (!mergedChoices.includes(ch)) {
              mergedChoices.push(ch);
              if (idx < d.rawEnumValues.length) {
                mergedRaw.push(d.rawEnumValues[idx]!);
              } else {
                mergedRaw.push(ch);
              }
            }
          }
        }
        const base = memberDescs[0]!;
        const baseDisp = mergedChoices.slice(0, 6).join(' | ');
        return {
          ...base,
          typeDisplay: base.yargsType === 'array' ? `${baseDisp}[]` : baseDisp,
          choices: mergedChoices,
          rawEnumValues: mergedRaw,
        };
      }
      const freeNonJson = memberDescs.find((d) => !d.isJsonValue && d.choices.length === 0);
      if (freeNonJson) {
        return freeNonJson;
      }
      const anyNonJson = memberDescs.find((d) => !d.isJsonValue);
      if (anyNonJson) {
        return {
          ...anyNonJson,
          typeDisplay: anyNonJson.yargsType === 'array' ? `${anyNonJson.itemYargsType}[]` : anyNonJson.itemYargsType,
          choices: [],
          rawEnumValues: [],
        };
      }
      return memberDescs[0]!;
    }
  }
}

function makeArgSpec(
  field: Field,
  kebabName: string,
  origin: CliArgOrigin,
  required: boolean,
  queryExploded: boolean,
  isRootBody = false,
): CliArgSpec {
  const desc = describeCliType(field.type, 0);
  const defaultVal = field.default;
  return {
    kebabName,
    wireName: field.wireName,
    yargsType: desc.yargsType,
    itemYargsType: desc.itemYargsType,
    numberFormat: desc.numberFormat,
    scalarKind: desc.scalarKind,
    isJsonValue: desc.isJsonValue,
    typeDisplay: desc.typeDisplay,
    choices: desc.choices,
    rawEnumValues: desc.rawEnumValues,
    required,
    deprecated: field.deprecated,
    sensitive: field.sensitive,
    queryExploded,
    hasDefault: defaultVal !== undefined,
    defaultValue: defaultVal,
    description: cliFirstLine(field.description),
    origin,
    isRootBody,
  };
}

function collectBodyCliFlags(
  ty: Type,
  depth: number,
  bodyRequired: boolean,
  seen: Set<string>,
  out: CliArgSpec[],
): void {
  if (depth > 4) {
    return;
  }
  switch (ty.kind) {
    case 'model':
      collectBodyCliFlags(ty.model.type, depth + 1, bodyRequired, seen, out);
      break;
    case 'object': {
      for (const f of ty.fields) {
        if (f.readOnly) {
          continue;
        }
        const kebab = f.name.kebab();
        if (!kebab || seen.has(kebab)) {
          continue;
        }
        seen.add(kebab);
        out.push(makeArgSpec(f, kebab, 'body', bodyRequired && f.required, false));
      }
      break;
    }
    case 'intersection': {
      for (const member of ty.members) {
        collectBodyCliFlags(member, depth + 1, bodyRequired, seen, out);
      }
      break;
    }
    case 'union': {
      const nonNullMembers = ty.members.filter((m) => !(m.kind === 'scalar' && m.scalar === 'null'));
      if (nonNullMembers.length === 0) {
        break;
      }
      const preExistingSeen = new Set(seen);
      const variantSpecs: CliArgSpec[][] = [];
      for (const member of nonNullMembers) {
        const memberSeen = new Set<string>();
        const memberOut: CliArgSpec[] = [];
        collectBodyCliFlags(member, depth + 1, true, memberSeen, memberOut);
        variantSpecs.push(memberOut);
      }
      let commonRequired: Set<string> | null = null;
      for (const specs of variantSpecs) {
        const reqSet = new Set<string>(specs.filter((s) => s.required).map((s) => s.kebabName));
        if (commonRequired === null) {
          commonRequired = reqSet;
        } else {
          const nextCommon = new Set<string>();
          for (const k of commonRequired) {
            if (reqSet.has(k)) {
              nextCommon.add(k);
            }
          }
          commonRequired = nextCommon;
        }
      }
      const requiredAcrossAll = commonRequired ?? new Set<string>();
      const emittedIndexByName = new Map<string, number>();
      for (const specs of variantSpecs) {
        for (const spec of specs) {
          if (preExistingSeen.has(spec.kebabName)) {
            continue;
          }
          const mergedRequired = bodyRequired && requiredAcrossAll.has(spec.kebabName);
          const existingIdx = emittedIndexByName.get(spec.kebabName);
          if (existingIdx === undefined) {
            seen.add(spec.kebabName);
            emittedIndexByName.set(spec.kebabName, out.length);
            out.push({ ...spec, required: mergedRequired });
          } else {
            const existing = out[existingIdx]!;
            if (existing.choices.length > 0 && spec.choices.length > 0) {
              const mergedChoices = [...existing.choices];
              const mergedRaw = [...existing.rawEnumValues];
              for (let idx = 0; idx < spec.choices.length; idx++) {
                const ch = spec.choices[idx]!;
                if (!mergedChoices.includes(ch)) {
                  mergedChoices.push(ch);
                  mergedRaw.push(idx < spec.rawEnumValues.length ? spec.rawEnumValues[idx]! : ch);
                }
              }
              const baseDisp = mergedChoices.slice(0, 6).join(' | ');
              out[existingIdx] = {
                ...existing,
                required: mergedRequired,
                choices: mergedChoices,
                rawEnumValues: mergedRaw,
                typeDisplay: existing.yargsType === 'array' ? `${baseDisp}[]` : baseDisp,
              };
            } else if (existing.choices.length > 0 || spec.choices.length > 0) {
              const widenedTypeDisplay =
                existing.yargsType === 'array' ? `${existing.itemYargsType}[]` : existing.itemYargsType;
              out[existingIdx] = {
                ...existing,
                required: mergedRequired,
                choices: [],
                rawEnumValues: [],
                typeDisplay: widenedTypeDisplay,
              };
            } else if (existing.isJsonValue && !spec.isJsonValue) {
              out[existingIdx] = {
                ...spec,
                required: mergedRequired,
              };
            }
          }
        }
      }
      break;
    }
  }
}

function collectResponseOutputFields(
  ty: Type,
  prefix: string,
  depth: number,
  visitedModels: Set<string>,
  out: CliOutputFieldSpec[],
): void {
  if (depth > 4 || out.length >= 40) {
    return;
  }
  switch (ty.kind) {
    case 'model': {
      const sname = ty.model.schemaName;
      if (visitedModels.has(`${prefix}:${sname}`)) {
        return;
      }
      visitedModels.add(`${prefix}:${sname}`);
      collectResponseOutputFields(ty.model.type, prefix, depth + 1, visitedModels, out);
      break;
    }
    case 'array': {
      const nextPrefix = prefix === '' ? '[]' : `${prefix}[]`;
      collectResponseOutputFields(ty.elem, nextPrefix, depth + 1, visitedModels, out);
      break;
    }
    case 'object': {
      for (const f of ty.fields) {
        const wire = f.wireName;
        if (ENVELOPE_KEYS.has(wire) && depth <= 1) {
          continue;
        }
        const path = prefix === '' || prefix === 'result' ? wire : `${prefix}.${wire}`;
        const unwrapped = f.type.kind === 'model' ? f.type.model.type : f.type;
        if (
          (unwrapped.kind === 'object' || unwrapped.kind === 'intersection' || unwrapped.kind === 'array') &&
          depth < 3
        ) {
          collectResponseOutputFields(f.type, path, depth + 1, visitedModels, out);
        } else {
          const desc = describeCliType(f.type, 0);
          out.push({
            path,
            typeDisplay: desc.typeDisplay,
            required: f.required,
            description: cliFirstLine(f.description),
          });
        }
        if (out.length >= 40) {
          break;
        }
      }
      break;
    }
    case 'intersection': {
      for (const member of ty.members) {
        collectResponseOutputFields(member, prefix, depth + 1, visitedModels, out);
      }
      break;
    }
    case 'union': {
      for (const member of ty.members) {
        if (!(member.kind === 'scalar' && member.scalar === 'null')) {
          collectResponseOutputFields(member, prefix, depth + 1, visitedModels, out);
          break;
        }
      }
      break;
    }
    default:
      break;
  }
}

function extractRequestObject(req: Type | undefined): ObjectType | undefined {
  if (!req) {
    return undefined;
  }
  if (req.kind === 'object') {
    return req;
  }
  if (req.kind === 'intersection') {
    for (const member of req.members) {
      if (member.kind === 'object') {
        return member;
      }
    }
  }
  return undefined;
}

function buildCommandSpec(method: Method, groupTokens: ReadonlyArray<string>, groupDir: string): CliCommandSpec {
  const subCommand = method.name.kebab();
  const summaryRaw = method.summary !== '' ? method.summary : method.description;
  const summary = cliFirstLine(summaryRaw);
  const positionals: CliArgSpec[] = [];
  const options: CliArgSpec[] = [];
  const seenFlags = new Set<string>();

  const firstBodyContent = method.body?.contents[0];
  const isJsonBodyMedia = isJsonLikeMediaType(firstBodyContent?.mediaType);
  const unwrappedBodyType =
    firstBodyContent?.type.kind === 'model' ? firstBodyContent.type.model.type : firstBodyContent?.type;
  const bodyHasStructuredFields =
    unwrappedBodyType?.kind === 'object' ||
    unwrappedBodyType?.kind === 'intersection' ||
    unwrappedBodyType?.kind === 'union';
  let deferredRootBody: Field | undefined;

  const reqObj = extractRequestObject(method.request);
  if (reqObj) {
    const hasLocatedRequestFields = reqObj.fields.some((rf) => Boolean(method.location(rf)));
    for (const f of reqObj.fields) {
      const loc = method.location(f);
      if (!loc && f.readOnly) {
        continue;
      }
      const isSyntheticRootBody =
        !loc && f.wireName === 'body' && (hasLocatedRequestFields || !isJsonBodyMedia || !bodyHasStructuredFields);
      if (isSyntheticRootBody) {
        deferredRootBody = f;
        continue;
      }
      const kebab = f.name.kebab();
      if (!kebab || seenFlags.has(kebab)) {
        continue;
      }
      seenFlags.add(kebab);
      const origin: CliArgOrigin = loc?.in === 'path' ? 'path' : loc?.in === 'query' ? 'query' : 'body';
      const isPath = origin === 'path';
      const queryExploded = loc?.in === 'query' ? loc.exploded : true;
      const isBodyRequired = method.body ? method.body.required : true;
      const required = isPath || (f.required && (origin !== 'body' || isBodyRequired));
      const spec = makeArgSpec(f, kebab, origin, required, queryExploded, false);
      if (isPath) {
        positionals.push(spec);
      } else {
        options.push(spec);
      }
    }
  }

  if (method.headers) {
    for (const f of method.headers.fields) {
      const kebab = f.name.kebab();
      if (!kebab || seenFlags.has(kebab)) {
        continue;
      }
      seenFlags.add(kebab);
      options.push(makeArgSpec(f, kebab, 'header', f.required, false));
    }
  }

  const bodyOptsBefore = options.length;
  if (firstBodyContent) {
    collectBodyCliFlags(firstBodyContent.type, 0, method.body?.required === true, seenFlags, options);
  }
  const hasNamedBodyFlags = options.length > bodyOptsBefore;
  if (deferredRootBody && !hasNamedBodyFlags) {
    const kebab = deferredRootBody.name.kebab();
    if (kebab && !seenFlags.has(kebab)) {
      seenFlags.add(kebab);
      const isBodyRequired = method.body ? method.body.required : true;
      const required = deferredRootBody.required && isBodyRequired;
      options.push(makeArgSpec(deferredRootBody, kebab, 'body', required, true, true));
    }
  }
  const outputFields: CliOutputFieldSpec[] = [];
  const visitedModels = new Set<string>();
  for (const resp of method.responses) {
    const content = resp.contents[0];
    if (content) {
      collectResponseOutputFields(content.type, '', 0, visitedModels, outputFields);
      if (outputFields.length > 0) {
        break;
      }
    }
  }

  const optionsByName = new Map<string, CliArgSpec>();
  for (const opt of options) {
    optionsByName.set(opt.kebabName, opt);
  }

  const prefix = groupTokens.length === 0 ? 'cf' : `cf ${groupTokens.join(' ')}`;
  return {
    groupTokens,
    groupDir,
    subCommand,
    fullCommand: `${prefix} ${subCommand}`,
    summary,
    httpMethod: method.httpMethod.toUpperCase(),
    pathTemplate: method.path,
    deprecated: method.deprecated,
    availability: method.availability,
    confirmation: method.confirmation,
    hasBody: firstBodyContent !== undefined,
    hasBodyRequired: method.body?.required === true,
    bodyMediaType: firstBodyContent?.mediaType,
    positionals,
    options,
    optionsByName,
    outputFields,
  };
}

class LazyGroupNode implements CliGroupNode {
  readonly kebabName: string;
  readonly groupTokens: ReadonlyArray<string>;
  readonly groupDir: string;
  readonly description: string;
  readonly children: ReadonlyArray<CliGroupNode>;
  readonly hiddenMethodNames: ReadonlySet<string>;
  private readonly group: Group;
  private cachedCommands: ReadonlyArray<CliCommandSpec> | null = null;

  constructor(group: Group) {
    this.group = group;
    this.kebabName = group.name.kebab();
    this.groupTokens = group.path.map((n) => n.kebab());
    this.groupDir = group.path.map((n) => n.snake()).join('/');
    this.description = cliFirstLine(group.description);
    this.children = group.children.map((child) => new LazyGroupNode(child));
    const hidden = new Set<string>();
    for (const m of group.methods) {
      if (m.hidden) {
        hidden.add(m.name.kebab());
      }
    }
    this.hiddenMethodNames = hidden;
  }

  getCommands(): ReadonlyArray<CliCommandSpec> {
    if (this.cachedCommands === null) {
      const cmds: CliCommandSpec[] = [];
      for (const m of this.group.methods) {
        if (!m.hidden) {
          cmds.push(buildCommandSpec(m, this.groupTokens, this.groupDir));
        }
      }
      this.cachedCommands = cmds;
    }
    return this.cachedCommands;
  }
}

export function renderCommandHelpText(cmd: CliCommandSpec): string {
  const posUsage = cmd.positionals.map((p) => `<${p.kebabName}>`).join(' ');
  const usageLine = posUsage === '' ? `$ ${cmd.fullCommand} [options]` : `$ ${cmd.fullCommand} ${posUsage} [options]`;
  const lines: string[] = [usageLine];

  if (cmd.summary !== '') {
    lines.push('');
    lines.push(cmd.summary);
  }

  lines.push('');
  const deprSuffix = cmd.deprecated ? ' [deprecated]' : '';
  lines.push(`Endpoint: ${cmd.httpMethod} ${cmd.pathTemplate}${deprSuffix}`);

  if (cmd.positionals.length > 0) {
    lines.push('');
    lines.push('Positionals:');
    for (const p of cmd.positionals) {
      const desc = p.description === '' ? '' : ` -- ${p.description}`;
      lines.push(`  <${p.kebabName}>  [${p.typeDisplay}] [required]${desc}`);
    }
  }

  lines.push('');
  lines.push('Options:');
  for (const opt of cmd.options) {
    const req = opt.required ? ' [required]' : '';
    const dflt = !opt.required && opt.hasDefault ? ` [default: ${JSON.stringify(opt.defaultValue)}]` : '';
    const desc = opt.description === '' ? '' : ` -- ${opt.description}`;
    lines.push(`  --${opt.kebabName}  [${opt.typeDisplay}]${req}${dflt}${desc}`);
  }
  if (cmd.confirmation !== undefined) {
    lines.push('  --force  [boolean] -- Bypass interactive confirmation prompt');
  }
  if (cmd.hasBody && !cmd.optionsByName.has('body')) {
    if (isJsonLikeMediaType(cmd.bodyMediaType)) {
      lines.push('  --body  [json] -- Raw JSON request body payload');
    } else {
      lines.push(`  --body  [string] -- Raw request body payload (${cmd.bodyMediaType})`);
    }
  }
  lines.push('  --json  [boolean] -- Format response as raw JSON');
  lines.push('  --jq  [string] -- Filter JSON response with a jq expression');
  lines.push('  --help  [boolean] -- Show command help');

  if (cmd.outputFields.length > 0) {
    lines.push('');
    lines.push('Output Fields (--json / --jq):');
    for (const f of cmd.outputFields) {
      const req = f.required ? ' [required]' : '';
      const desc = f.description === '' ? '' : ` -- ${f.description}`;
      lines.push(`  ${f.path}  [${f.typeDisplay}]${req}${desc}`);
    }
  }

  return lines.join('\n');
}

export function renderGroupHelpText(group: CliGroupNode): string {
  const prefix = group.groupTokens.length === 0 ? 'cf' : `cf ${group.groupTokens.join(' ')}`;
  const lines: string[] = [`$ ${prefix} <command> [options]`];
  if (group.description !== '') {
    lines.push('');
    lines.push(group.description);
  }
  const commands = group.getCommands();
  const visibleChildren = group.children.filter(groupHasAnyCommands);
  if (visibleChildren.length > 0) {
    lines.push('');
    lines.push('Service Groups:');
    for (const child of visibleChildren.slice(0, 60)) {
      const desc = child.description === '' ? '' : ` -- ${child.description}`;
      lines.push(`  ${child.kebabName}${desc}`);
    }
    if (visibleChildren.length > 60) {
      lines.push(`  ... and ${visibleChildren.length - 60} more groups`);
    }
  }
  if (commands.length > 0) {
    lines.push('');
    lines.push('Commands:');
    for (const cmd of commands) {
      const posUsage = cmd.positionals.map((p) => `<${p.kebabName}>`).join(' ');
      const sig = posUsage === '' ? cmd.subCommand : `${cmd.subCommand} ${posUsage}`;
      const desc = cmd.summary === '' ? '' : ` -- ${cmd.summary}`;
      lines.push(`  ${sig}  [${cmd.httpMethod} ${cmd.pathTemplate}]${desc}`);
    }
  }
  return lines.join('\n');
}

export function tokenizeCommandLine(input: string): TokenizeResult {
  const tokens: ParsedToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    while (i < n && /\s/.test(input[i]!)) {
      i++;
    }
    if (i >= n) {
      break;
    }
    const start = i;
    let value = '';
    let quote: "'" | '"' | null = null;

    while (i < n) {
      const ch = input[i]!;
      if (quote === null) {
        if (/\s/.test(ch)) {
          break;
        }
        if (ch === "'" || ch === '"') {
          quote = ch;
          i++;
          continue;
        }
        if (ch === '\\' && i + 1 < n) {
          value += input[i + 1]!;
          i += 2;
          continue;
        }
        value += ch;
        i++;
      } else if (quote === "'") {
        if (ch === "'") {
          quote = null;
          i++;
          continue;
        }
        value += ch;
        i++;
      } else {
        if (ch === '"') {
          quote = null;
          i++;
          continue;
        }
        if (ch === '\\' && i + 1 < n) {
          const next = input[i + 1]!;
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            value += next;
            i += 2;
            continue;
          }
        }
        value += ch;
        i++;
      }
    }
    const raw = input.slice(start, i);
    tokens.push({
      value,
      raw,
      start,
      end: i,
      quotedStart: raw.startsWith("'") || raw.startsWith('"') || raw.startsWith('\\'),
    });
    if (quote !== null) {
      return { tokens, unclosedQuote: quote };
    }
  }

  return { tokens, unclosedQuote: null };
}

function editDistance(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (Math.abs(a.length - b.length) > 4) {
    return 99;
  }
  const prev = new Uint16Array(b.length + 1);
  const curr = new Uint16Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) {
    prev[j] = j;
  }
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 99) + 1, (curr[j - 1] ?? 99) + 1, (prev[j - 1] ?? 99) + cost);
    }
    prev.set(curr);
  }
  return prev[b.length] ?? 99;
}

function suggestClosest(needle: string, candidates: ReadonlyArray<string>, maxResults = 3): string[] {
  const lower = needle.toLowerCase();
  const scored: Array<{ name: string; score: number }> = [];
  for (const cand of candidates) {
    const cl = cand.toLowerCase();
    if (cl.startsWith(lower) || lower.startsWith(cl)) {
      scored.push({ name: cand, score: 0 });
      continue;
    }
    if (cl.includes(lower)) {
      scored.push({ name: cand, score: 1 });
      continue;
    }
    const dist = editDistance(lower, cl);
    if (dist <= 3) {
      scored.push({ name: cand, score: 2 + dist });
    }
  }
  scored.sort((x, y) => x.score - y.score || x.name.localeCompare(y.name));
  return scored.slice(0, maxResults).map((s) => s.name);
}

function groupHasAnyCommands(group: CliGroupNode): boolean {
  if (group.getCommands().length > 0) {
    return true;
  }
  for (const child of group.children) {
    if (groupHasAnyCommands(child)) {
      return true;
    }
  }
  return false;
}

function coerceSingleValue(raw: string, spec: CliArgSpec, label: string, errors: string[]): unknown {
  if (spec.choices.length > 0) {
    if (!spec.choices.includes(raw)) {
      errors.push(
        `Invalid value ${JSON.stringify(raw)} for ${label} (choices: ${spec.choices.map((c) => JSON.stringify(c)).join(', ')})`,
      );
      return raw;
    }
    const idx = spec.choices.indexOf(raw);
    return idx >= 0 && idx < spec.rawEnumValues.length ? spec.rawEnumValues[idx] : raw;
  }

  if (spec.isJsonValue) {
    try {
      return JSON.parse(raw) as unknown;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Invalid JSON for ${label}: ${msg}`);
      return raw;
    }
  }

  if (spec.itemYargsType === 'boolean') {
    if (raw === 'true') {
      return true;
    }
    if (raw === 'false') {
      return false;
    }
    errors.push(`Expected boolean ("true" or "false") for ${label}, got ${JSON.stringify(raw)}`);
    return raw;
  }

  if (spec.itemYargsType === 'number') {
    const trimmed = raw.trim();
    const num = trimmed === '' ? Number.NaN : Number(trimmed);
    if (Number.isNaN(num) || !Number.isFinite(num)) {
      errors.push(`Expected number for ${label}, got ${JSON.stringify(raw)}`);
      return raw;
    }
    if (spec.numberFormat && INTEGER_FORMATS.has(spec.numberFormat) && !Number.isInteger(num)) {
      errors.push(`Expected integer (${spec.numberFormat}) for ${label}, got ${JSON.stringify(raw)}`);
    }
    return num;
  }

  return raw;
}

function shellSingleQuote(val: string): string {
  if (val.length > 0 && !val.startsWith('-') && /^[A-Za-z0-9_./:@%+=,-]+$/.test(val)) {
    return val;
  }
  return `'${val.replace(/'/g, "'\\''")}'`;
}

export function sampleValueForArg(spec: CliArgSpec): string {
  if (spec.choices.length > 0) {
    return spec.choices[0]!;
  }
  if (spec.isJsonValue) {
    return spec.yargsType === 'array' ? '{}' : '{}';
  }
  if (spec.itemYargsType === 'boolean') {
    return 'true';
  }
  if (spec.itemYargsType === 'number') {
    return '1';
  }
  const key = `${spec.kebabName}:${spec.wireName}`.toLowerCase();
  if (key.includes('account-id') || key.includes('account_id')) {
    return 'acc_0123456789abcdef';
  }
  if (key.includes('zone-id') || key.includes('zone_id')) {
    return 'zone_0123456789abcdef';
  }
  if (spec.scalarKind === 'uuid') {
    return '00000000-0000-4000-8000-000000000001';
  }
  if (spec.scalarKind === 'date-time') {
    return '2026-01-01T00:00:00Z';
  }
  if (spec.scalarKind === 'date') {
    return '2026-01-01';
  }
  if (key.includes('email')) {
    return 'user@example.com';
  }
  if (key.includes('url') || key.includes('uri')) {
    return 'https://example.com';
  }
  if (key.includes('ip')) {
    return '192.0.2.1';
  }
  if (spec.kebabName === 'id' || spec.kebabName.endsWith('-id')) {
    const stem = spec.kebabName.replace(/-id$/, '').replace(/-/g, '_') || 'item';
    return `${stem}_0123456789`;
  }
  return 'example';
}

export function buildSampleCommandString(cmd: CliCommandSpec): string {
  const parts: string[] = [cmd.fullCommand];
  for (const pos of cmd.positionals) {
    parts.push(shellSingleQuote(sampleValueForArg(pos)));
  }
  for (const opt of cmd.options) {
    if (!opt.required) {
      continue;
    }
    const val = sampleValueForArg(opt);
    if (opt.yargsType === 'boolean') {
      parts.push(`--${opt.kebabName}`);
    } else {
      parts.push(`--${opt.kebabName}`, shellSingleQuote(val));
    }
  }
  return parts.join(' ');
}

function looksLikeNegativeNumberToken(tok: string, isNumberOption: boolean): boolean {
  return isNumberOption && /^-\d+(\.\d+)?$/.test(tok);
}

function stripLeadingCfPrefix(tokens: ReadonlyArray<ParsedToken>): ReadonlyArray<ParsedToken> {
  let idx = 0;
  if (tokens[idx]?.value === '$') {
    idx++;
  }
  if (tokens[idx]?.value === 'cf') {
    idx++;
  }
  return tokens.slice(idx);
}

export class CliSandboxService {
  private arenaId: bigint | null = null;
  private rootNode: CliGroupNode | null = null;
  private baseUrl = 'https://api.cloudflare.com/client/v4';
  private groupByDir = new Map<string, CliGroupNode>();
  private commandText = '';
  private lastAutoStarter = '';
  private lastAutoGroupKey = '';
  private history: string[] = [];
  private historyCursor = -1;
  private draftBeforeHistory = '';

  hasModel(): boolean {
    return this.rootNode !== null;
  }

  clearModel(): void {
    this.arenaId = null;
    this.rootNode = null;
    this.groupByDir.clear();
  }

  updateFromArena(view: ZeroCopyArenaView): boolean {
    if (this.arenaId === view.arenaId && this.rootNode !== null) {
      return true;
    }
    const hostForge = view.toHostForge();
    if (hostForge.groupOrder.length === 0) {
      return this.rootNode !== null;
    }
    const forge: Forge = forgeOf(hostForge);
    const rootGroup = forge.groups[0];
    if (!rootGroup) {
      return this.rootNode !== null;
    }
    this.arenaId = view.arenaId;
    this.baseUrl = (forge.baseUrl || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
    this.rootNode = new LazyGroupNode(rootGroup);
    this.groupByDir.clear();
    const indexNode = (node: CliGroupNode): void => {
      this.groupByDir.set(node.groupDir, node);
      for (const child of node.children) {
        indexNode(child);
      }
    };
    indexNode(this.rootNode);
    return true;
  }

  getCommandText(): string {
    return this.commandText;
  }

  setCommandText(cmd: string): void {
    this.commandText = cmd;
    if (cmd === '') {
      this.lastAutoStarter = '';
      this.lastAutoGroupKey = '';
    }
    this.historyCursor = -1;
  }

  recordHistory(cmd: string): void {
    const trimmed = cmd.trim();
    if (trimmed === '') {
      return;
    }
    if (this.history[this.history.length - 1] !== trimmed) {
      this.history.push(trimmed);
      if (this.history.length > 50) {
        this.history.shift();
      }
    }
    this.historyCursor = -1;
  }

  navigateHistory(direction: -1 | 1, currentInput: string): string | null {
    if (this.history.length === 0) {
      return null;
    }
    if (direction === -1) {
      if (this.historyCursor === -1) {
        this.draftBeforeHistory = currentInput;
        this.historyCursor = this.history.length - 1;
      } else if (this.historyCursor > 0) {
        this.historyCursor--;
      }
      const entry = this.history[this.historyCursor];
      if (entry !== undefined) {
        this.commandText = entry;
        return entry;
      }
      return null;
    }
    if (this.historyCursor === -1) {
      return null;
    }
    if (this.historyCursor < this.history.length - 1) {
      this.historyCursor++;
      const entry = this.history[this.historyCursor]!;
      this.commandText = entry;
      return entry;
    }
    this.historyCursor = -1;
    this.commandText = this.draftBeforeHistory;
    return this.draftBeforeHistory;
  }

  resolveGroupForFile(
    selectedFilePath: string | null,
    targetHint: string,
    patchedApiPaths?: ReadonlySet<string>,
    changedFiles?: ReadonlySet<string>,
  ): CliGroupNode | null {
    if (!this.rootNode) {
      return null;
    }
    if (selectedFilePath) {
      const clean = selectedFilePath.replace(/^\/?(?:src\/)?/, '');
      const slashIdx = clean.lastIndexOf('/');
      const dir = slashIdx > 0 ? clean.slice(0, slashIdx) : '';
      const matched = this.groupByDir.get(dir);
      if (matched && (dir !== '' || matched.getCommands().length > 0)) {
        return matched;
      }
    }
    if (targetHint.startsWith('/')) {
      const found = this.findGroupByPathHint(this.rootNode, targetHint);
      if (found) {
        return found;
      }
    }
    if (patchedApiPaths && patchedApiPaths.size > 0) {
      for (const apiPath of patchedApiPaths) {
        const found = this.findGroupByPathHint(this.rootNode, apiPath);
        if (found) {
          return found;
        }
      }
    }
    if (changedFiles && changedFiles.size > 0) {
      for (const changedPath of changedFiles) {
        if (changedPath === 'src/root/cli.ts' || changedPath === 'src/index.ts') {
          continue;
        }
        const clean = changedPath.replace(/^\/?(?:src\/)?/, '');
        const slashIdx = clean.lastIndexOf('/');
        const dir = slashIdx > 0 ? clean.slice(0, slashIdx) : '';
        const matched = this.groupByDir.get(dir);
        if (matched && (dir !== '' || matched.getCommands().length > 0)) {
          return matched;
        }
      }
    }
    for (const child of this.rootNode.children) {
      if (groupHasAnyCommands(child)) {
        return child;
      }
    }
    return this.rootNode;
  }

  private findGroupByPathHint(node: CliGroupNode, pathHint: string): CliGroupNode | null {
    for (const cmd of node.getCommands()) {
      if (cmd.pathTemplate === pathHint || pathHint.startsWith(`${cmd.pathTemplate}/`)) {
        return node;
      }
    }
    for (const child of node.children) {
      const hit = this.findGroupByPathHint(child, pathHint);
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  private collectCommandsInSubtree(group: CliGroupNode, maxCount = 64): ReadonlyArray<CliCommandSpec> {
    const direct = group.getCommands();
    if (direct.length > 0 && group.children.length === 0) {
      return direct.slice(0, maxCount);
    }
    const collected: CliCommandSpec[] = [...direct];
    const gather = (node: CliGroupNode): void => {
      if (collected.length >= maxCount) {
        return;
      }
      for (const cmd of node.getCommands()) {
        collected.push(cmd);
        if (collected.length >= maxCount) {
          return;
        }
      }
      for (const child of node.children) {
        gather(child);
        if (collected.length >= maxCount) {
          return;
        }
      }
    };
    for (const child of group.children) {
      gather(child);
    }
    return collected;
  }

  getQuickCommandsForContext(
    selectedFilePath: string | null,
    targetHint: string,
    patchedApiPaths?: ReadonlySet<string>,
    changedFiles?: ReadonlySet<string>,
  ): ReadonlyArray<CliCommandSpec> {
    const group = this.resolveGroupForFile(selectedFilePath, targetHint, patchedApiPaths, changedFiles);
    if (!group) {
      return [];
    }
    const direct = group.getCommands();
    const pool = direct.length > 0 ? direct : this.collectCommandsInSubtree(group, 64);
    if (pool.length <= 8 && (!patchedApiPaths || patchedApiPaths.size === 0) && !targetHint.startsWith('/')) {
      return pool;
    }
    const prioritized: CliCommandSpec[] = [];
    const seen = new Set<string>();
    const pushUnique = (cmd: CliCommandSpec): void => {
      if (!seen.has(cmd.fullCommand) && prioritized.length < 8) {
        seen.add(cmd.fullCommand);
        prioritized.push(cmd);
      }
    };
    if (targetHint.startsWith('/')) {
      for (const cmd of pool) {
        if (cmd.pathTemplate === targetHint) {
          pushUnique(cmd);
        }
      }
    }
    if (patchedApiPaths && patchedApiPaths.size > 0) {
      for (const cmd of pool) {
        if (patchedApiPaths.has(cmd.pathTemplate)) {
          pushUnique(cmd);
        }
      }
    }
    for (const cmd of pool) {
      pushUnique(cmd);
      if (prioritized.length >= 8) {
        break;
      }
    }
    return prioritized;
  }

  buildStarterCommand(
    selectedFilePath: string | null,
    targetHint: string,
    changedFilePaths: ReadonlySet<string>,
    patchedApiPaths?: ReadonlySet<string>,
  ): string {
    if (!this.rootNode) {
      return 'cf --help';
    }
    const group = this.resolveGroupForFile(selectedFilePath, targetHint, patchedApiPaths, changedFilePaths);
    if (!group) {
      return 'cf --help';
    }
    const direct = group.getCommands();
    const allGroupCommands = direct.length > 0 ? direct : this.collectCommandsInSubtree(group, 128);
    if (allGroupCommands.length === 0) {
      return group.groupTokens.length === 0 ? 'cf --help' : `cf ${group.groupTokens.join(' ')} --help`;
    }

    if (targetHint.startsWith('/')) {
      const exact = allGroupCommands.find((c) => c.pathTemplate === targetHint);
      if (exact) {
        return buildSampleCommandString(exact);
      }
    }

    if (patchedApiPaths && patchedApiPaths.size > 0) {
      const patchedCmd = allGroupCommands.find((c) => patchedApiPaths.has(c.pathTemplate));
      if (patchedCmd) {
        return buildSampleCommandString(patchedCmd);
      }
    }

    if (changedFilePaths.size > 0) {
      const inChangedFile = allGroupCommands.find((c) => {
        const cliPath = c.groupDir === '' ? 'src/cli.ts' : `src/${c.groupDir}/cli.ts`;
        return changedFilePaths.has(cliPath);
      });
      if (inChangedFile && allGroupCommands.length === 1) {
        return buildSampleCommandString(inChangedFile);
      }
    }

    const preferredGet =
      allGroupCommands.find((c) => c.httpMethod === 'GET' && c.subCommand === 'list') ??
      allGroupCommands.find((c) => c.httpMethod === 'GET') ??
      allGroupCommands[0]!;
    return buildSampleCommandString(preferredGet);
  }

  syncStarterForSelection(
    selectedFilePath: string | null,
    targetHint: string,
    changedFilePaths: ReadonlySet<string>,
    patchedApiPaths?: ReadonlySet<string>,
    forceReset = false,
  ): string {
    const group = this.resolveGroupForFile(selectedFilePath, targetHint, patchedApiPaths, changedFilePaths);
    const patchSig = patchedApiPaths && patchedApiPaths.size > 0 ? [...patchedApiPaths].sort().join(',') : '';
    const groupKey = `${group ? group.groupDir : ''}|${targetHint}|${patchSig}`;
    if (!forceReset && this.commandText.trim() !== '') {
      // Preserve user-edited or shared (`#s=`) commands; only auto-switch when
      // the prompt still holds the previous auto-generated starter command.
      if (this.commandText !== this.lastAutoStarter || this.lastAutoGroupKey === groupKey) {
        return this.commandText;
      }
    }
    this.lastAutoGroupKey = groupKey;
    const starter = this.buildStarterCommand(selectedFilePath, targetHint, changedFilePaths, patchedApiPaths);
    this.commandText = starter;
    this.lastAutoStarter = starter;
    return starter;
  }

  evaluate(rawInput: string): CliEvalResult {
    if (!this.rootNode) {
      return {
        kind: 'empty',
        message: 'No linked OpenAPI specification -- fix syntax errors on the left to try cf CLI commands.',
      };
    }

    const { tokens: allTokens, unclosedQuote } = tokenizeCommandLine(rawInput);
    const tokens = stripLeadingCfPrefix(allTokens);

    let currentGroup: CliGroupNode = this.rootNode;
    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok.value.startsWith('-')) {
        break;
      }
      const child = currentGroup.children.find((c) => c.kebabName === tok.value && groupHasAnyCommands(c));
      if (!child) {
        break;
      }
      currentGroup = child;
      idx++;
    }

    let matchedCommand: CliCommandSpec | null = null;
    if (idx < tokens.length && !tokens[idx]!.value.startsWith('-')) {
      const candidate = tokens[idx]!.value;
      const cmd = currentGroup.getCommands().find((c) => c.subCommand === candidate);
      if (cmd) {
        matchedCommand = cmd;
        idx++;
      } else {
        const isHidden = currentGroup.hiddenMethodNames.has(candidate);
        const validNames = [
          ...currentGroup.children.filter(groupHasAnyCommands).map((c) => c.kebabName),
          ...currentGroup.getCommands().map((c) => c.subCommand),
        ];
        const suggestions = suggestClosest(candidate, validNames);
        const prefix = currentGroup.groupTokens.length === 0 ? 'cf' : `cf ${currentGroup.groupTokens.join(' ')}`;
        const hiddenNote = isHidden
          ? ` (method "${candidate}" exists on the OpenAPI spec, but is omitted from CLI listings by "x-forge-hidden": true)`
          : '';
        const didYouMean =
          suggestions.length > 0 ? ` Did you mean: ${suggestions.map((s) => `"${prefix} ${s}"`).join(', ')}?` : '';
        return {
          kind: 'unknown-command',
          group: currentGroup,
          unknownToken: candidate,
          isHiddenByExtension: isHidden,
          suggestions: suggestions.map((s) => `${prefix} ${s}`),
          message: `Unknown command "${prefix} ${candidate}"${hiddenNote}.${didYouMean}`,
        };
      }
    }

    const argTokens = tokens.slice(idx);
    let hasHelp = false;
    for (const t of argTokens) {
      if (!t.quotedStart && t.value === '--') {
        break;
      }
      if (!t.quotedStart && (t.value === '--help' || t.value === '-h')) {
        hasHelp = true;
        break;
      }
    }
    if (!matchedCommand) {
      return {
        kind: 'group-help',
        group: currentGroup,
        helpText: renderGroupHelpText(currentGroup),
        explicitHelp: hasHelp,
      };
    }

    if (hasHelp) {
      return {
        kind: 'command-help',
        command: matchedCommand,
        helpText: renderCommandHelpText(matchedCommand),
      };
    }

    return this.evaluateMatchedCommand(matchedCommand, argTokens, unclosedQuote);
  }

  private evaluateMatchedCommand(
    command: CliCommandSpec,
    argTokens: ReadonlyArray<ParsedToken>,
    unclosedQuote: "'" | '"' | null,
  ): CliEvalResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (unclosedQuote !== null) {
      errors.push(`Unclosed ${unclosedQuote === '"' ? 'double' : 'single'} quote in command line.`);
    }
    if (command.deprecated) {
      warnings.push(`Endpoint ${command.httpMethod} ${command.pathTemplate} is marked deprecated.`);
    }

    const positionalValues: string[] = [];
    const optionValues = new Map<string, unknown>();
    let forceFlag = false;
    let jsonFlag = false;
    let jqExpr: string | null = null;
    let rawBodyOverride: unknown = undefined;
    let hasRawBodyOverride = false;
    let endOfOptions = false;

    const allKnownFlags = [
      ...command.options.map((o) => o.kebabName),
      'force',
      'json',
      'jq',
      'help',
      ...(command.hasBody && !command.optionsByName.has('body') ? ['body'] : []),
    ];

    let i = 0;
    while (i < argTokens.length) {
      const tokObj = argTokens[i]!;
      const tok = tokObj.value;
      if (endOfOptions || tokObj.quotedStart) {
        positionalValues.push(tok);
        i++;
        continue;
      }
      if (tok === '--') {
        endOfOptions = true;
        i++;
        continue;
      }

      if (tok === '-f') {
        forceFlag = true;
        i++;
        continue;
      }
      if (tok === '-d' && command.hasBody) {
        const next = argTokens[i + 1];
        if (
          !next ||
          (!next.quotedStart && next.value.startsWith('-') && !looksLikeNegativeNumberToken(next.value, true))
        ) {
          errors.push(
            isJsonLikeMediaType(command.bodyMediaType)
              ? 'Missing JSON value for -d / --body.'
              : 'Missing value for -d / --body.',
          );
          i++;
          continue;
        }
        if (isJsonLikeMediaType(command.bodyMediaType)) {
          try {
            rawBodyOverride = JSON.parse(next.value) as unknown;
            hasRawBodyOverride = true;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`Invalid JSON for -d / --body: ${msg}`);
          }
        } else {
          rawBodyOverride = next.value;
          hasRawBodyOverride = true;
        }
        i += 2;
        continue;
      }
      if (tok.startsWith('--')) {
        const eqIdx = tok.indexOf('=');
        const rawFlagName = eqIdx >= 0 ? tok.slice(2, eqIdx) : tok.slice(2);
        const inlineValue = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;

        if (rawFlagName === 'force') {
          if (inlineValue !== undefined) {
            if (inlineValue === 'true' || inlineValue === 'false') {
              forceFlag = inlineValue === 'true';
            } else {
              errors.push(`Expected boolean ("true" or "false") for --force, got ${JSON.stringify(inlineValue)}`);
            }
            i++;
          } else if (argTokens[i + 1]?.value === 'true' || argTokens[i + 1]?.value === 'false') {
            forceFlag = argTokens[i + 1]!.value === 'true';
            i += 2;
          } else {
            forceFlag = true;
            i++;
          }
          continue;
        }
        if (rawFlagName === 'no-force') {
          if (inlineValue !== undefined) {
            errors.push(`Option "--no-force" does not take a value (got ${JSON.stringify(inlineValue)}).`);
          } else {
            forceFlag = false;
          }
          i++;
          continue;
        }
        if (rawFlagName === 'json') {
          if (inlineValue !== undefined) {
            if (inlineValue === 'true' || inlineValue === 'false') {
              jsonFlag = inlineValue === 'true';
            } else {
              errors.push(`Expected boolean ("true" or "false") for --json, got ${JSON.stringify(inlineValue)}`);
            }
            i++;
          } else if (argTokens[i + 1]?.value === 'true' || argTokens[i + 1]?.value === 'false') {
            jsonFlag = argTokens[i + 1]!.value === 'true';
            i += 2;
          } else {
            jsonFlag = true;
            i++;
          }
          continue;
        }
        if (rawFlagName === 'no-json') {
          if (inlineValue !== undefined) {
            errors.push(`Option "--no-json" does not take a value (got ${JSON.stringify(inlineValue)}).`);
          } else {
            jsonFlag = false;
          }
          i++;
          continue;
        }
        if (rawFlagName === 'jq') {
          const nextTok = inlineValue === undefined ? argTokens[i + 1] : undefined;
          const val =
            inlineValue !== undefined
              ? inlineValue
              : nextTok && (nextTok.quotedStart || !nextTok.value.startsWith('-'))
                ? nextTok.value
                : undefined;
          if (val === undefined) {
            errors.push('Missing jq filter expression for --jq.');
            i++;
          } else {
            jqExpr = val;
            jsonFlag = true;
            i += inlineValue !== undefined ? 1 : 2;
          }
          continue;
        }
        if (rawFlagName === 'body' && command.hasBody && !command.optionsByName.has('body')) {
          const nextTok = inlineValue === undefined ? argTokens[i + 1] : undefined;
          const val =
            inlineValue !== undefined
              ? inlineValue
              : nextTok &&
                  (nextTok.quotedStart ||
                    !nextTok.value.startsWith('-') ||
                    looksLikeNegativeNumberToken(nextTok.value, true))
                ? nextTok.value
                : undefined;
          if (val === undefined) {
            errors.push(
              isJsonLikeMediaType(command.bodyMediaType)
                ? 'Missing JSON value for --body.'
                : 'Missing value for --body.',
            );
            i++;
          } else {
            if (isJsonLikeMediaType(command.bodyMediaType)) {
              try {
                rawBodyOverride = JSON.parse(val) as unknown;
                hasRawBodyOverride = true;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                errors.push(`Invalid JSON for --body: ${msg}`);
              }
            } else {
              rawBodyOverride = val;
              hasRawBodyOverride = true;
            }
            i += inlineValue !== undefined ? 1 : 2;
          }
          continue;
        }

        let spec = command.optionsByName.get(rawFlagName);
        if (!spec && rawFlagName.startsWith('no-')) {
          const positiveName = rawFlagName.slice(3);
          const boolSpec = command.optionsByName.get(positiveName);
          if (boolSpec && boolSpec.yargsType === 'boolean') {
            if (inlineValue !== undefined) {
              errors.push(`Option "--${rawFlagName}" does not take a value (got ${JSON.stringify(inlineValue)}).`);
            } else {
              optionValues.set(boolSpec.kebabName, false);
            }
            i++;
            continue;
          }
        }
        if (!spec) {
          const suggestions = suggestClosest(rawFlagName, allKnownFlags);
          const hint =
            suggestions.length > 0 ? ` (did you mean ${suggestions.map((s) => `--${s}`).join(' or ')}?)` : '';
          errors.push(`Unknown option "--${rawFlagName}"${hint}`);
          i++;
          continue;
        }

        if (spec.deprecated) {
          warnings.push(`Option "--${spec.kebabName}" is marked deprecated.`);
        }

        const label = `--${spec.kebabName}`;
        if (spec.yargsType === 'boolean') {
          if (inlineValue !== undefined) {
            optionValues.set(spec.kebabName, coerceSingleValue(inlineValue, spec, label, errors));
            i++;
          } else if (argTokens[i + 1]?.value === 'true' || argTokens[i + 1]?.value === 'false') {
            optionValues.set(spec.kebabName, argTokens[i + 1]!.value === 'true');
            i += 2;
          } else {
            optionValues.set(spec.kebabName, true);
            i++;
          }
          continue;
        }

        if (spec.yargsType === 'array') {
          const existing = (optionValues.get(spec.kebabName) as unknown[] | undefined) ?? [];
          const pushArrayToken = (rawVal: string): void => {
            const coerced = coerceSingleValue(rawVal, spec, label, errors);
            if (spec.isJsonValue && Array.isArray(coerced) && !spec.typeDisplay.endsWith('[][]')) {
              existing.push(...(coerced as unknown[]));
            } else {
              existing.push(coerced);
            }
          };
          if (inlineValue !== undefined) {
            pushArrayToken(inlineValue);
            optionValues.set(spec.kebabName, existing);
            i++;
            continue;
          }
          let consumed = 0;
          let j = i + 1;
          while (j < argTokens.length) {
            const nextTok = argTokens[j]!;
            const nextVal = nextTok.value;
            if (
              !nextTok.quotedStart &&
              nextVal.startsWith('-') &&
              !looksLikeNegativeNumberToken(nextVal, spec.itemYargsType === 'number')
            ) {
              break;
            }
            pushArrayToken(nextVal);
            consumed++;
            j++;
          }
          if (consumed === 0) {
            errors.push(`Missing value(s) for array option ${label} [${spec.typeDisplay}].`);
            i++;
          } else {
            optionValues.set(spec.kebabName, existing);
            i = j;
          }
          continue;
        }

        if (inlineValue !== undefined) {
          optionValues.set(spec.kebabName, coerceSingleValue(inlineValue, spec, label, errors));
          i++;
          continue;
        }

        const nextTok = argTokens[i + 1];
        if (
          !nextTok ||
          (!nextTok.quotedStart &&
            nextTok.value.startsWith('-') &&
            !looksLikeNegativeNumberToken(nextTok.value, spec.itemYargsType === 'number'))
        ) {
          errors.push(`Missing value for option ${label} [${spec.typeDisplay}].`);
          i++;
          continue;
        }
        optionValues.set(spec.kebabName, coerceSingleValue(nextTok.value, spec, label, errors));
        i += 2;
        continue;
      }

      if (tok.startsWith('-') && tok.length > 1 && !/^-\d+(\.\d+)?$/.test(tok)) {
        errors.push(`Unknown short flag "${tok}" (use "--help" to list supported flags).`);
        i++;
        continue;
      }

      positionalValues.push(tok);
      i++;
    }

    const boundPositionals: Array<{ spec: CliArgSpec; value: string | undefined }> = [];
    for (let pIdx = 0; pIdx < command.positionals.length; pIdx++) {
      const spec = command.positionals[pIdx]!;
      const rawPos = positionalValues[pIdx];
      if (rawPos === undefined || rawPos === '') {
        errors.push(`Missing required positional <${spec.kebabName}> [${spec.typeDisplay}].`);
        boundPositionals.push({ spec, value: undefined });
      } else {
        coerceSingleValue(rawPos, spec, `<${spec.kebabName}>`, errors);
        boundPositionals.push({ spec, value: rawPos });
      }
    }

    if (positionalValues.length > command.positionals.length) {
      const extras = positionalValues.slice(command.positionals.length);
      errors.push(
        `Unexpected extra positional argument(s): ${extras.map((e) => JSON.stringify(e)).join(', ')} (expected ${command.positionals.length}).`,
      );
    }

    for (const opt of command.options) {
      if (opt.required && !optionValues.has(opt.kebabName) && !(opt.origin === 'body' && hasRawBodyOverride)) {
        errors.push(`Missing required option --${opt.kebabName} [${opt.typeDisplay}].`);
      }
    }

    const boundOptions: Array<{ spec: CliArgSpec; value: unknown }> = [];
    for (const opt of command.options) {
      if (optionValues.has(opt.kebabName)) {
        boundOptions.push({ spec: opt, value: optionValues.get(opt.kebabName) });
      }
    }

    let resolvedPath = command.pathTemplate;
    let hasUnresolvedPathParams = false;
    for (const { spec, value } of boundPositionals) {
      const token = `{${spec.wireName}}`;
      if (value !== undefined) {
        resolvedPath = resolvedPath.replace(token, encodeURIComponent(value));
      } else {
        hasUnresolvedPathParams = true;
      }
    }
    if (/\{[^}]+\}/.test(resolvedPath)) {
      hasUnresolvedPathParams = true;
    }

    const queryPairs: Array<[string, string]> = [];
    const headers: Array<{ name: string; value: string; sensitive: boolean }> = [
      { name: 'Authorization', value: 'Bearer $CLOUDFLARE_API_TOKEN', sensitive: true },
    ];
    const bodyObj: Record<string, unknown> = {};
    let hasBodyFields = false;

    const formatScalarOrJson = (v: unknown): string =>
      typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);

    for (const { spec, value } of boundOptions) {
      if (spec.origin === 'query') {
        if (spec.sensitive) {
          queryPairs.push([spec.wireName, '<redacted>']);
        } else if (Array.isArray(value)) {
          if (spec.queryExploded) {
            for (const item of value) {
              queryPairs.push([spec.wireName, formatScalarOrJson(item)]);
            }
          } else {
            queryPairs.push([spec.wireName, value.map((v) => formatScalarOrJson(v)).join(',')]);
          }
        } else {
          queryPairs.push([spec.wireName, formatScalarOrJson(value)]);
        }
      } else if (spec.origin === 'header') {
        headers.push({
          name: spec.wireName,
          value: spec.sensitive
            ? '<redacted>'
            : Array.isArray(value)
              ? value.map((v) => formatScalarOrJson(v)).join(',')
              : formatScalarOrJson(value),
          sensitive: spec.sensitive,
        });
      } else if (spec.origin === 'body') {
        if (spec.isRootBody) {
          let resolvedRootVal: unknown = spec.sensitive ? '<redacted>' : value;
          if (
            !spec.sensitive &&
            spec.yargsType === 'array' &&
            !spec.isJsonValue &&
            Array.isArray(value) &&
            value.length === 1 &&
            typeof value[0] === 'string' &&
            value[0].trim().startsWith('[')
          ) {
            try {
              const parsedArr = JSON.parse(value[0]) as unknown;
              if (Array.isArray(parsedArr)) {
                resolvedRootVal = parsedArr;
              }
            } catch {
              // Keep literal single-element array when not valid JSON array syntax.
            }
          }
          rawBodyOverride = resolvedRootVal;
          hasRawBodyOverride = true;
        } else {
          bodyObj[spec.wireName] = spec.sensitive ? '<redacted>' : value;
          hasBodyFields = true;
        }
      }
    }

    const sensitiveBodyWireNames = new Set(
      command.options
        .filter((opt) => opt.origin === 'body' && !opt.isRootBody && opt.sensitive)
        .map((opt) => opt.wireName),
    );
    let sanitizedRawBody: unknown = rawBodyOverride;
    if (
      hasRawBodyOverride &&
      sensitiveBodyWireNames.size > 0 &&
      typeof rawBodyOverride === 'object' &&
      rawBodyOverride !== null &&
      !Array.isArray(rawBodyOverride)
    ) {
      const copy: Record<string, unknown> = { ...(rawBodyOverride as Record<string, unknown>) };
      for (const wireName of sensitiveBodyWireNames) {
        if (Object.prototype.hasOwnProperty.call(copy, wireName)) {
          copy[wireName] = '<redacted>';
        }
      }
      sanitizedRawBody = copy;
    }

    const jsonMedia = isJsonLikeMediaType(command.bodyMediaType);
    let bodyJson: string | null = null;
    if (hasRawBodyOverride) {
      if (
        hasBodyFields &&
        typeof sanitizedRawBody === 'object' &&
        sanitizedRawBody !== null &&
        !Array.isArray(sanitizedRawBody)
      ) {
        bodyJson = JSON.stringify({ ...(sanitizedRawBody as Record<string, unknown>), ...bodyObj }, null, 2);
      } else if (!jsonMedia && typeof sanitizedRawBody === 'string') {
        bodyJson = sanitizedRawBody;
      } else {
        bodyJson = JSON.stringify(sanitizedRawBody, null, 2);
      }
    } else if (hasBodyFields) {
      bodyJson = JSON.stringify(bodyObj, null, 2);
    } else if (
      command.hasBody &&
      jsonMedia &&
      (command.hasBodyRequired ||
        command.httpMethod === 'POST' ||
        command.httpMethod === 'PUT' ||
        command.httpMethod === 'PATCH')
    ) {
      bodyJson = '{}';
    }

    if (bodyJson !== null) {
      headers.push({
        name: 'Content-Type',
        value: command.bodyMediaType ?? 'application/json',
        sensitive: false,
      });
    }

    const qs = queryPairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    const fullUrl = qs === '' ? `${this.baseUrl}${resolvedPath}` : `${this.baseUrl}${resolvedPath}?${qs}`;

    const curlParts: string[] = [`curl -X ${command.httpMethod}`, shellSingleQuote(fullUrl)];
    for (const h of headers) {
      if (h.name === 'Authorization' && h.value === 'Bearer $CLOUDFLARE_API_TOKEN') {
        curlParts.push(`-H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"`);
      } else {
        curlParts.push(`-H ${shellSingleQuote(`${h.name}: ${h.value}`)}`);
      }
    }
    if (bodyJson !== null) {
      curlParts.push(`--data-raw ${shellSingleQuote(bodyJson)}`);
    }

    const confirmationPrompt =
      command.confirmation !== undefined && !forceFlag
        ? command.confirmation === ''
          ? 'Confirm destructive action before sending request?'
          : command.confirmation
        : null;

    return {
      kind: 'dry-run',
      command,
      errors,
      warnings,
      confirmationPrompt,
      forceBypassed: command.confirmation !== undefined && forceFlag,
      jsonFlag,
      jqExpr,
      http: {
        method: command.httpMethod,
        url: fullUrl,
        hasUnresolvedPathParams,
        headers,
        bodyJson,
        curlSnippet: curlParts.join(' \\\n  '),
      },
      boundPositionals,
      boundOptions,
    };
  }

  getCompletions(rawInput: string, cursorOffset: number): ReadonlyArray<CliCompletionItem> {
    if (!this.rootNode) {
      return [];
    }
    const clampedCursor = Math.max(0, Math.min(cursorOffset, rawInput.length));
    const prefixInput = rawInput.slice(0, clampedCursor);
    const { tokens: allTokens, unclosedQuote } = tokenizeCommandLine(prefixInput);
    const endsWithSpace = prefixInput.length === 0 || /\s$/.test(prefixInput);

    const activeToken = !endsWithSpace ? allTokens[allTokens.length - 1] : undefined;
    const replaceStart = activeToken ? activeToken.start : clampedCursor;
    let replaceEnd = clampedCursor;
    if (unclosedQuote) {
      let i = clampedCursor;
      let foundClose = false;
      while (i < rawInput.length) {
        if (unclosedQuote === '"' && rawInput[i] === '\\' && i + 1 < rawInput.length) {
          i += 2;
          continue;
        }
        if (rawInput[i] === unclosedQuote) {
          replaceEnd = i + 1;
          foundClose = true;
          break;
        }
        i++;
      }
      if (!foundClose) {
        while (replaceEnd < rawInput.length && !/\s/.test(rawInput[replaceEnd]!)) {
          replaceEnd++;
        }
      }
    } else {
      while (replaceEnd < rawInput.length && !/\s/.test(rawInput[replaceEnd]!)) {
        replaceEnd++;
      }
    }
    const filterPrefix = (activeToken?.value ?? '').toLowerCase();

    const isLeadingCfToken =
      !endsWithSpace &&
      ((allTokens.length === 1 && 'cf'.startsWith(filterPrefix)) ||
        (allTokens.length === 2 && allTokens[0]?.value === '$' && 'cf'.startsWith(filterPrefix)));

    if (allTokens.length === 0 || isLeadingCfToken) {
      const items: CliCompletionItem[] = [];
      if (filterPrefix !== 'cf') {
        items.push({
          insertText: 'cf ',
          label: 'cf',
          kind: 'group',
          detail: 'Cloudflare CLI root command',
          replaceStart,
          replaceEnd,
        });
      }
      const childFilter = filterPrefix === 'cf' ? '' : filterPrefix;
      for (const child of this.rootNode.children) {
        if (
          groupHasAnyCommands(child) &&
          (childFilter === '' || child.kebabName.toLowerCase().startsWith(childFilter))
        ) {
          items.push({
            insertText: `cf ${child.kebabName} `,
            label: `cf ${child.kebabName}`,
            kind: 'group',
            detail: child.description || 'service group',
            replaceStart,
            replaceEnd,
          });
        }
        if (items.length >= 25) {
          break;
        }
      }
      return items;
    }

    const tokensBeforeActive = activeToken ? allTokens.slice(0, -1) : allTokens;
    const hasLeadingCf =
      tokensBeforeActive[0]?.value === 'cf' ||
      (tokensBeforeActive[0]?.value === '$' && tokensBeforeActive[1]?.value === 'cf');
    const stripped = stripLeadingCfPrefix(tokensBeforeActive);
    let currentGroup: CliGroupNode = this.rootNode;
    let idx = 0;
    while (idx < stripped.length) {
      const tok = stripped[idx]!;
      if (tok.value.startsWith('-')) {
        break;
      }
      const child = currentGroup.children.find((c) => c.kebabName === tok.value && groupHasAnyCommands(c));
      if (!child) {
        break;
      }
      currentGroup = child;
      idx++;
    }

    let matchedCommand: CliCommandSpec | null = null;
    if (idx < stripped.length && !stripped[idx]!.value.startsWith('-')) {
      const cmd = currentGroup.getCommands().find((c) => c.subCommand === stripped[idx]!.value);
      if (cmd) {
        matchedCommand = cmd;
        idx++;
      } else {
        return [];
      }
    }

    if (!matchedCommand) {
      const items: CliCompletionItem[] = [];
      const rootPrefix = currentGroup === this.rootNode && !hasLeadingCf ? 'cf ' : '';
      for (const cmd of currentGroup.getCommands()) {
        if (cmd.subCommand.toLowerCase().startsWith(filterPrefix)) {
          items.push({
            insertText: `${rootPrefix}${cmd.subCommand} `,
            label: `${rootPrefix}${cmd.subCommand}`,
            kind: 'command',
            detail: `${cmd.httpMethod} ${cmd.pathTemplate}${cmd.summary ? ` -- ${cmd.summary}` : ''}`,
            replaceStart,
            replaceEnd,
          });
        }
      }
      for (const child of currentGroup.children) {
        if (groupHasAnyCommands(child) && child.kebabName.toLowerCase().startsWith(filterPrefix)) {
          items.push({
            insertText: `${rootPrefix}${child.kebabName} `,
            label: `${rootPrefix}${child.kebabName}`,
            kind: 'group',
            detail: child.description || 'service subgroup',
            replaceStart,
            replaceEnd,
          });
        }
      }
      if ('--help'.startsWith(filterPrefix)) {
        items.push({
          insertText: '--help',
          label: '--help',
          kind: 'flag',
          detail: 'Show group commands and options',
          replaceStart,
          replaceEnd,
        });
      }
      return items.slice(0, 30);
    }

    const priorArgs = stripped.slice(idx);
    const usedFlags = new Set<string>();
    let filledPositionals = 0;
    let sawAnyFlag = false;
    let endOfOptions = false;
    for (let k = 0; k < priorArgs.length; k++) {
      const tokObj = priorArgs[k]!;
      const v = tokObj.value;
      if (endOfOptions) {
        filledPositionals++;
        continue;
      }
      if (!tokObj.quotedStart && v === '--') {
        endOfOptions = true;
        continue;
      }
      if (!tokObj.quotedStart && v === '-f') {
        sawAnyFlag = true;
        usedFlags.add('force');
      } else if (!tokObj.quotedStart && v === '-d' && matchedCommand.hasBody) {
        sawAnyFlag = true;
        usedFlags.add('body');
        k++;
      } else if (!tokObj.quotedStart && v.startsWith('--')) {
        sawAnyFlag = true;
        const fName = v.includes('=') ? v.slice(2, v.indexOf('=')) : v.slice(2);
        if (matchedCommand.optionsByName.has(fName)) {
          usedFlags.add(fName);
        } else if (fName === 'no-force') {
          usedFlags.add('force');
        } else if (fName === 'no-json') {
          usedFlags.add('json');
        } else if (
          fName.startsWith('no-') &&
          matchedCommand.optionsByName.get(fName.slice(3))?.yargsType === 'boolean'
        ) {
          usedFlags.add(fName.slice(3));
        } else {
          usedFlags.add(fName);
        }
        const s = matchedCommand.optionsByName.get(fName);
        if (!v.includes('=') && s && s.yargsType === 'array') {
          while (
            k + 1 < priorArgs.length &&
            (priorArgs[k + 1]!.quotedStart ||
              !priorArgs[k + 1]!.value.startsWith('-') ||
              looksLikeNegativeNumberToken(priorArgs[k + 1]!.value, s.itemYargsType === 'number'))
          ) {
            k++;
          }
        } else if (!v.includes('=') && ((s && s.yargsType !== 'boolean') || fName === 'jq' || fName === 'body')) {
          k++;
        }
      } else if (tokObj.quotedStart || !v.startsWith('-')) {
        filledPositionals++;
      }
    }

    const prevToken = priorArgs[priorArgs.length - 1];
    const prevArg = !endOfOptions && prevToken && !prevToken.quotedStart ? prevToken.value : undefined;

    if ((prevArg === '--body' || prevArg === '-d') && matchedCommand.hasBody) {
      if ('{}'.startsWith(filterPrefix) || filterPrefix === "'" || filterPrefix === '') {
        return [
          {
            insertText: `'{}' `,
            label: `'{}'`,
            kind: 'choice',
            detail: `JSON object for ${prevArg}`,
            replaceStart,
            replaceEnd,
          },
        ];
      }
    }

    if (prevArg && prevArg.startsWith('--') && !prevArg.includes('=')) {
      const prevFlagName = prevArg.slice(2);
      if (prevFlagName === 'jq') {
        return matchedCommand.outputFields
          .map((f) => `.${f.path}`)
          .filter((p) => p.toLowerCase().startsWith(filterPrefix))
          .slice(0, 25)
          .map((jqPath) => ({
            insertText: `${jqPath} `,
            label: jqPath,
            kind: 'jq' as const,
            detail: 'response output field (--jq)',
            replaceStart,
            replaceEnd,
          }));
      }
      const prevSpec = matchedCommand.optionsByName.get(prevFlagName);
      if (prevSpec && prevSpec.yargsType !== 'boolean') {
        if (prevSpec.choices.length > 0) {
          return prevSpec.choices
            .filter((c) => c.toLowerCase().startsWith(filterPrefix))
            .slice(0, 25)
            .map((choice) => ({
              insertText: `${shellSingleQuote(choice)} `,
              label: choice,
              kind: 'choice' as const,
              detail: `enum choice for --${prevSpec.kebabName}`,
              replaceStart,
              replaceEnd,
            }));
        }
        if (prevSpec.isJsonValue && '{}'.startsWith(filterPrefix)) {
          return [
            {
              insertText: `'{}' `,
              label: `'{}'`,
              kind: 'choice',
              detail: `JSON object for --${prevSpec.kebabName}`,
              replaceStart,
              replaceEnd,
            },
          ];
        }
      }
    }

    if (!endOfOptions && activeToken && activeToken.value.startsWith('--') && activeToken.value.includes('=')) {
      const eqIdx = activeToken.value.indexOf('=');
      const flagName = activeToken.value.slice(2, eqIdx);
      const valPrefix = activeToken.value.slice(eqIdx + 1).toLowerCase();
      const spec = matchedCommand.optionsByName.get(flagName);
      if (spec && spec.choices.length > 0) {
        return spec.choices
          .filter((c) => c.toLowerCase().startsWith(valPrefix))
          .slice(0, 25)
          .map((choice) => ({
            insertText: `--${flagName}=${shellSingleQuote(choice)} `,
            label: choice,
            kind: 'choice' as const,
            detail: `enum choice for --${spec.kebabName}`,
            replaceStart,
            replaceEnd,
          }));
      }
    }

    const items: CliCompletionItem[] = [];
    if (
      (endOfOptions || (!sawAnyFlag && !filterPrefix.startsWith('-'))) &&
      filledPositionals < matchedCommand.positionals.length
    ) {
      const nextPos = matchedCommand.positionals[filledPositionals]!;
      if (nextPos.choices.length > 0) {
        for (const choice of nextPos.choices) {
          if (choice.toLowerCase().startsWith(filterPrefix)) {
            items.push({
              insertText: `${shellSingleQuote(choice)} `,
              label: choice,
              kind: 'choice',
              detail: `enum choice for <${nextPos.kebabName}> positional`,
              replaceStart,
              replaceEnd,
            });
          }
        }
      } else {
        const sample = sampleValueForArg(nextPos);
        if (sample.toLowerCase().startsWith(filterPrefix) || filterPrefix === '') {
          items.push({
            insertText: `${shellSingleQuote(sample)} `,
            label: sample,
            kind: 'positional',
            detail: `<${nextPos.kebabName}> positional [${nextPos.typeDisplay}]`,
            replaceStart,
            replaceEnd,
          });
        }
      }
    }

    if (endOfOptions) {
      return items.slice(0, 30);
    }

    const sortedOptions = [...matchedCommand.options].sort(
      (a, b) => Number(b.required) - Number(a.required) || a.kebabName.localeCompare(b.kebabName),
    );
    for (const opt of sortedOptions) {
      if (opt.yargsType !== 'array' && usedFlags.has(opt.kebabName)) {
        continue;
      }
      const flagText = `--${opt.kebabName}`;
      if (!flagText.toLowerCase().startsWith(filterPrefix)) {
        continue;
      }
      const reqBadge = opt.required ? '[required] ' : '';
      items.push({
        insertText: `${flagText} `,
        label: flagText,
        kind: 'flag',
        detail: `${reqBadge}[${opt.typeDisplay}]${opt.description ? ` ${opt.description}` : ''}`,
        replaceStart,
        replaceEnd,
      });
    }

    const builtins: Array<{ flag: string; detail: string; show: boolean }> = [
      {
        flag: '--force',
        detail: '[boolean] Bypass interactive confirmation prompt',
        show: matchedCommand.confirmation !== undefined && !usedFlags.has('force'),
      },
      {
        flag: '--body',
        detail: '[json] Raw JSON request body payload',
        show: matchedCommand.hasBody && !usedFlags.has('body'),
      },
      {
        flag: '--json',
        detail: '[boolean] Format response as raw JSON',
        show: !usedFlags.has('json'),
      },
      {
        flag: '--jq',
        detail: '[string] Filter JSON output with jq expression',
        show: !usedFlags.has('jq'),
      },
      {
        flag: '--help',
        detail: '[boolean] Show command help',
        show: !usedFlags.has('help'),
      },
    ];
    for (const b of builtins) {
      if (b.show && b.flag.startsWith(filterPrefix)) {
        items.push({
          insertText: b.flag === '--help' || b.flag === '--json' || b.flag === '--force' ? b.flag : `${b.flag} `,
          label: b.flag,
          kind: 'flag',
          detail: b.detail,
          replaceStart,
          replaceEnd,
        });
      }
    }

    return items.slice(0, 30);
  }
}
