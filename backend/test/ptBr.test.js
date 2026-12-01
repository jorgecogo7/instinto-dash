const test = require('node:test');
const assert = require('node:assert');
const pt = require('../src/lib/ptBr');

test('Meta: usa error_user_msg em português quando vem', () => {
  assert.strictEqual(pt.metaErrorPt({ code: 100, raw: 'Invalid parameter', error_user_title: 'Público pequeno', error_user_msg: 'Aumente o público.' }), 'Público pequeno: Aumente o público.');
});
test('Meta: nunca devolve o texto cru em inglês', () => {
  const m = pt.metaErrorPt({ code: 999999, raw: 'An unknown error has occurred.' });
  assert.ok(!pt.looksEnglish(m), m);
  assert.ok(/Meta/.test(m));
  assert.ok(!pt.looksEnglish(pt.metaErrorPt({ code: 100, raw: '(#100) Tried accessing nonexisting field (foo)' })));
  assert.ok(/token/.test(pt.metaErrorPt({ code: 190, raw: 'Error validating access token: Session has expired' })));
});
test('Google: traduz pelo errorCode e pelo status', () => {
  const j = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission', details: [{ errors: [{ errorCode: { authorizationError: 'USER_PERMISSION_DENIED' }, message: "User doesn't have permission to access customer." }] }] } };
  assert.match(pt.googleErrorPt(j), /MCC/);
  assert.match(pt.googleErrorPt({ error: { status: 'UNAVAILABLE', message: 'The service is currently unavailable.' } }), /fora do ar/);
  const m = pt.googleErrorPt({ error: { code: 400, message: 'Request contains an invalid argument.' } });
  assert.ok(!pt.looksEnglish(m), m);
});
test('Google OAuth: invalid_grant em português', () => {
  assert.match(pt.googleOauthErrorPt({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }), /expirou/);
});
test('looksEnglish não marca texto em português', () => {
  assert.strictEqual(pt.looksEnglish('A conta de anúncios não está ativa'), false);
  assert.strictEqual(pt.looksEnglish('Invalid OAuth access token'), true);
});
