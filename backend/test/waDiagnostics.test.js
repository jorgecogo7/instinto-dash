const test = require('node:test');
const assert = require('node:assert');
const { diagnose } = require('../src/services/waDiagnostics');

const json = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });

test('diagnóstico sem token não chama a Meta', async () => {
  let called = 0;
  const out = await diagnose({ wabaId: '931', phoneNumberId: '952' }, { token: '', appId: '1', appSecret: 's', fetch: async () => { called++; }, clientIdForPhoneNumber: async () => null });
  assert.equal(out.tokenConfigured, false);
  assert.equal(called, 0);
});

test('diagnóstico com acesso nunca devolve o token', async () => {
  const secret = 'EAAG-segredo-123';
  const fetchImpl = async (url) => {
    if (url.includes('debug_token')) return json({ data: { is_valid: true, type: 'SYSTEM_USER', app_id: '1', expires_at: 0, scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'], granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['931'] }, { scope: 'whatsapp_business_messaging' }] } });
    if (url.includes('/phone_numbers')) return json({ data: [{ id: '952', display_phone_number: '+1 555' }] });
    if (url.includes('/subscribed_apps')) return json({ data: [{ whatsapp_business_api_data: { id: '1' } }] });
    if (url.includes('/message_templates')) return json({ data: [{ id: 't' }] });
    if (url.includes('/931?')) return json({ id: '931', name: 'Test WABA' });
    if (url.includes('/952?')) return json({ id: '952', display_phone_number: '+1 555' });
    return json({ error: { code: 100 } }, false, 400);
  };
  const out = await diagnose({ wabaId: '931', phoneNumberId: '952' }, { token: secret, appId: '1', appSecret: 's', fetch: fetchImpl, clientIdForPhoneNumber: async () => 'demo-app-review' });
  assert.ok(!JSON.stringify(out).includes(secret));
  assert.equal(out.token.valid, true);
  assert.equal(out.token.expiresAt, 'nunca');
  assert.equal(out.token.managementCoversWaba, true);
  assert.equal(out.token.messagingCoversWaba, true);
  assert.equal(out.checks.wabaPhones.containsPhone, true);
  assert.equal(out.checks.appSubscribed.subscribed, true);
  assert.equal(out.checks.templatesReadable.ok, true);
  assert.equal(out.phoneMappedToClient, 'demo-app-review');
});

test('diagnóstico sem acesso devolve só o código de erro', async () => {
  const fetchImpl = async (url) => (url.includes('debug_token')
    ? json({ data: { is_valid: true, type: 'SYSTEM_USER', app_id: '1', scopes: ['ads_read'], granular_scopes: [] } })
    : json({ error: { code: 100, error_subcode: 33, message: 'Unsupported get request' } }, false, 400));
  const out = await diagnose({ wabaId: '931', phoneNumberId: '952' }, { token: 'x', appId: '1', appSecret: 's', fetch: fetchImpl, clientIdForPhoneNumber: async () => null });
  assert.equal(out.checks.wabaReadable.ok, false);
  assert.equal(out.checks.wabaReadable.errorCode, 100);
  assert.equal(out.checks.wabaReadable.errorSubcode, 33);
  assert.equal(out.token.managementCoversWaba, false);
});
