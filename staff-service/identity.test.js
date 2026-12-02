import assert from 'node:assert/strict';
import { validateHeaderValue } from 'node:http';
import test from 'node:test';
import { identityHeaders } from './identity.js';

// The verifier's 204 names who passed, for the Terminal to use in place of its own passwords, only when
// TEAM_TERMINAL_IDENTITY is 'on'. Node refuses raw non-ASCII header values, which would turn a pass into a failure.
test('the verifier names who passed only when switched on, in header values Node accepts', () => {
  const who = { uid: 'fictional-uid-1', role: 'board-admin', name: '  Zoë Ñúñez-Łukasz 王 ' };
  assert.deepEqual(identityHeaders(who, undefined), {});
  assert.deepEqual(identityHeaders(who, 'off'), {});
  const headers = identityHeaders(who, 'on');
  assert.deepEqual(Object.keys(headers), ['X-Team-User', 'X-Team-Role', 'X-Team-Name']);
  assert.equal(headers['X-Team-User'], 'fictional-uid-1');
  assert.equal(headers['X-Team-Role'], 'board-admin');
  assert.equal(decodeURIComponent(headers['X-Team-Name']), 'Zoë Ñúñez-Łukasz 王');
  for (const [name, value] of Object.entries(headers)) assert.doesNotThrow(() => validateHeaderValue(name, value));
  assert.equal(decodeURIComponent(identityHeaders({ ...who, name: 'x'.repeat(300) }, 'on')['X-Team-Name']).length, 120);
  assert.equal(identityHeaders({ uid: 'u', role: 'staff' }, 'on')['X-Team-Name'], '');
  assert.equal(identityHeaders({ uid: 'u', role: 'staff', name: '\uD800' }, 'on')['X-Team-Name'], '', 'an unencodable name is left out');
  for (const bad of [null, { ...who, role: 'admin' }, { ...who, uid: '' }, { ...who, uid: 7 }]) assert.deepEqual(identityHeaders(bad, 'on'), {});
});
