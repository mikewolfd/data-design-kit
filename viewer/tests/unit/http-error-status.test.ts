import assert from 'node:assert/strict';
import test from 'node:test';
import { withApi } from '../../src/server/http';
import { fail } from '../../src/server/shared';

test('withApi returns 502 internal_error on unexpected exceptions without mislabeling as 409', async () => {
  const res = await withApi(async () => {
    throw new Error('upstream stream reset');
  });
  assert.equal(res.status, 502);
  const body = (await res.json()) as { error: { code: string } };
  assert.equal(body.error.code, 'internal_error');
});

test('withApi preserves explicit 409 catalog_mismatch and 403 disclosure_refused errors', async () => {
  const mismatch = await withApi(async () => {
    fail('catalog_mismatch', 'Catalog digest mismatch.', 409);
  });
  assert.equal(mismatch.status, 409);
  assert.equal(
    ((await mismatch.json()) as { error: { code: string } }).error.code,
    'catalog_mismatch',
  );

  const refused = await withApi(async () => {
    fail('disclosure_refused', 'Withheld.', 403);
  });
  assert.equal(refused.status, 403);
  assert.equal(
    ((await refused.json()) as { error: { code: string } }).error.code,
    'disclosure_refused',
  );
});

test('withApi preserves 400 invalid_json on SyntaxError', async () => {
  const res = await withApi(async () => {
    throw new SyntaxError('Unexpected token');
  });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'invalid_json');
});
