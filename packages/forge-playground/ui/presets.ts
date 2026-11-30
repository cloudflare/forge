// Built-in Replacement Node / Conflict Scenarios and Custom TypeScript Plugin Presets.

export interface PatchScenario {
  readonly id: string;
  readonly label: string;
  readonly badge: 'diff' | 'bundle' | 'conflict' | 'hoist';
  readonly description: string;
  readonly hint: string;
  readonly json: string;
}

export const PATCH_SCENARIOS: ReadonlyArray<PatchScenario> = [
  {
    id: 'schema-patch',
    label: 'Schema Patch (abuse-reports_AbuseReport -> SDK Diff)',
    badge: 'diff',
    description:
      "Replaces the `abuse-reports_AbuseReport` schema in the full Cloudflare baseline, adding `priority_tier` and `assigned_reviewer` fields and showing the exact Before/After TypeScript & Cap'n Web SDK diff.",
    hint: 'abuse-reports_AbuseReport',
    json: JSON.stringify(
      {
        'abuse-reports_AbuseReport': {
          type: 'object',
          description: 'An abuse report submitted to Cloudflare Trust & Safety.',
          required: ['id', 'cdate', 'domain', 'type', 'status', 'mitigation_summary', 'priority_tier'],
          properties: {
            cdate: {
              description: 'Creation date of report in RFC 3339 format.',
              type: 'string',
            },
            domain: {
              description: 'Domain that relates to the report.',
              type: 'string',
            },
            id: {
              description: 'Public facing ID of abuse report, aka abuse_rand.',
              type: 'string',
            },
            priority_tier: {
              description: 'Escalation priority tier assigned to the abuse report (added in Playground).',
              type: 'string',
              enum: ['standard', 'elevated', 'critical'],
            },
            assigned_reviewer: {
              description: 'Trust & Safety reviewer handle (added in Playground).',
              type: 'string',
            },
            justification: {
              description: 'Justification for the report.',
              type: 'string',
            },
            mitigation_summary: {
              $ref: '#/components/schemas/abuse-reports_MitigationSummary',
            },
            original_work: {
              description: 'Original work / Targeted brand in the alleged abuse.',
              type: 'string',
            },
            status: {
              $ref: '#/components/schemas/abuse-reports_ReportStatus',
            },
            submitter: {
              $ref: '#/components/schemas/abuse-reports_SubmitterDetails',
            },
            type: {
              $ref: '#/components/schemas/abuse-reports_ReportType',
            },
            urls: {
              type: 'array',
              items: {
                type: 'string',
              },
            },
          },
        },
      },
      null,
      2,
    ),
  },
  {
    id: 'service-bundle',
    label: 'Service Bundle (x-public-prefix: abuse-reports)',
    badge: 'bundle',
    description:
      'Patches a service bundle with `info.x-public-prefix: "abuse-reports"`, automatically rewriting unprefixed `#/components/schemas/AbuseReport` refs to `abuse-reports_AbuseReport` and adding a new `escalate` endpoint.',
    hint: '',
    json: JSON.stringify(
      {
        openapi: '3.0.3',
        info: {
          title: 'Abuse Report API',
          version: '1.1.0',
          'x-public-prefix': 'abuse-reports',
        },
        paths: {
          '/accounts/{account_id}/abuse-reports/{report_id}/escalate': {
            post: {
              operationId: 'EscalateAbuseReport',
              summary: 'Escalate an abuse report for priority Trust & Safety review.',
              'x-forge-group-name': ['abuse_reports'],
              'x-forge-method-name': 'escalate',
              parameters: [
                {
                  name: 'account_id',
                  in: 'path',
                  required: true,
                  schema: { type: 'string' },
                },
                {
                  name: 'report_id',
                  in: 'path',
                  required: true,
                  schema: { type: 'string' },
                },
              ],
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['reason', 'severity'],
                      properties: {
                        reason: { type: 'string', description: 'Escalation reason.' },
                        severity: {
                          type: 'string',
                          enum: ['high', 'critical'],
                          description: 'Requested escalation severity.',
                        },
                      },
                    },
                  },
                },
              },
              responses: {
                '200': {
                  description: 'Escalated abuse report details.',
                  content: {
                    'application/json': {
                      schema: {
                        $ref: '#/components/schemas/SubmittedAbuseReportDetailResponse',
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      null,
      2,
    ),
  },
  {
    id: 'conflict-method-schema',
    label: 'Conflict Check (Duplicate Method, Schema & Broken $ref)',
    badge: 'conflict',
    description:
      'Demonstrates full-picture conflict detection: (1) an endpoint whose `(x-forge-group-name, x-forge-method-name)` collides with an existing baseline endpoint, (2) a schema `aaa_audit_logs` colliding with `aaa_audit-logs`, and (3) an unresolved `$ref`.',
    hint: '',
    json: JSON.stringify(
      {
        paths: {
          '/accounts/{account_id}/logs/audit/v2': {
            get: {
              operationId: 'audit_logs_list_v2_collision',
              summary: 'Collides with existing `accounts.logs.audit.list` in the baseline',
              'x-forge-group-name': ['accounts', 'logs', 'audit'],
              'x-forge-method-name': 'list',
              'x-forge-require-confirmation': 'List audit logs v2?',
              parameters: [
                {
                  name: 'account_id',
                  in: 'path',
                  required: true,
                  schema: { type: 'string' },
                },
                {
                  name: 'accountId',
                  in: 'query',
                  required: false,
                  schema: { type: 'string' },
                },
              ],
              responses: {
                '200': {
                  description: 'Audit logs v2 response',
                  content: {
                    'application/json': {
                      schema: {
                        $ref: '#/components/schemas/non_existent_audit_schema',
                      },
                    },
                  },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            aaa_audit_logs: {
              type: 'object',
              description: 'Collides with existing `aaa_audit-logs` in the baseline after PascalCase normalization.',
              properties: {
                notification_url: { type: 'string' },
                notificationUrl: { type: 'string' },
              },
            },
          },
        },
      },
      null,
      2,
    ),
  },
  {
    id: 'model-hoist',
    label: 'Cross-Group Model Hoisting (Shared Schema)',
    badge: 'hoist',
    description:
      'Adds a `zones` endpoint that references `abuse-reports_MitigationType` (previously only used inside `abuseReports`). Forge automatically hoists the shared model to root `models.ts` and highlights the scope shift.',
    hint: '',
    json: JSON.stringify(
      {
        paths: {
          '/zones/{zone_id}/abuse-mitigations': {
            get: {
              operationId: 'zones_get_abuse_mitigations',
              summary: 'List active abuse mitigations affecting a zone.',
              'x-forge-group-name': ['zones'],
              'x-forge-method-name': 'list_abuse_mitigations',
              parameters: [
                {
                  name: 'zone_id',
                  in: 'path',
                  required: true,
                  schema: { type: 'string' },
                },
              ],
              responses: {
                '200': {
                  description: 'Active mitigation types on this zone.',
                  content: {
                    'application/json': {
                      schema: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/abuse-reports_MitigationType',
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      null,
      2,
    ),
  },
];

export interface CustomPluginPreset {
  readonly id: string;
  readonly label: string;
  readonly code: string;
}

export const CUSTOM_PLUGIN_PRESETS: ReadonlyArray<CustomPluginPreset> = [
  {
    id: 'routes-and-models',
    label: 'Route Matrix & TypeScript Client (`@cloudflare/forge/ts`)',
    code: `import { definePlugin } from '@cloudflare/forge/plugin';
import { file, ident, join, module } from '@cloudflare/forge/ts';

 export const { generate } = definePlugin({
   generate(forge) {
     const files = [];
     const nonRootGroups = forge.groups.filter((g) => g.parent !== undefined);
     const rootModels = forge.groups[0]?.models ?? [];
     const index = file('INDEX.md');
     index\`# \${forge.description ? forge.description.split('\\n')[0] : 'API'} (v\${forge.version})\`;
     index\`\`;
     index\`- **Base URL:** \\\`\${forge.baseUrl || 'https://api.cloudflare.com/client/v4'}\\\`\`;
     index\`- **Total Groups:** \${nonRootGroups.length}\`;
     index\`- **Top-Level Shared Models:** \${rootModels.length}\`;
     files.push(index);

    for (const group of forge.groups) {
      if (group.methods.length === 0) continue;
      const isRoot = group.parent === undefined;
      const dir = module.group(group);
      const f = file(dir.sub('routes.ts'));
      f.doc(\`Route table for \${isRoot ? 'root API' : group.path.map((n) => n.camel()).join('.')}\`);
      f\`export const ROUTES = {\`;
      f.indent(() => {
        for (const m of group.methods) {
          const avail = m.availability ? \` [\${m.availability}]\` : '';
          f\`\${m.name.camel()}: { method: '\${m.httpMethod}', path: '\${m.path}', summary: \${JSON.stringify(m.summary + avail)} },\`;
        }
      });
      f\`} as const;\`;
      files.push(f);
    }
    return files;
  },
});`,
  },
  {
    id: 'zod-schemas',
    label: 'Zod Schema Generator (`@cloudflare/forge/plugin`)',
    code: `import { definePlugin } from '@cloudflare/forge/plugin';
import { file, ident, join, module } from '@cloudflare/forge/ts';

const z = module('zod').ident('z');

function zodExpr(ty, ownerModule) {
  switch (ty.kind) {
    case 'scalar':
      switch (ty.scalar) {
        case 'string':
          return [z, '.string()'];
        case 'uuid':
          return [z, '.string().uuid()'];
        case 'date-time':
          return [z, '.string().datetime()'];
        case 'boolean':
          return [z, '.boolean()'];
        case 'number':
          return [z, '.number()'];
        case 'null':
          return [z, '.null()'];
        default:
          return [z, '.unknown()'];
      }
    case 'enum': {
      if (ty.values.length === 0) return [z, '.never()'];
      if (ty.values.every((v) => typeof v === 'string')) {
        return [z, '.enum([', join(', ', ty.values.map((v) => JSON.stringify(v))), '])'];
      }
      if (ty.values.length === 1) {
        return [z, '.literal(', JSON.stringify(ty.values[0]), ')'];
      }
      return [z, '.union([', join(', ', ty.values.map((v) => [z, '.literal(', JSON.stringify(v), ')'])), '])'];
    }
    case 'array':
      return [z, '.array(', zodExpr(ty.elem, ownerModule), ')'];
    case 'model': {
       const targetDir = module.group(ty.model.group);
       const schemaIdent = targetDir.sub('schemas.ts').ident(\`\${ty.model.name.pascal()}Schema\`);
       return [z, '.lazy(() => ', schemaIdent, ')'];
     }
     case 'object': {
       if (ty.fields.length === 0) return [z, '.record(', z, '.string(), ', z, '.unknown())'];
      const parts = ty.fields.slice(0, 20).map((field) => {
        const expr = zodExpr(field.type, ownerModule);
        return [JSON.stringify(field.wireName), ': ', field.required ? expr : [expr, '.optional()']];
      });
      return [z, '.object({ ', join(', ', parts), ' })'];
    }
    default:
      return [z, '.unknown()'];
  }
}

function writeModels(mod, models) {
  if (models.length === 0) return [];
  const f = file(mod);
  for (const m of models) {
    const schemaName = f.ident(\`\${m.name.pascal()}Schema\`);
    f.doc(m.description);
    f\`export const \${schemaName} = \${zodExpr(m.type, mod)};\`;
    f\`\`;
  }
  return [f];
}

 export const { generate } = definePlugin({
   generate(forge) {
     const files = [];
     for (const group of forge.groups) {
       files.push(...writeModels(module.group(group).sub('schemas.ts'), group.models));
     }
     return files;
   },
 });`,
  },
  {
    id: 'deprecation-auditor',
    label: 'Deprecation & Confirmation Auditor (Markdown Report)',
    code: `import { definePlugin } from '@cloudflare/forge/plugin';

export const { generate } = definePlugin({
  generate(forge) {
    const deprecatedMethods = [];
    const confirmationMethods = [];
    const hiddenMethods = [];

     for (const g of forge.groups) {
       const gPath = g.path.map((n) => n.camel()).join('.');
       for (const m of g.methods) {
         const fullName = gPath ? \`\${gPath}.\${m.name.camel()}\` : m.name.camel();
         if (m.deprecated) {
           deprecatedMethods.push(\`| \\\`\${fullName}\\\` | \\\`\${m.httpMethod} \${m.path}\\\` | \${m.availability ?? 'deprecated'} |\`);
         }
         if (m.confirmation !== undefined) {
           confirmationMethods.push(\`| \\\`\${fullName}\\\` | \\\`\${m.httpMethod} \${m.path}\\\` | \${m.confirmation || '(default prompt)'} |\`);
         }
         if (m.hidden) {
           hiddenMethods.push(\`| \\\`\${fullName}\\\` | \\\`\${m.httpMethod} \${m.path}\\\` |\`);
         }
       }
     }

    const lines = [
      '# Forge API Governance & Surface Audit',
      '',
      \`- **Deprecated Methods:** \${deprecatedMethods.length}\`,
      \`- **Confirmation-Gated Methods (\\\`x-forge-require-confirmation\\\`):** \${confirmationMethods.length}\`,
      \`- **Hidden CLI Methods (\\\`x-forge-hidden\\\`):** \${hiddenMethods.length}\`,
      '',
      '## Confirmation-Gated Methods',
      '| SDK Method | HTTP Endpoint | Confirmation Prompt |',
      '|---|---|---|',
      ...confirmationMethods.slice(0, 100),
      '',
      '## Hidden CLI Methods',
      '| SDK Method | HTTP Endpoint |',
      '|---|---|',
      ...hiddenMethods.slice(0, 100),
      '',
      '## Deprecated Methods (First 100)',
      '| SDK Method | HTTP Endpoint | Availability |',
      '|---|---|---|',
      ...deprecatedMethods.slice(0, 100),
    ];
    return [{ path: 'AUDIT_REPORT.md', content: lines.join('\\n') }];
  },
});
`,
  },
];
