import { execFileSync } from 'node:child_process';
import { test } from 'vitest';

test('schema default formats work without runtime code generation', () => {
  // Run just this visitor. Redocly itself compiles schemas during normal linting.
  execFileSync(process.execPath, ['--disallow-code-generation-from-strings', '--input-type=module'], {
    cwd: import.meta.dirname,
    input: `
      import assert from 'node:assert/strict';
      import { validSchemaDefaultFormats } from '../rules/valid-schema-default-formats.ts';

      const visitor = validSchemaDefaultFormats.rule();
      const reports = [];
      const ctx = { location: { child: key => key }, report: problem => reports.push(problem) };
      visitor.Schema({ type: 'string', format: 'date-time', default: 'tomorrow' }, ctx);
      assert.equal(reports.length, 1);
      assert.equal(reports[0].location, 'default');
    `,
  });
});
