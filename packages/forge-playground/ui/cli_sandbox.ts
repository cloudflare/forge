// Generic in-browser CLI Dry-Run simulator for any Forge CLI plugin.
// Drives command routing, positionals, --kebab-flags, enum/number/JSON validation,
// confirmation prompts (--force), --help, autocomplete, and synthesized HTTP / curl previews
// directly from the zero-copy Forge IR (or an optional plugin-emitted CLI manifest),
// with zero vendor-specific hardcoding.
import type {
  FieldInfo,
  Forge,
  GroupInfo,
  HttpMethod,
  MethodInfo,
  Number as NumberFormat,
  TypeInfo,
  ZeroCopyArenaView,
} from './arena_host.ts';
import type { PlaygroundCliSandboxOptions } from './sandbox.ts';

export type CliArgOrigin = 'path' | 'query' | 'header' | 'body';
export type CliYargsType = 'string' | 'number' | 'boolean' | 'array';
export type CliScalarKind = 'string' | 'number' | 'integer' | 'boolean' | 'unknown';

export interface CliArgSpec {
  readonly kebabName: string;
  readonly wireName: string;
  readonly yargsType: CliYargsType;
  readonly numberFormat?: NumberFormat;
  readonly scalarKind?: CliScalarKind;
  readonly isJsonValue: boolean;
  readonly typeDisplay: string;
  readonly choices?: readonly string[];
  readonly rawEnumValues?: readonly (string | number | boolean)[];
  readonly required: boolean;
  readonly deprecated: boolean;
  readonly sensitive: boolean;
  readonly queryExplode?: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue: unknown;
  readonly description: string;
  readonly origin: CliArgOrigin;
  readonly isRootBody?: boolean;
}

export interface CliCommandSpec {
  readonly groupTokens: readonly string[];
  readonly groupDir: string;
  readonly subcommand: string;
  readonly fullCommand: string;
  readonly summary: string;
  readonly httpMethod: string;
  readonly pathTemplate: string;
  readonly deprecated: boolean;
  readonly availability?: string;
  readonly confirmation?: string;
  readonly hasBodyRequired: boolean;
  readonly positionals: readonly CliArgSpec[];
  readonly options: readonly CliArgSpec[];
  readonly optionsByName: ReadonlyMap<string, CliArgSpec>;
  readonly sampleCommand: string;
}

export interface CliGroupNode {
  readonly kebabName: string;
  readonly groupTokens: readonly string[];
  readonly description: string;
  readonly children: readonly CliGroupNode[];
  readonly commands: readonly CliCommandSpec[];
  readonly hiddenMethodNames: ReadonlySet<string>;
}

export interface CliHttpPreview {
  readonly method: string;
  readonly url: string;
  readonly hasUnresolvedPathParams: boolean;
  readonly headers: readonly { readonly name: string; readonly value: string; readonly sensitive: boolean }[];
  readonly bodyJson?: string;
  readonly curlSnippet: string;
}

export type CliEvalResult =
  | { readonly kind: 'empty'; readonly message: string }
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
      readonly explicitHelp: boolean;
    }
  | {
      readonly kind: 'error';
      readonly errors: readonly string[];
      readonly suggestion?: string;
      readonly command?: CliCommandSpec;
      readonly group?: CliGroupNode;
    }
  | {
      readonly kind: 'dry-run';
      readonly command: CliCommandSpec;
      readonly errors: readonly string[];
      readonly warnings: readonly string[];
      readonly confirmationPrompt: string | null;
      readonly forceBypassed: boolean;
      readonly jsonFlag: boolean;
      readonly jqExpr: string | null;
      readonly http: CliHttpPreview;
      readonly boundPositionals: readonly { readonly spec: CliArgSpec; readonly value: string }[];
      readonly boundOptions: readonly {
        readonly spec: CliArgSpec;
        readonly value: unknown;
        readonly rawValue: string;
      }[];
    };

export interface CliCompletionItem {
  readonly label: string;
  readonly insertText: string;
  readonly kind: 'command' | 'group' | 'flag' | 'choice' | 'positional';
  readonly detail: string;
  readonly replaceStart: number;
  readonly replaceEnd: number;
}

export interface CliQuickCommand {
  readonly label: string;
  readonly command: string;
  readonly isPatched: boolean;
}

export interface CliSandboxConfig {
  readonly binName: string;
  readonly description?: string;
  readonly defaultBaseUrl?: string;
  readonly authHeader: string;
  readonly authEnvVar: string;
}

/** Optional JSON manifest format plugins can emit at `.forge-playground/cli.json`. */
export interface CliManifestCommand {
  readonly command: string;
  readonly summary?: string;
  readonly method?: string;
  readonly path?: string;
  readonly deprecated?: boolean;
  readonly availability?: string;
  readonly confirmation?: string;
  readonly positionals?: readonly {
    readonly name: string;
    readonly wireName?: string;
    readonly type?: CliYargsType;
    readonly required?: boolean;
    readonly description?: string;
    readonly choices?: readonly string[];
  }[];
  readonly options?: readonly {
    readonly name: string;
    readonly wireName?: string;
    readonly type?: CliYargsType;
    readonly origin?: CliArgOrigin;
    readonly required?: boolean;
    readonly description?: string;
    readonly choices?: readonly string[];
    readonly json?: boolean;
  }[];
}

export interface CliManifestJson {
  readonly binName?: string;
  readonly description?: string;
  readonly defaultBaseUrl?: string;
  readonly authHeader?: string;
  readonly authEnvVar?: string;
  readonly commands?: readonly CliManifestCommand[];
}

const DEFAULT_BASE_URL = 'https://api.example.com';

function toKebabCase(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function nameToKebab(parts: readonly string[]): string {
  return (
    parts
      .map((p) => toKebabCase(p))
      .filter(Boolean)
      .join('-') || 'command'
  );
}

function isSensitiveFieldName(name: string): boolean {
  return /(?:^|[_-])(secret|token|password|passwd|api[_-]?key|private[_-]?key|auth(?:orization)?)(?:$|[_-])/i.test(
    name,
  );
}

function shellSingleQuote(value: string): string {
  if (/^[a-zA-Z0-9._/:@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function formatHttpMethod(method: HttpMethod): string {
  return (method.tag === 'other' ? method.val : method.tag).toUpperCase();
}

function isIntegerFormat(fmt: NumberFormat): boolean {
  return fmt !== 'float' && fmt !== 'double';
}

function formatArgType(
  forge: Forge,
  typeId: number,
  depth = 0,
): {
  yargsType: CliYargsType;
  numberFormat?: NumberFormat;
  scalarKind?: CliScalarKind;
  isJsonValue: boolean;
  typeDisplay: string;
  choices?: string[];
  rawEnumValues?: (string | number | boolean)[];
} {
  if (depth > 6) {
    return { yargsType: 'string', isJsonValue: true, typeDisplay: 'json' };
  }
  const t: TypeInfo | undefined = forge.types[typeId];
  if (!t) {
    return { yargsType: 'string', isJsonValue: false, typeDisplay: 'string' };
  }
  switch (t.tag) {
    case 'scalar': {
      const s = t.val;
      if (s.tag === 'boolean') {
        return { yargsType: 'boolean', scalarKind: 'boolean', isJsonValue: false, typeDisplay: 'boolean' };
      }
      if (s.tag === 'number') {
        const isInt = isIntegerFormat(s.val);
        return {
          yargsType: 'number',
          numberFormat: s.val,
          scalarKind: isInt ? 'integer' : 'number',
          isJsonValue: false,
          typeDisplay: s.val,
        };
      }
      if (s.tag === 'unknown' || s.tag === 'null') {
        return { yargsType: 'string', scalarKind: 'unknown', isJsonValue: false, typeDisplay: s.tag };
      }
      return {
        yargsType: 'string',
        scalarKind: 'string',
        isJsonValue: false,
        typeDisplay: s.tag,
      };
    }
    case 'enum': {
      const rawVals = t.val.map((v) => v.val);
      const choices = rawVals.map((v) => String(v));
      const allNumbers = t.val.length > 0 && t.val.every((v) => v.tag === 'number');
      const allBooleans = t.val.length > 0 && t.val.every((v) => v.tag === 'boolean');
      const display = choices.length > 0 && choices.length <= 5 ? choices.join(' | ') : 'enum';
      return {
        yargsType: allNumbers ? 'number' : allBooleans ? 'boolean' : 'string',
        isJsonValue: false,
        typeDisplay: display,
        ...(choices.length > 0 ? { choices, rawEnumValues: rawVals } : {}),
      };
    }
    case 'array': {
      const itemInfo = formatArgType(forge, t.val.elem, depth + 1);
      return {
        yargsType: 'array',
        isJsonValue: itemInfo.isJsonValue,
        typeDisplay: `${itemInfo.typeDisplay}[]`,
        ...(itemInfo.choices ? { choices: itemInfo.choices } : {}),
      };
    }
    case 'object':
      return { yargsType: 'string', isJsonValue: true, typeDisplay: 'json-object' };
    case 'union':
    case 'intersection': {
      const members = t.tag === 'union' ? t.val.members : t.val;
      const nonNull: number[] = [];
      for (let i = 0; i < members.length; i++) {
        const mid = members[i]!;
        const m = forge.types[mid];
        if (!(m && m.tag === 'scalar' && m.val.tag === 'null')) {
          nonNull.push(mid);
        }
      }
      if (nonNull.length === 1) {
        return formatArgType(forge, nonNull[0]!, depth + 1);
      }
      return { yargsType: 'string', isJsonValue: true, typeDisplay: 'json' };
    }
    case 'model': {
      const model = forge.models[t.val];
      if (model) {
        return formatArgType(forge, model.ty, depth + 1);
      }
      return { yargsType: 'string', isJsonValue: true, typeDisplay: 'json' };
    }
    default:
      return { yargsType: 'string', isJsonValue: false, typeDisplay: 'string' };
  }
}

function getObjectFields(forge: Forge, typeId: number | undefined): readonly FieldInfo[] {
  if (typeId === undefined) {
    return [];
  }
  const t = forge.types[typeId];
  if (!t) {
    return [];
  }
  if (t.tag === 'object') {
    return t.val.fields;
  }
  if (t.tag === 'model') {
    const model = forge.models[t.val];
    return model ? getObjectFields(forge, model.ty) : [];
  }
  if (t.tag === 'intersection') {
    const merged: FieldInfo[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < t.val.length; i++) {
      const memberFields = getObjectFields(forge, t.val[i]!);
      for (const f of memberFields) {
        if (!seen.has(f.wireName)) {
          seen.add(f.wireName);
          merged.push(f);
        }
      }
    }
    return merged;
  }
  return [];
}

function sampleValueForArg(arg: CliArgSpec): string {
  if (arg.choices && arg.choices.length > 0) {
    return arg.choices[0]!;
  }
  if (arg.yargsType === 'boolean') {
    return 'true';
  }
  if (arg.yargsType === 'number') {
    return arg.scalarKind === 'integer' ? '10' : '1.5';
  }
  if (arg.isJsonValue) {
    return '{}';
  }
  if (arg.kebabName.includes('email')) {
    return 'user@example.com';
  }
  if (arg.kebabName.includes('url')) {
    return 'https://example.com';
  }
  if (arg.kebabName.endsWith('-id') || arg.kebabName === 'id') {
    return `${arg.kebabName.replace(/-id$/, '') || 'item'}_123`;
  }
  return `example-${arg.kebabName}`;
}

function buildSampleCommand(
  binName: string,
  groupTokens: readonly string[],
  subcommand: string,
  positionals: readonly CliArgSpec[],
  options: readonly CliArgSpec[],
  hasConfirmation: boolean,
): string {
  const parts = [binName, ...groupTokens, subcommand];
  for (const pos of positionals) {
    parts.push(shellSingleQuote(sampleValueForArg(pos)));
  }
  const requiredOpts = options.filter((o) => o.required).slice(0, 3);
  for (const opt of requiredOpts) {
    if (opt.yargsType === 'boolean') {
      parts.push(`--${opt.kebabName}`);
    } else {
      parts.push(`--${opt.kebabName}`, shellSingleQuote(sampleValueForArg(opt)));
    }
  }
  if (hasConfirmation) {
    parts.push('--force');
  }
  return parts.join(' ');
}

function parseJsonDefault(raw: string | undefined): { hasDefault: boolean; defaultValue: unknown } {
  if (raw === undefined) {
    return { hasDefault: false, defaultValue: undefined };
  }
  try {
    return { hasDefault: true, defaultValue: JSON.parse(raw) };
  } catch {
    return { hasDefault: true, defaultValue: raw };
  }
}

function buildCommandSpecFromMethod(
  forge: Forge,
  groupTokens: readonly string[],
  groupDir: string,
  subcommand: string,
  method: MethodInfo,
  binName: string,
): CliCommandSpec {
  const positionals: CliArgSpec[] = [];
  const options: CliArgSpec[] = [];
  const usedOptionNames = new Set<string>(['help', 'json', 'jq', 'body', 'force']);
  const reserveOptName = (raw: string): string => {
    const base = toKebabCase(raw) || 'arg';
    if (!usedOptionNames.has(base)) {
      usedOptionNames.add(base);
      return base;
    }
    let idx = 2;
    while (usedOptionNames.has(`${base}-${idx}`)) {
      idx++;
    }
    const unique = `${base}-${idx}`;
    usedOptionNames.add(unique);
    return unique;
  };

  // Path & query params
  const paramsFields = getObjectFields(forge, method.params);
  for (let i = 0; i < paramsFields.length; i++) {
    const field = paramsFields[i]!;
    const loc = method.locations[i];
    const info = formatArgType(forge, field.ty);
    const def = parseJsonDefault(field.default);
    const isPath = loc?.tag === 'path';
    const spec: CliArgSpec = {
      kebabName: isPath ? toKebabCase(field.wireName) : reserveOptName(field.wireName),
      wireName: field.wireName,
      yargsType: info.yargsType,
      ...(info.numberFormat ? { numberFormat: info.numberFormat } : {}),
      ...(info.scalarKind ? { scalarKind: info.scalarKind } : {}),
      isJsonValue: info.isJsonValue,
      typeDisplay: info.typeDisplay,
      ...(info.choices ? { choices: info.choices } : {}),
      ...(info.rawEnumValues ? { rawEnumValues: info.rawEnumValues } : {}),
      required: isPath ? true : field.required,
      deprecated: field.deprecated,
      sensitive: field.sensitive || isSensitiveFieldName(field.wireName),
      hasDefault: def.hasDefault,
      defaultValue: def.defaultValue,
      description: field.description,
      origin: isPath ? 'path' : 'query',
      ...(loc?.tag === 'query' && loc.val ? { queryExplode: true } : {}),
    };
    if (isPath) {
      positionals.push(spec);
    } else {
      options.push(spec);
    }
  }

  // Header params
  const headerFields = getObjectFields(forge, method.headers);
  for (const field of headerFields) {
    const info = formatArgType(forge, field.ty);
    const def = parseJsonDefault(field.default);
    options.push({
      kebabName: reserveOptName(field.wireName),
      wireName: field.wireName,
      yargsType: info.yargsType,
      ...(info.numberFormat ? { numberFormat: info.numberFormat } : {}),
      ...(info.scalarKind ? { scalarKind: info.scalarKind } : {}),
      isJsonValue: info.isJsonValue,
      typeDisplay: info.typeDisplay,
      ...(info.choices ? { choices: info.choices } : {}),
      ...(info.rawEnumValues ? { rawEnumValues: info.rawEnumValues } : {}),
      required: field.required,
      deprecated: field.deprecated,
      sensitive: field.sensitive || isSensitiveFieldName(field.wireName),
      hasDefault: def.hasDefault,
      defaultValue: def.defaultValue,
      description: field.description,
      origin: 'header',
    });
  }

  // JSON body fields
  let hasBodyRequired = false;
  const body = method.body;
  const bodyContent = body && body.json !== undefined ? body.contents[body.json] : body?.contents[0];
  if (body && bodyContent) {
    hasBodyRequired = body.required;
    const bodyFields = getObjectFields(forge, bodyContent.ty);
    if (bodyFields.length > 0) {
      for (const field of bodyFields) {
        if (field.readOnly) {
          continue;
        }
        const info = formatArgType(forge, field.ty);
        const def = parseJsonDefault(field.default);
        options.push({
          kebabName: reserveOptName(field.wireName),
          wireName: field.wireName,
          yargsType: info.yargsType,
          ...(info.numberFormat ? { numberFormat: info.numberFormat } : {}),
          ...(info.scalarKind ? { scalarKind: info.scalarKind } : {}),
          isJsonValue: info.isJsonValue,
          typeDisplay: info.typeDisplay,
          ...(info.choices ? { choices: info.choices } : {}),
          ...(info.rawEnumValues ? { rawEnumValues: info.rawEnumValues } : {}),
          required: field.required,
          deprecated: field.deprecated,
          sensitive: field.sensitive || isSensitiveFieldName(field.wireName),
          hasDefault: def.hasDefault,
          defaultValue: def.defaultValue,
          description: field.description,
          origin: 'body',
        });
      }
    } else {
      const info = formatArgType(forge, bodyContent.ty);
      options.push({
        kebabName: 'body',
        wireName: 'body',
        yargsType: info.yargsType,
        ...(info.numberFormat ? { numberFormat: info.numberFormat } : {}),
        ...(info.scalarKind ? { scalarKind: info.scalarKind } : {}),
        isJsonValue: true,
        typeDisplay: info.typeDisplay,
        required: body.required,
        deprecated: false,
        sensitive: false,
        hasDefault: false,
        defaultValue: undefined,
        description: body.description || 'Request body (JSON)',
        origin: 'body',
        isRootBody: true,
      });
    }
  }

  const optionsByName = new Map<string, CliArgSpec>();
  for (const opt of options) {
    optionsByName.set(opt.kebabName, opt);
  }
  const httpMethod = formatHttpMethod(method.httpMethod);
  const summary =
    method.summary || method.description.split('\n')[0]?.trim() || `${httpMethod.toUpperCase()} ${method.path}`;
  return {
    groupTokens,
    groupDir,
    subcommand,
    fullCommand: [...groupTokens, subcommand].join(' '),
    summary,
    httpMethod,
    pathTemplate: method.path,
    deprecated: method.deprecated,
    ...(method.availability ? { availability: method.availability } : {}),
    ...(method.confirmation ? { confirmation: method.confirmation } : {}),
    hasBodyRequired,
    positionals,
    options,
    optionsByName,
    sampleCommand: buildSampleCommand(
      binName,
      groupTokens,
      subcommand,
      positionals,
      options,
      Boolean(method.confirmation),
    ),
  };
}

function buildGroupNodeFromForge(
  forge: Forge,
  groupId: number,
  binName: string,
  allCommands: CliCommandSpec[],
): CliGroupNode {
  const group: GroupInfo = forge.groups[groupId]!;
  const groupTokens = Array.from(group.path, (gid) => nameToKebab(forge.groups[gid]?.name ?? [])).filter(Boolean);
  const groupDir = Array.from(group.path, (gid) => (forge.groups[gid]?.name ?? []).join('_'))
    .filter(Boolean)
    .join('/');
  const hiddenMethodNames = new Set<string>();
  const commands: CliCommandSpec[] = [];
  for (let i = 0; i < group.methods.length; i++) {
    const method = forge.methods[group.methods[i]!];
    if (!method) {
      continue;
    }
    const sub = nameToKebab(method.name);
    if (method.hidden) {
      hiddenMethodNames.add(sub);
      continue;
    }
    const cmd = buildCommandSpecFromMethod(forge, groupTokens, groupDir, sub, method, binName);
    commands.push(cmd);
    allCommands.push(cmd);
  }
  commands.sort((a, b) => a.subcommand.localeCompare(b.subcommand));
  const children: CliGroupNode[] = [];
  for (let i = 0; i < group.children.length; i++) {
    const childNode = buildGroupNodeFromForge(forge, group.children[i]!, binName, allCommands);
    if (childNode.commands.length > 0 || childNode.children.length > 0) {
      children.push(childNode);
    }
  }
  children.sort((a, b) => a.kebabName.localeCompare(b.kebabName));
  return {
    kebabName: groupTokens[groupTokens.length - 1] ?? binName,
    groupTokens,
    description: group.description,
    commands,
    children,
    hiddenMethodNames,
  };
}

function buildTreeFromManifest(
  manifest: CliManifestJson,
  binName: string,
): { root: CliGroupNode; allCommands: CliCommandSpec[] } {
  interface MutableNode {
    kebabName: string;
    groupTokens: string[];
    description: string;
    children: Map<string, MutableNode>;
    commands: CliCommandSpec[];
  }
  const rootMut: MutableNode = {
    kebabName: binName,
    groupTokens: [],
    description: manifest.description ?? '',
    children: new Map(),
    commands: [],
  };
  const allCommands: CliCommandSpec[] = [];

  for (const entry of manifest.commands ?? []) {
    const tokens = entry.command
      .trim()
      .split(/\s+/)
      .map((t) => toKebabCase(t))
      .filter(Boolean);
    if (tokens.length === 0) {
      continue;
    }
    const groupTokens = tokens.slice(0, -1);
    const subcommand = tokens[tokens.length - 1]!;
    let cur = rootMut;
    const prefix: string[] = [];
    for (const seg of groupTokens) {
      prefix.push(seg);
      let next = cur.children.get(seg);
      if (!next) {
        next = {
          kebabName: seg,
          groupTokens: [...prefix],
          description: '',
          children: new Map(),
          commands: [],
        };
        cur.children.set(seg, next);
      }
      cur = next;
    }

    const positionals: CliArgSpec[] = (entry.positionals ?? []).map((p) => ({
      kebabName: toKebabCase(p.name) || 'arg',
      wireName: p.wireName ?? p.name,
      yargsType: p.type ?? 'string',
      isJsonValue: false,
      typeDisplay: p.choices?.length ? p.choices.join(' | ') : (p.type ?? 'string'),
      ...(p.choices ? { choices: p.choices } : {}),
      required: p.required ?? true,
      deprecated: false,
      sensitive: isSensitiveFieldName(p.name),
      hasDefault: false,
      defaultValue: undefined,
      description: p.description ?? '',
      origin: 'path',
    }));

    const options: CliArgSpec[] = (entry.options ?? []).map((o) => ({
      kebabName: toKebabCase(o.name) || 'opt',
      wireName: o.wireName ?? o.name,
      yargsType: o.type ?? 'string',
      isJsonValue: Boolean(o.json),
      typeDisplay: o.choices?.length ? o.choices.join(' | ') : o.json ? 'json' : (o.type ?? 'string'),
      ...(o.choices ? { choices: o.choices } : {}),
      required: Boolean(o.required),
      deprecated: false,
      sensitive: isSensitiveFieldName(o.name),
      hasDefault: false,
      defaultValue: undefined,
      description: o.description ?? '',
      origin: o.origin ?? 'query',
    }));

    const optionsByName = new Map<string, CliArgSpec>();
    for (const o of options) {
      optionsByName.set(o.kebabName, o);
    }

    const spec: CliCommandSpec = {
      groupTokens,
      groupDir: groupTokens.join('/'),
      subcommand,
      fullCommand: tokens.join(' '),
      summary: entry.summary ?? `${(entry.method ?? 'GET').toUpperCase()} ${entry.path ?? '/'}`,
      httpMethod: (entry.method ?? 'GET').toUpperCase(),
      pathTemplate: entry.path ?? '/',
      deprecated: Boolean(entry.deprecated),
      ...(entry.availability ? { availability: entry.availability } : {}),
      ...(entry.confirmation ? { confirmation: entry.confirmation } : {}),
      hasBodyRequired: false,
      positionals,
      options,
      optionsByName,
      sampleCommand: buildSampleCommand(
        binName,
        groupTokens,
        subcommand,
        positionals,
        options,
        Boolean(entry.confirmation),
      ),
    };
    cur.commands.push(spec);
    allCommands.push(spec);
  }

  const freeze = (node: MutableNode): CliGroupNode => ({
    kebabName: node.kebabName,
    groupTokens: node.groupTokens,
    description: node.description,
    children: Array.from(node.children.values())
      .map(freeze)
      .sort((a, b) => a.kebabName.localeCompare(b.kebabName)),
    commands: [...node.commands].sort((a, b) => a.subcommand.localeCompare(b.subcommand)),
    hiddenMethodNames: new Set(),
  });

  return { root: freeze(rootMut), allCommands };
}

interface ShellToken {
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

/** Minimal POSIX-style shell tokenizer supporting single/double quotes and backslash escapes. */
export function tokenizeShellCommand(input: string): { tokens: ShellToken[]; error?: string } {
  const tokens: ShellToken[] = [];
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
      if (quote === "'") {
        if (ch === "'") {
          quote = null;
        } else {
          value += ch;
        }
        i++;
      } else if (quote === '"') {
        if (ch === '"') {
          quote = null;
          i++;
        } else if (ch === '\\' && i + 1 < n) {
          value += input[i + 1]!;
          i += 2;
        } else {
          value += ch;
          i++;
        }
      } else {
        if (/\s/.test(ch)) {
          break;
        }
        if (ch === "'" || ch === '"') {
          quote = ch;
          i++;
        } else if (ch === '\\' && i + 1 < n) {
          value += input[i + 1]!;
          i += 2;
        } else {
          value += ch;
          i++;
        }
      }
    }
    if (quote !== null) {
      return { tokens, error: `Unterminated ${quote === "'" ? 'single' : 'double'} quote in command` };
    }
    tokens.push({ value, start, end: i });
  }
  return { tokens };
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n]!;
}

function closestMatch(input: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDist = Infinity;
  const lower = input.toLowerCase();
  for (const c of candidates) {
    const d = levenshtein(lower, c.toLowerCase());
    if (d < bestDist && d <= Math.max(2, Math.floor(c.length / 2))) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

export class CliSandboxService {
  private rootNode: CliGroupNode | null = null;
  private allCommands: CliCommandSpec[] = [];
  private baseUrl = DEFAULT_BASE_URL;
  private config: CliSandboxConfig = {
    binName: 'cli',
    authHeader: 'Authorization',
    authEnvVar: 'API_TOKEN',
  };
  private currentCommandText = '';
  private history: string[] = [];
  private historyIdx = -1;

  configure(options?: PlaygroundCliSandboxOptions): void {
    this.config = {
      binName: options?.binName || 'cli',
      ...(options?.description ? { description: options.description } : {}),
      ...(options?.defaultBaseUrl ? { defaultBaseUrl: options.defaultBaseUrl } : {}),
      authHeader: options?.authHeader || 'Authorization',
      authEnvVar: options?.authEnvVar || 'API_TOKEN',
    };
  }

  getBinName(): string {
    return this.config.binName;
  }

  getCommandText(): string {
    return this.currentCommandText;
  }

  setCommandText(text: string): void {
    this.currentCommandText = text;
  }

  recordHistory(cmd: string): void {
    const trimmed = cmd.trim();
    if (!trimmed) {
      return;
    }
    if (this.history[this.history.length - 1] !== trimmed) {
      this.history.push(trimmed);
      if (this.history.length > 80) {
        this.history.shift();
      }
    }
    this.historyIdx = this.history.length;
  }

  navigateHistory(delta: -1 | 1, currentValue: string): string {
    if (this.history.length === 0) {
      return currentValue;
    }
    if (this.historyIdx < 0 || this.historyIdx > this.history.length) {
      this.historyIdx = this.history.length;
    }
    const nextIdx = Math.max(0, Math.min(this.history.length, this.historyIdx + delta));
    this.historyIdx = nextIdx;
    return nextIdx === this.history.length ? '' : (this.history[nextIdx] ?? '');
  }

  clearModel(): void {
    this.rootNode = null;
    this.allCommands = [];
  }

  /** Loads the CLI model from an optional manifest JSON and/or the zero-copy Forge IR arena. */
  updateModel(view: ZeroCopyArenaView | null, options?: PlaygroundCliSandboxOptions, manifestJson?: string): void {
    this.configure(options);
    let parsedManifest: CliManifestJson | null = null;
    if (manifestJson) {
      try {
        const raw = JSON.parse(manifestJson) as unknown;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsedManifest = raw as CliManifestJson;
        }
      } catch {
        parsedManifest = null;
      }
    }

    if (parsedManifest) {
      this.config = {
        binName: options?.binName || parsedManifest.binName || this.config.binName,
        ...(options?.description || parsedManifest.description
          ? { description: options?.description || parsedManifest.description }
          : {}),
        ...(options?.defaultBaseUrl || parsedManifest.defaultBaseUrl
          ? { defaultBaseUrl: options?.defaultBaseUrl || parsedManifest.defaultBaseUrl }
          : {}),
        authHeader: options?.authHeader || parsedManifest.authHeader || this.config.authHeader,
        authEnvVar: options?.authEnvVar || parsedManifest.authEnvVar || this.config.authEnvVar,
      };
    }

    if (parsedManifest?.commands && parsedManifest.commands.length > 0) {
      const built = buildTreeFromManifest(parsedManifest, this.config.binName);
      this.rootNode = built.root;
      this.allCommands = built.allCommands;
      const baseFromView = view ? view.toHostForge().info.baseUrl : '';
      this.baseUrl = (this.config.defaultBaseUrl || baseFromView || DEFAULT_BASE_URL).replace(/\/+$/, '');
      return;
    }
    if (!view) {
      this.clearModel();
      return;
    }
    const forge = view.toHostForge();
    const collected: CliCommandSpec[] = [];
    const root = buildGroupNodeFromForge(forge, 0, this.config.binName, collected);
    this.rootNode = {
      ...root,
      description: this.config.description || forge.info.description || `${this.config.binName} CLI`,
    };
    this.allCommands = collected;
    this.baseUrl = (this.config.defaultBaseUrl || forge.info.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  getQuickCommandsForContext(selectedFilePath: string, changedPaths?: ReadonlySet<string>): CliQuickCommand[] {
    if (this.allCommands.length === 0) {
      return [];
    }
    const cleanSel = selectedFilePath.replace(/^\/?(?:src\/)?/, '').replace(/^commands\//, '');
    const selPrefix = cleanSel.includes('/') ? cleanSel.slice(0, cleanSel.lastIndexOf('/')) : '';
    const normSel = toKebabCase(selPrefix.replace(/\//g, ' '));
    const changedSet = changedPaths ?? new Set<string>();

    const isCommandChanged = (cmd: CliCommandSpec): boolean => {
      for (const p of changedSet) {
        const clean = p.replace(/^\/?(?:src\/)?/, '');
        if (cmd.groupDir && clean.includes(cmd.groupDir)) {
          return true;
        }
        if (cmd.groupTokens.length > 0 && clean.includes(cmd.groupTokens.join('/'))) {
          return true;
        }
      }
      return false;
    };

    const scored = this.allCommands.map((cmd) => {
      const cmdGroup = cmd.groupTokens.join('-');
      const matchesSel = Boolean(normSel && (cmdGroup === normSel || cmdGroup.startsWith(`${normSel}-`)));
      const patched = isCommandChanged(cmd);
      const score = (matchesSel ? 100 : 0) + (patched ? 40 : 0) + (cmd.httpMethod === 'GET' ? 5 : 0);
      return { cmd, score, patched };
    });

    scored.sort((a, b) => b.score - a.score || a.cmd.fullCommand.localeCompare(b.cmd.fullCommand));
    const chips: CliQuickCommand[] = [];
    const seen = new Set<string>();
    for (const item of scored) {
      if (chips.length >= 6) {
        break;
      }
      if (seen.has(item.cmd.fullCommand)) {
        continue;
      }
      seen.add(item.cmd.fullCommand);
      chips.push({
        label: item.cmd.fullCommand,
        command: item.cmd.sampleCommand,
        isPatched: item.patched,
      });
    }
    return chips;
  }

  formatGroupHelp(group: CliGroupNode): string {
    const bin = this.config.binName;
    const prefix = group.groupTokens.length === 0 ? bin : `${bin} ${group.groupTokens.join(' ')}`;
    const lines: string[] = [`Usage: ${prefix} <command> [options]`];
    if (group.description) {
      lines.push('', group.description);
    }
    if (group.children.length > 0) {
      lines.push('', 'Command Groups:');
      for (const child of group.children.slice(0, 40)) {
        const desc = child.description.split('\n')[0]?.trim() || `${child.commands.length} command(s)`;
        lines.push(`  ${child.kebabName.padEnd(24)} ${desc}`);
      }
      if (group.children.length > 40) {
        lines.push(`  … (+${group.children.length - 40} more groups)`);
      }
    }
    if (group.commands.length > 0) {
      lines.push('', 'Commands:');
      for (const cmd of group.commands.slice(0, 40)) {
        lines.push(`  ${cmd.subcommand.padEnd(24)} ${cmd.summary}`);
      }
    }
    lines.push(
      '',
      'Global Options:',
      '  --help                   Show command help',
      '  --json                   Format output as JSON',
      '  --jq <expr>              Filter JSON output with jq expression',
    );
    return lines.join('\n');
  }

  formatCommandHelp(cmd: CliCommandSpec): string {
    const bin = this.config.binName;
    const posUsage = cmd.positionals.map((p) => (p.required ? `<${p.kebabName}>` : `[${p.kebabName}]`)).join(' ');
    const lines: string[] = [
      `Usage: ${bin} ${cmd.fullCommand}${posUsage ? ` ${posUsage}` : ''} [options]`,
      '',
      `${cmd.httpMethod} ${cmd.pathTemplate}`,
    ];
    if (cmd.summary) {
      lines.push(cmd.summary);
    }
    if (cmd.positionals.length > 0) {
      lines.push('', 'Positionals:');
      for (const p of cmd.positionals) {
        lines.push(`  ${p.kebabName.padEnd(24)} [${p.typeDisplay}]${p.required ? ' (required)' : ''} ${p.description}`);
      }
    }
    if (cmd.options.length > 0) {
      lines.push('', 'Options:');
      for (const o of cmd.options) {
        const req = o.required ? ' (required)' : '';
        lines.push(`  --${o.kebabName.padEnd(22)} [${o.typeDisplay}]${req} ${o.description}`);
      }
    }
    lines.push(
      '',
      'Built-in Options:',
      '  --body <json>            Raw JSON request body payload',
      '  --json                   Format response as raw JSON',
      '  --jq <expr>              Filter JSON output with jq expression',
      ...(cmd.confirmation ? ['  --force                  Bypass interactive confirmation prompt'] : []),
      '  --help                   Show command help',
    );
    return lines.join('\n');
  }

  evaluate(rawInput: string): CliEvalResult {
    const bin = this.config.binName;
    if (!this.rootNode) {
      return {
        kind: 'empty',
        message: `No linked OpenAPI specification — fix syntax errors on the left to try ${bin} CLI commands.`,
      };
    }

    const trimmed = rawInput.trim();
    if (!trimmed) {
      return {
        kind: 'group-help',
        group: this.rootNode,
        helpText: this.formatGroupHelp(this.rootNode),
        explicitHelp: false,
      };
    }

    const tokenized = tokenizeShellCommand(trimmed);
    if (tokenized.error) {
      return { kind: 'error', errors: [tokenized.error], group: this.rootNode };
    }

    const tokens = tokenized.tokens.map((t) => t.value);
    let idx = 0;
    if (tokens[0] === '$' || tokens[0] === '>') {
      idx++;
    }
    if (tokens[idx] === bin) {
      idx++;
    }

    if (idx >= tokens.length) {
      return {
        kind: 'group-help',
        group: this.rootNode,
        helpText: this.formatGroupHelp(this.rootNode),
        explicitHelp: false,
      };
    }

    // Route through command groups
    let curGroup: CliGroupNode = this.rootNode;
    let matchedCommand: CliCommandSpec | null = null;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === '--help' || tok === '-h') {
        return {
          kind: 'group-help',
          group: curGroup,
          helpText: this.formatGroupHelp(curGroup),
          explicitHelp: true,
        };
      }
      if (tok.startsWith('-')) {
        break;
      }
      const nextChild = curGroup.children.find((c) => c.kebabName === tok);
      if (nextChild) {
        curGroup = nextChild;
        idx++;
        continue;
      }
      const nextCmd = curGroup.commands.find((c) => c.subcommand === tok);
      if (nextCmd) {
        matchedCommand = nextCmd;
        idx++;
        break;
      }
      const candidates = [...curGroup.children.map((c) => c.kebabName), ...curGroup.commands.map((c) => c.subcommand)];
      const suggestion = closestMatch(tok, candidates);
      const hiddenHint = curGroup.hiddenMethodNames.has(tok) ? ` (hidden by x-forge-hidden)` : '';
      return {
        kind: 'error',
        errors: [
          `Unknown command "${tok}" under "${bin}${curGroup.groupTokens.length ? ` ${curGroup.groupTokens.join(' ')}` : ''}"${hiddenHint}.`,
        ],
        ...(suggestion ? { suggestion } : {}),
        group: curGroup,
      };
    }

    if (!matchedCommand) {
      return {
        kind: 'group-help',
        group: curGroup,
        helpText: this.formatGroupHelp(curGroup),
        explicitHelp: false,
      };
    }

    // Parse remaining tokens as positionals & flags
    const rest = tokens.slice(idx);
    if (rest.includes('--help') || rest.includes('-h')) {
      return {
        kind: 'command-help',
        command: matchedCommand,
        helpText: this.formatCommandHelp(matchedCommand),
        explicitHelp: true,
      };
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    const rawPositionals: string[] = [];
    const boundOptions: { spec: CliArgSpec; value: unknown; rawValue: string }[] = [];
    const seenOptionNames = new Set<string>();
    let rawBodyOverride: string | null = null;
    let jsonFlag = false;
    let jqExpr: string | null = null;
    let forceFlag = false;
    let endOfOptions = false;

    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]!;
      if (!endOfOptions && tok === '--') {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions && tok.startsWith('--')) {
        const eqIdx = tok.indexOf('=');
        const flagRaw = eqIdx >= 0 ? tok.slice(2, eqIdx) : tok.slice(2);
        const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;

        if (flagRaw === 'json') {
          jsonFlag = true;
          continue;
        }
        if (flagRaw === 'force') {
          forceFlag = true;
          continue;
        }
        if (flagRaw === 'jq') {
          const val = inlineVal ?? rest[++i];
          if (val === undefined) {
            errors.push('Flag --jq requires a filter expression.');
          } else {
            jqExpr = val;
          }
          continue;
        }
        if (flagRaw === 'body') {
          const val = inlineVal ?? rest[++i];
          if (val === undefined) {
            errors.push('Flag --body requires a JSON payload.');
          } else {
            rawBodyOverride = val;
          }
          continue;
        }

        const isNegated = flagRaw.startsWith('no-') && !matchedCommand.optionsByName.has(flagRaw);
        const lookupName = isNegated ? flagRaw.slice(3) : flagRaw;
        const spec = matchedCommand.optionsByName.get(lookupName);
        if (!spec) {
          const optCandidates = [
            ...matchedCommand.options.map((o) => o.kebabName),
            'body',
            'json',
            'jq',
            'force',
            'help',
          ];
          const sug = closestMatch(flagRaw, optCandidates);
          errors.push(`Unknown option "--${flagRaw}"${sug ? ` — did you mean "--${sug}"?` : ''}`);
          continue;
        }
        if (spec.deprecated) {
          warnings.push(`Option "--${spec.kebabName}" is deprecated.`);
        }
        seenOptionNames.add(spec.kebabName);

        if (spec.yargsType === 'boolean') {
          const boolVal = inlineVal !== undefined ? inlineVal === 'true' || inlineVal === '1' : !isNegated;
          boundOptions.push({ spec, value: boolVal, rawValue: String(boolVal) });
          continue;
        }

        const rawVal = inlineVal ?? rest[++i];
        if (rawVal === undefined) {
          errors.push(`Option "--${spec.kebabName}" requires a value (${spec.typeDisplay}).`);
          continue;
        }

        const parsed = this.coerceOptionValue(spec, rawVal, errors);
        boundOptions.push({ spec, value: parsed, rawValue: rawVal });
      } else {
        rawPositionals.push(tok);
      }
    }

    // Bind positionals
    const boundPositionals: { spec: CliArgSpec; value: string }[] = [];
    for (let pi = 0; pi < matchedCommand.positionals.length; pi++) {
      const pSpec = matchedCommand.positionals[pi]!;
      const pVal = rawPositionals[pi];
      if (pVal === undefined) {
        if (pSpec.required) {
          errors.push(`Missing required positional argument <${pSpec.kebabName}>.`);
        }
      } else {
        if (pSpec.choices && pSpec.choices.length > 0 && !pSpec.choices.includes(pVal)) {
          errors.push(`Invalid value "${pVal}" for <${pSpec.kebabName}>. Allowed: ${pSpec.choices.join(', ')}`);
        }
        boundPositionals.push({ spec: pSpec, value: pVal });
      }
    }
    if (rawPositionals.length > matchedCommand.positionals.length) {
      errors.push(
        `Unexpected extra positional argument(s): ${rawPositionals.slice(matchedCommand.positionals.length).join(' ')}`,
      );
    }

    // Required options check
    for (const opt of matchedCommand.options) {
      if (opt.required && !seenOptionNames.has(opt.kebabName)) {
        if (opt.origin === 'body' && rawBodyOverride !== null) {
          continue;
        }
        errors.push(`Missing required option "--${opt.kebabName}" (${opt.typeDisplay}).`);
      }
    }

    if (matchedCommand.deprecated) {
      warnings.push(`Command "${matchedCommand.fullCommand}" is deprecated.`);
    }

    // Synthesize HTTP request preview
    let resolvedPath = matchedCommand.pathTemplate;
    for (const bp of boundPositionals) {
      resolvedPath = resolvedPath.replace(`{${bp.spec.wireName}}`, encodeURIComponent(bp.value));
    }
    const hasUnresolvedPathParams = /\{[^}]+\}/.test(resolvedPath);

    const queryPairs: string[] = [];
    const headers: { name: string; value: string; sensitive: boolean }[] = [
      {
        name: this.config.authHeader,
        value: `Bearer $${this.config.authEnvVar}`,
        sensitive: true,
      },
    ];
    const bodyObj: Record<string, unknown> = {};
    let hasBodyProps = false;

    for (const bo of boundOptions) {
      if (bo.spec.origin === 'query') {
        if (Array.isArray(bo.value)) {
          for (const item of bo.value) {
            queryPairs.push(`${encodeURIComponent(bo.spec.wireName)}=${encodeURIComponent(String(item))}`);
          }
        } else {
          queryPairs.push(`${encodeURIComponent(bo.spec.wireName)}=${encodeURIComponent(String(bo.value))}`);
        }
      } else if (bo.spec.origin === 'header') {
        headers.push({
          name: bo.spec.wireName,
          value: String(bo.value),
          sensitive: bo.spec.sensitive,
        });
      } else if (bo.spec.origin === 'body') {
        if (bo.spec.yargsType === 'array') {
          const existing = bodyObj[bo.spec.wireName];
          if (Array.isArray(existing)) {
            existing.push(...(Array.isArray(bo.value) ? bo.value : [bo.value]));
          } else {
            bodyObj[bo.spec.wireName] = Array.isArray(bo.value) ? bo.value : [bo.value];
          }
        } else {
          bodyObj[bo.spec.wireName] = bo.value;
        }
        hasBodyProps = true;
      }
    }

    let bodyJson: string | undefined;
    if (rawBodyOverride !== null) {
      try {
        const parsedBody: unknown = JSON.parse(rawBodyOverride);
        bodyJson = JSON.stringify(parsedBody, null, 2);
      } catch (err) {
        errors.push(`Invalid JSON for --body: ${err instanceof Error ? err.message : String(err)}`);
        bodyJson = rawBodyOverride;
      }
    } else if (hasBodyProps) {
      bodyJson = JSON.stringify(bodyObj, null, 2);
    }

    if (bodyJson !== undefined) {
      headers.push({ name: 'Content-Type', value: 'application/json', sensitive: false });
    }

    const fullUrl = `${this.baseUrl}${resolvedPath.startsWith('/') ? '' : '/'}${resolvedPath}${queryPairs.length > 0 ? `?${queryPairs.join('&')}` : ''}`;
    const curlParts: string[] = [`curl -X ${matchedCommand.httpMethod}`, shellSingleQuote(fullUrl)];
    for (const h of headers) {
      if (h.sensitive && h.name === this.config.authHeader) {
        curlParts.push(`-H "${h.name}: ${h.value}"`);
      } else {
        curlParts.push(`-H ${shellSingleQuote(`${h.name}: ${h.value}`)}`);
      }
    }
    if (bodyJson !== undefined) {
      curlParts.push(`-d ${shellSingleQuote(bodyJson)}`);
    }

    const confirmationPrompt = matchedCommand.confirmation ?? null;
    if (confirmationPrompt && !forceFlag) {
      warnings.push(`Confirmation required before live execution (pass --force to bypass).`);
    }

    return {
      kind: 'dry-run',
      command: matchedCommand,
      errors,
      warnings,
      confirmationPrompt,
      forceBypassed: Boolean(confirmationPrompt && forceFlag),
      jsonFlag,
      jqExpr,
      http: {
        method: matchedCommand.httpMethod,
        url: fullUrl,
        hasUnresolvedPathParams,
        headers,
        ...(bodyJson !== undefined ? { bodyJson } : {}),
        curlSnippet: curlParts.join(' \\\n  '),
      },
      boundPositionals,
      boundOptions,
    };
  }

  private coerceOptionValue(spec: CliArgSpec, rawVal: string, errors: string[]): unknown {
    if (spec.isJsonValue) {
      try {
        return JSON.parse(rawVal);
      } catch (err) {
        errors.push(
          `Option "--${spec.kebabName}" expects valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
        return rawVal;
      }
    }
    if (spec.yargsType === 'number') {
      const n = Number(rawVal);
      if (Number.isNaN(n)) {
        errors.push(`Option "--${spec.kebabName}" expects a ${spec.scalarKind ?? 'number'}, got "${rawVal}".`);
        return rawVal;
      }
      if (spec.scalarKind === 'integer' && !Number.isInteger(n)) {
        errors.push(`Option "--${spec.kebabName}" expects an integer, got "${rawVal}".`);
      }
      return n;
    }
    if (spec.choices && spec.choices.length > 0 && !spec.choices.includes(rawVal)) {
      errors.push(`Invalid value "${rawVal}" for "--${spec.kebabName}". Allowed: ${spec.choices.join(', ')}`);
    }
    if (spec.yargsType === 'array') {
      return rawVal.includes(',') ? rawVal.split(',').map((s) => s.trim()) : [rawVal];
    }
    return rawVal;
  }

  getCompletions(input: string, cursorPos: number): CliCompletionItem[] {
    if (!this.rootNode) {
      return [];
    }
    const bin = this.config.binName;
    const beforeCursor = input.slice(0, cursorPos);
    const endsWithSpace = /\s$/.test(beforeCursor);
    const tokRes = tokenizeShellCommand(beforeCursor);
    const tokens = tokRes.tokens;

    const activeToken = endsWithSpace ? null : (tokens[tokens.length - 1] ?? null);
    const filterPrefix = (activeToken?.value ?? '').toLowerCase();
    const replaceStart = activeToken ? activeToken.start : cursorPos;
    const replaceEnd = cursorPos;
    const prevTokens = endsWithSpace ? tokens.map((t) => t.value) : tokens.slice(0, -1).map((t) => t.value);

    // Leading binName completion
    if (prevTokens.length === 0 || (prevTokens.length === 1 && prevTokens[0] === '$')) {
      if (bin.toLowerCase().startsWith(filterPrefix) && filterPrefix !== bin.toLowerCase()) {
        return [
          {
            label: bin,
            insertText: `${bin} `,
            kind: 'group',
            detail: `${bin} CLI root command`,
            replaceStart,
            replaceEnd,
          },
        ];
      }
    }

    let idx = 0;
    if (prevTokens[0] === '$' || prevTokens[0] === '>') {
      idx++;
    }
    if (prevTokens[idx] === bin) {
      idx++;
    }

    let curGroup = this.rootNode;
    let matchedCommand: CliCommandSpec | null = null;
    while (idx < prevTokens.length) {
      const tok = prevTokens[idx]!;
      if (tok.startsWith('-')) {
        break;
      }
      const child = curGroup.children.find((c) => c.kebabName === tok);
      if (child) {
        curGroup = child;
        idx++;
        continue;
      }
      const cmd = curGroup.commands.find((c) => c.subcommand === tok);
      if (cmd) {
        matchedCommand = cmd;
        idx++;
        break;
      }
      return [];
    }

    // Complete child groups + commands
    if (!matchedCommand) {
      const items: CliCompletionItem[] = [];
      for (const child of curGroup.children) {
        if (child.kebabName.toLowerCase().startsWith(filterPrefix)) {
          items.push({
            label: child.kebabName,
            insertText: `${child.kebabName} `,
            kind: 'group',
            detail: child.description.split('\n')[0]?.trim() || `${child.commands.length} command(s)`,
            replaceStart,
            replaceEnd,
          });
        }
      }
      for (const cmd of curGroup.commands) {
        if (cmd.subcommand.toLowerCase().startsWith(filterPrefix)) {
          items.push({
            label: cmd.subcommand,
            insertText: `${cmd.subcommand} `,
            kind: 'command',
            detail: `${cmd.httpMethod} ${cmd.pathTemplate}`,
            replaceStart,
            replaceEnd,
          });
        }
      }
      return items.slice(0, 30);
    }

    // Complete option values when previous token is `--flag`
    const lastPrev = prevTokens[prevTokens.length - 1];
    if (lastPrev && lastPrev.startsWith('--') && !lastPrev.includes('=')) {
      const flagSpec = matchedCommand.optionsByName.get(lastPrev.slice(2));
      if (flagSpec?.choices && flagSpec.choices.length > 0) {
        return flagSpec.choices
          .filter((c) => c.toLowerCase().startsWith(filterPrefix))
          .slice(0, 25)
          .map((choice) => ({
            label: choice,
            insertText: shellSingleQuote(choice),
            kind: 'choice' as const,
            detail: `enum choice for --${flagSpec.kebabName}`,
            replaceStart,
            replaceEnd,
          }));
      }
    }

    // Complete flags and positionals for matched command
    const usedFlags = new Set<string>();
    let filledPositionals = 0;
    for (let i = idx; i < prevTokens.length; i++) {
      const t = prevTokens[i]!;
      if (t.startsWith('--')) {
        const name = t.slice(2).split('=')[0]!;
        usedFlags.add(name);
        const sp = matchedCommand.optionsByName.get(name);
        if (sp && sp.yargsType !== 'boolean' && !t.includes('=')) {
          i++;
        }
      } else {
        filledPositionals++;
      }
    }

    const items: CliCompletionItem[] = [];
    if (!filterPrefix.startsWith('-') && filledPositionals < matchedCommand.positionals.length) {
      const nextPos = matchedCommand.positionals[filledPositionals]!;
      if (nextPos.choices && nextPos.choices.length > 0) {
        for (const c of nextPos.choices) {
          if (c.toLowerCase().startsWith(filterPrefix)) {
            items.push({
              label: c,
              insertText: shellSingleQuote(c),
              kind: 'choice',
              detail: `enum choice for <${nextPos.kebabName}>`,
              replaceStart,
              replaceEnd,
            });
          }
        }
      } else {
        const sample = sampleValueForArg(nextPos);
        items.push({
          label: `<${nextPos.kebabName}>`,
          insertText: shellSingleQuote(sample),
          kind: 'positional',
          detail: `${nextPos.typeDisplay} · ${nextPos.description || 'positional argument'}`,
          replaceStart,
          replaceEnd,
        });
      }
    }

    const sortedOptions = [...matchedCommand.options].sort(
      (a, b) => Number(b.required) - Number(a.required) || a.kebabName.localeCompare(b.kebabName),
    );
    for (const opt of sortedOptions) {
      if (opt.yargsType !== 'array' && usedFlags.has(opt.kebabName)) {
        continue;
      }
      const flagText = `--${opt.kebabName}`;
      if (!flagText.startsWith(filterPrefix)) {
        continue;
      }
      items.push({
        label: flagText,
        insertText: opt.yargsType === 'boolean' ? `${flagText} ` : `${flagText} `,
        kind: 'flag',
        detail: `${opt.required ? '[required] ' : ''}[${opt.typeDisplay}] ${opt.description}`.trim(),
        replaceStart,
        replaceEnd,
      });
    }

    const builtins: { flag: string; detail: string; show: boolean }[] = [
      { flag: '--body', detail: '[json] Raw JSON request body', show: !usedFlags.has('body') },
      { flag: '--json', detail: '[boolean] Format response as JSON', show: !usedFlags.has('json') },
      { flag: '--jq', detail: '[string] Filter JSON output with jq', show: !usedFlags.has('jq') },
      {
        flag: '--force',
        detail: '[boolean] Bypass confirmation prompt',
        show: Boolean(matchedCommand.confirmation) && !usedFlags.has('force'),
      },
      { flag: '--help', detail: '[boolean] Show command help', show: !usedFlags.has('help') },
    ];
    for (const b of builtins) {
      if (b.show && b.flag.startsWith(filterPrefix)) {
        items.push({
          label: b.flag,
          insertText: `${b.flag} `,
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
