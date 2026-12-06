// Built-in OpenAPI 3.x Scenarios and Custom TypeScript Plugin Presets.

export interface PatchScenario {
  readonly id: string;
  readonly label: string;
  readonly badge: 'spec' | 'diff' | 'conflict' | 'hoist';
  readonly description: string;
  readonly hint: string;
  /** Optional inline Before baseline spec JSON. When omitted, scenario runs in standalone mode. */
  readonly baselineJson?: string;
  readonly json: string;
}

const PETSTORE_V1_BASELINE = JSON.stringify(
  {
    openapi: '3.0.3',
    info: { title: 'Petstore API', version: '1.0.0' },
    servers: [{ url: 'https://api.example.com/v1' }],
    'x-forge-commands': {
      pets: { description: 'Pet inventory commands' },
      orders: { description: 'Store order commands' },
    },
    paths: {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: 'List all pets',
          'x-forge-group-name': ['pets'],
          'x-forge-method-name': 'list',
          parameters: [
            {
              name: 'limit',
              in: 'query',
              description: 'Maximum number of pets to return',
              required: false,
              schema: { type: 'integer', maximum: 100 },
            },
          ],
          responses: {
            '200': {
              description: 'A paged list of pets',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PetList' },
                },
              },
            },
          },
        },
        post: {
          operationId: 'createPet',
          summary: 'Create a new pet',
          'x-forge-group-name': ['pets'],
          'x-forge-method-name': 'create',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreatePetRequest' },
              },
            },
          },
          responses: {
            '201': {
              description: 'Created pet',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Pet' },
                },
              },
            },
          },
        },
      },
      '/pets/{pet_id}': {
        get: {
          operationId: 'getPet',
          summary: 'Get a pet by ID',
          'x-forge-group-name': ['pets'],
          'x-forge-method-name': 'get',
          parameters: [
            {
              name: 'pet_id',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': {
              description: 'Pet details',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Pet' },
                },
              },
            },
          },
        },
      },
      '/orders': {
        get: {
          operationId: 'listOrders',
          summary: 'List store orders',
          'x-forge-group-name': ['orders'],
          'x-forge-method-name': 'list',
          responses: {
            '200': {
              description: 'Order list',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/Order' },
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
        PetTag: {
          type: 'object',
          description: 'Reusable tag attached to pets',
          required: ['key', 'value'],
          properties: {
            key: { type: 'string' },
            value: { type: 'string' },
          },
        },
        Pet: {
          type: 'object',
          required: ['id', 'name', 'status'],
          properties: {
            id: { type: 'string', description: 'Unique pet identifier' },
            name: { type: 'string', description: 'Display name of the pet' },
            status: { type: 'string', enum: ['available', 'pending', 'adopted'] },
            tags: {
              type: 'array',
              items: { $ref: '#/components/schemas/PetTag' },
            },
          },
        },
        CreatePetRequest: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', description: 'Name for the new pet' },
            status: { type: 'string', enum: ['available', 'pending'] },
          },
        },
        PetList: {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              items: { $ref: '#/components/schemas/Pet' },
            },
            next_cursor: { type: 'string' },
          },
        },
        Order: {
          type: 'object',
          required: ['id', 'pet_id', 'status'],
          properties: {
            id: { type: 'string' },
            pet_id: { type: 'string' },
            status: { type: 'string', enum: ['placed', 'approved', 'delivered'] },
          },
        },
      },
    },
  },
  null,
  2,
);

export const PATCH_SCENARIOS: ReadonlyArray<PatchScenario> = [
  {
    id: 'petstore-standalone',
    label: 'Petstore API (Standalone OpenAPI 3.0)',
    badge: 'spec',
    description: 'Standalone OpenAPI 3.0.3 spec with pets and orders groups, path/query params, and shared schemas.',
    hint: '',
    json: PETSTORE_V1_BASELINE,
  },
  {
    id: 'schema-patch',
    label: 'Schema & Endpoint Diff (Petstore v1 -> v2)',
    badge: 'diff',
    description:
      'Patches the Petstore baseline by adding breed/vaccinated fields to Pet and introducing POST /pets/{pet_id}/adopt.',
    hint: 'Pet',
    baselineJson: PETSTORE_V1_BASELINE,
    json: JSON.stringify(
      {
        paths: {
          '/pets/{pet_id}/adopt': {
            post: {
              operationId: 'adoptPet',
              summary: 'Adopt an available pet',
              'x-forge-group-name': ['pets'],
              'x-forge-method-name': 'adopt',
              parameters: [
                {
                  name: 'pet_id',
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
                      required: ['adopter_name'],
                      properties: {
                        adopter_name: { type: 'string', description: 'Name of the adopter' },
                        notes: { type: 'string', description: 'Optional adoption notes' },
                      },
                    },
                  },
                },
              },
              responses: {
                '200': {
                  description: 'Updated pet marked as adopted',
                  content: {
                    'application/json': {
                      schema: { $ref: '#/components/schemas/Pet' },
                    },
                  },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            Pet: {
              type: 'object',
              required: ['id', 'name', 'status', 'vaccinated'],
              properties: {
                id: { type: 'string', description: 'Unique pet identifier' },
                name: { type: 'string', description: 'Display name of the pet' },
                breed: { type: 'string', description: 'Breed name (added in v2)' },
                vaccinated: { type: 'boolean', description: 'Whether vaccinations are up to date (added in v2)' },
                status: { type: 'string', enum: ['available', 'pending', 'adopted'] },
                tags: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/PetTag' },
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
      'Demonstrates full-picture conflict detection: a duplicate pets.list method, a PascalCase schema collision (pet_list vs PetList), and an unresolved $ref.',
    hint: '',
    baselineJson: PETSTORE_V1_BASELINE,
    json: JSON.stringify(
      {
        paths: {
          '/v2/pets': {
            get: {
              operationId: 'listPetsV2',
              summary: 'Collides with existing pets.list method',
              'x-forge-group-name': ['pets'],
              'x-forge-method-name': 'list',
              responses: {
                '200': {
                  description: 'Pet list v2 response',
                  content: {
                    'application/json': {
                      schema: { $ref: '#/components/schemas/MissingPetEnvelope' },
                    },
                  },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            pet_list: {
              type: 'object',
              description: 'Collides with existing PetList in the baseline after PascalCase normalization.',
              properties: {
                total: { type: 'integer' },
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
      'Adds an orders endpoint referencing PetTag (previously used only in pets). Forge automatically hoists PetTag to root models.ts.',
    hint: '',
    baselineJson: PETSTORE_V1_BASELINE,
    json: JSON.stringify(
      {
        paths: {
          '/orders/{order_id}/tags': {
            get: {
              operationId: 'listOrderTags',
              summary: 'List tags associated with an order',
              'x-forge-group-name': ['orders'],
              'x-forge-method-name': 'listTags',
              parameters: [
                {
                  name: 'order_id',
                  in: 'path',
                  required: true,
                  schema: { type: 'string' },
                },
              ],
              responses: {
                '200': {
                  description: 'Tags attached to the order',
                  content: {
                    'application/json': {
                      schema: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/PetTag' },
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
     index\`- **Base URL:** \\\`\${forge.baseUrl || 'https://api.example.com/v1'}\\\`\`;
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
