import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parse } from '../plugin/index.js';

/** A document with a group, a method with path and query parameters and a body, and a model. */
const pets = {
  openapi: '3.1.0',
  info: { title: 'Pets', version: '2' },
  servers: [{ url: 'https://api.example.com/v1' }],
  paths: {
    '/pets/{pet_id}': {
      patch: {
        'x-forge-group-name': 'pets',
        'x-forge-method-name': 'update',
        'x-forge-availability': 'beta',
        'x-example': { a: [1, 2] },
        summary: 'Update a pet',
        parameters: [
          { name: 'pet_id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'notify', in: 'query', schema: { type: 'boolean' } },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
        },
        responses: {
          200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } },
          404: { description: 'missing' },
        },
      },
    },
  },
  components: {
    schemas: {
      Pet: {
        description: 'A pet.',
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' }, age: { type: 'integer', format: 'int32' } },
      },
    },
  },
};

/** A document with one method, `GET /` in `group`. */
function oneMethod(group, version = '1') {
  return {
    openapi: '3.1.0',
    info: { title: group, version },
    paths: {
      '/': {
        get: { 'x-forge-group-name': group, 'x-forge-method-name': 'get', responses: { 200: { description: 'ok' } } },
      },
    },
  };
}

test('parse reads a document into the forge plugins see', () => {
  const forge = parse(JSON.stringify(pets));

  assert.equal(forge.version, '2');
  assert.equal(forge.baseUrl, 'https://api.example.com/v1');
  // The root, which every other group is inside, comes first.
  assert.deepEqual(
    forge.groups.map((group) => group.path.map((name) => name.kebab()).join('.')),
    ['', 'pets'],
  );
  const [method] = forge.groups[1].methods;
  assert.equal(method.name.camel(), 'update');
  assert.equal(method.httpMethod, 'PATCH');
  assert.equal(method.path, '/pets/{pet_id}');
  assert.equal(method.summary, 'Update a pet');
  assert.equal(method.availability, 'beta');
  assert.deepEqual(method.extension('x-example'), { a: [1, 2] });
  assert.deepEqual(
    method.responses.map((r) => r.status),
    ['200'],
  );
  assert.deepEqual(
    method.errors.map((r) => r.status),
    ['404'],
  );

  const body = method.body?.json?.type;
  assert.equal(body?.kind, 'model');
  assert.equal(body.model.schemaName, 'Pet');
  assert.equal(body.model.description, 'A pet.');
  assert.deepEqual(
    body.model.type.fields.map((f) => [f.wireName, f.required, f.type]),
    [
      ['name', true, { kind: 'scalar', scalar: 'string' }],
      ['age', false, { kind: 'scalar', scalar: 'number', number: 'int32' }],
    ],
  );
});

test('each part keeps the extensions of the objects it comes from', () => {
  const forge = parse(
    JSON.stringify({
      openapi: '3.1.0',
      'x-document': 'document',
      info: { title: 't', version: '1', 'x-info': 'info' },
      paths: {
        '/a': {
          post: {
            'x-forge-group-name': 'a',
            'x-forge-method-name': 'create',
            parameters: [{ name: 'q', in: 'query', 'x-param': 'q', schema: { type: 'string', 'x-param': 'schema' } }],
            requestBody: {
              'x-body': 'body',
              content: { 'application/json': { 'x-media': 'request', schema: { $ref: '#/components/schemas/A' } } },
            },
            responses: { 200: { description: 'ok', 'x-response': 'ok' } },
          },
        },
      },
      components: {
        schemas: {
          A: {
            type: 'object',
            'x-model': 'A',
            properties: { b: { 'x-field': 'b', allOf: [{ type: 'string', 'x-field': 'member' }] } },
          },
        },
      },
    }),
  );

  assert.deepEqual(forge.extensions, [
    ['x-document', 'document'],
    ['x-info', 'info'],
  ]);
  assert.equal(forge.extension('x-info'), 'info');
  const [method] = forge.groups[1].methods;
  // The request is the parameters and the body, intersected.
  const [q] = method.request.members[0].fields;
  assert.deepEqual(q.extensions, [
    ['x-param', 'q'],
    ['x-param', 'schema'],
  ]);
  assert.equal(q.extension('x-param'), 'q');
  assert.equal(method.body.extension('x-body'), 'body');
  assert.deepEqual(method.body.json.extensions, [['x-media', 'request']]);
  assert.equal(method.body.json.extension('x-missing'), undefined);
  assert.deepEqual(method.responses[0].extensions, [['x-response', 'ok']]);
  const model = method.body.json.type.model;
  assert.deepEqual(model.extensions, [['x-model', 'A']]);
  assert.equal(model.extension('x-model'), 'A');
  const [b] = model.type.fields;
  assert.deepEqual(b.extensions, [
    ['x-field', 'b'],
    ['x-field', 'member'],
  ]);
  assert.equal(b.extension('x-field'), 'b');
});

test('the parameters of a method say where they are sent', () => {
  const forge = parse(JSON.stringify(pets));
  const [method] = forge.groups[1].methods;

  // The request is the parameters and the body, intersected.
  const request = method.request;
  assert.equal(request?.kind, 'intersection');
  const params = request.members[0];
  assert.equal(params.kind, 'object');
  assert.deepEqual(
    params.fields.map((field) => [field.wireName, method.location(field)]),
    [
      ['pet_id', { in: 'path' }],
      ['notify', { in: 'query', exploded: true }],
    ],
  );
  assert.deepEqual(params.fields[0].type, { kind: 'scalar', scalar: 'uuid' });
});

test('a part read twice is the same object', () => {
  const forge = parse(JSON.stringify(pets));
  const method = forge.groups[1].methods[0];
  assert.equal(forge.groups[1].methods[0], method);
  assert.equal(method.group, forge.groups[1]);
  assert.equal(method.group.parent, forge.groups[0]);
  assert.equal(method.body?.json?.type.model, method.responses[0].json?.type.model);
});

test('a document forge does not read throws with forge’s message', () => {
  assert.throws(() => parse(JSON.stringify({ openapi: '2.0' })), {
    name: 'Error',
    message: /only OpenAPI 3\.0, 3\.1 and 3\.2/,
  });
  assert.throws(() => parse('{'), Error);
  assert.throws(
    () =>
      parse(
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 't', version: '1' },
          paths: {
            '/a': { get: { 'x-forge-group-name': 'g', 'x-forge-method-name': 'get', responses: {} } },
            '/b': { get: { 'x-forge-group-name': 'g', 'x-forge-method-name': 'get', responses: {} } },
          },
        }),
      ),
    /method "get" is also GET \/a in the same group/,
  );
});

/** {@link pets}, written as YAML is usually written. */
const petsYaml = `# The pet store.
openapi: 3.1.0
info:
  title: Pets
  version: "2"
servers:
  - url: https://api.example.com/v1
paths:
  /pets/{pet_id}:
    patch:
      x-forge-group-name: pets
      x-forge-method-name: update
      x-forge-availability: beta
      x-example: {a: [1, 2]}
      summary: Update a pet
      parameters:
        - {name: pet_id, in: path, required: true, schema: {type: string, format: uuid}}
        - {name: notify, in: query, schema: {type: boolean}}
      requestBody:
        required: true
        content:
          application/json:
            schema: &pet {$ref: "#/components/schemas/Pet"}
      responses:
        200:
          description: ok
          content:
            application/json:
              schema: *pet
        404:
          description: missing
components:
  schemas:
    Pet:
      description: A pet.
      type: object
      required: [name]
      properties:
        name: {type: string}
        age: {type: integer, format: int32}
`;

test('parse accepts flow YAML after a JSON prefix', () => {
  const flow = JSON.stringify(pets).replace('"paths":', 'paths: ');
  assert.notEqual(flow, JSON.stringify(pets));
  assert.equal(parse(flow).groups[1].methods[0].name.camel(), 'update');
});

test('parse reads YAML as it reads the same document in JSON', () => {
  const yaml = parse(petsYaml);
  const json = parse(JSON.stringify(pets));

  const [method] = yaml.groups[1].methods;
  assert.equal(yaml.version, '2');
  assert.equal(method.name.camel(), 'update');
  assert.deepEqual(method.extension('x-example'), { a: [1, 2] });
  assert.deepEqual(
    method.responses.map((r) => r.status),
    ['200'],
  );
  assert.deepEqual(
    method.errors.map((r) => r.status),
    ['404'],
  );
  assert.equal(method.body?.json?.type.model.schemaName, 'Pet');
  const fields = (forge) =>
    forge.groups[1].methods[0].body.json.type.model.type.fields.map((f) => [f.wireName, f.required, f.type]);
  assert.deepEqual(fields(yaml), fields(json));
});

test('a YAML error says where it is', () => {
  assert.throws(() => parse('openapi: 3.1.0\npaths:\n  /a:\n    get: {\n'), {
    name: 'Error',
    message: "unclosed bracket '{' at line 4, column 10",
  });
  assert.throws(() => parse(petsYaml.replace('required: true\n        content', 'required: yes\n        content')), {
    message: 'invalid boolean (strict mode expects true/false) at line 20, column 19',
  });
});

test('documents parsed side by side stay apart', () => {
  const a = parse(JSON.stringify(oneMethod('alpha', '1')));
  const b = parse(JSON.stringify(oneMethod('beta', '2')));
  assert.deepEqual([a.version, a.groups[1].name.kebab()], ['1', 'alpha']);
  assert.deepEqual([b.version, b.groups[1].name.kebab()], ['2', 'beta']);
});
