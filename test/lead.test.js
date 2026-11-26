const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

for (const key of ['TWILIO_SID', 'TWILIO_TOKEN', 'META_PIXEL_ID', 'META_CAPI_TOKEN', 'META_TEST_CODE', 'N8N_WEBHOOK']) {
  delete process.env[key];
}
process.env.AIRTABLE_TOKEN = 'pat-test';
process.env.SIGNING_SECRET = 'test-signing-secret';

const lead = require('../api/lead');
const originalFetch = global.fetch;
const CONSENT = 'I understand I will receive this guide and ongoing insights from TrustEvo by email, phone or SMS. You can opt out anytime.';

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
}

async function post(body, headers) {
  const res = mockRes();
  await lead({ method: 'POST', body, headers: headers || {} }, res);
  return res;
}

function parseCall(url, opts = {}) {
  const u = new URL(String(url));
  const parts = u.pathname.split('/');
  const last = parts[parts.length - 1];
  return {
    url: String(url),
    method: opts.method || 'GET',
    body: opts.body ? JSON.parse(opts.body) : undefined,
    formula: u.searchParams.get('filterByFormula'),
    recordId: /^rec/.test(last) ? last : null,
    maxRecords: u.searchParams.get('maxRecords'),
    sortField: u.searchParams.get('sort[0][field]'),
    sortDir: u.searchParams.get('sort[0][direction]')
  };
}

function installAirtable(opts = {}) {
  const emailRecords = opts.emailRecords || [];
  const phoneRecords = opts.phoneRecords || [];
  const nameRecords = opts.nameRecords || [];
  const anyNameRecords = opts.anyNameRecords || [];
  const recordFields = opts.recordFields || {};
  const noteStatus = opts.noteStatus == null ? 422 : opts.noteStatus;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const call = parseCall(url, init);
    calls.push(call);
    if (String(url).includes('graph.facebook.com') || String(url).includes('n8n.example')) {
      return { ok: true, status: 200, json: async () => ({ events_received: 1 }) };
    }
    if (call.method === 'DELETE') throw new Error('refusing to delete');
    let status = 200;
    let json;
    if (call.method === 'GET' && call.formula) {
      assert.equal(call.maxRecords, '1');
      assert.equal(call.sortField, 'Date Captured');
      assert.equal(call.sortDir, 'desc');
      const recentName = call.formula.includes('{Full Name}') && call.formula.includes('{Meta Leadgen ID}');
      if (recentName) json = { records: nameRecords };
      else if (call.formula.includes('{Full Name}')) json = { records: anyNameRecords };
      else if (call.formula.includes('{Phone}') || call.formula.includes('{Confirmed Phone}') || call.formula.includes('{Phone Clean}')) json = { records: phoneRecords };
      else if (call.formula.includes('{Email}') || call.formula.includes('{LP Email}')) json = { records: emailRecords };
      else throw new Error(`unexpected formula ${call.formula}`);
    } else if (call.method === 'GET' && call.recordId) {
      json = { id: call.recordId, fields: recordFields[call.recordId] || {} };
    } else if (call.method === 'POST') {
      json = { id: 'recNEW', fields: call.body.fields };
    } else if (call.method === 'PATCH') {
      const keys = Object.keys(call.body.fields || {});
      const noteKey = keys.find((key) => lead.NOTE_FIELDS.includes(key));
      if (noteKey && keys.length === 1 && noteStatus !== 200) {
        status = noteStatus;
        json = { error: { type: 'UNKNOWN_FIELD_NAME', message: `Unknown field name: "${noteKey}"` } };
      } else {
        json = { id: call.recordId, fields: call.body.fields };
      }
    } else {
      throw new Error(`unexpected ${call.method} ${call.url}`);
    }
    return { ok: status < 300, status, json: async () => json };
  };
  return calls;
}

function startBody(over = {}) {
  return Object.assign({
    action: 'start',
    route: 'access',
    guide: 'wtp',
    first: 'Jane',
    last: 'Doe',
    email: 'jane@example.com',
    consent: true,
    track: {}
  }, over);
}

beforeEach(() => {
  lead.resetNoteFieldCache();
  global.fetch = async () => { throw new Error('unexpected fetch'); };
});

afterEach(() => {
  global.fetch = originalFetch;
});

test('normPhone writes UK mobiles as +447 E.164', () => {
  const samples = [
    '07700900123',
    '07700 900123',
    '+44 7700 900123',
    '+447700900123',
    '447700900123',
    '00447700900123',
    '0044 7700 900123',
    '+44 (0)7700 900123',
    '44 7700 900 123'
  ];
  for (const sample of samples) assert.equal(lead.normPhone(sample), '+447700900123', sample);
  assert.equal(lead.normPhone('07111111111'), null);
  assert.equal(lead.normPhone('07777777777'), null);
  assert.equal(lead.normPhone('02079460958'), null);
  assert.equal(lead.normPhone(''), null);
});

test('phone matching does not use a name formula', () => {
  const before = Date.now();
  const formula = lead.nameFormula("  Jane   O'Brien ");
  const after = Date.now();
  assert.match(formula, /\{Funnel Source\}='Meta'/);
  assert.match(formula, /\{Meta Leadgen ID\}!=''/);
  assert.match(formula, /FIND\('@'/);
  assert.match(formula, /='jane o\\'brien'/);
  assert.equal(lead.nameForMatch('  Jane   O\'Brien '), "jane o'brien");
  assert.equal(lead.nameForMatch('Jane Doe@gmail.com'), 'jane doe');
  assert.equal(lead.nameForMatch('Jane Doe jane@example.com'), 'jane doe jane');
  const parsed = /IS_AFTER\(\{Date Captured\}, DATETIME_PARSE\('([^']+)'\)\)/.exec(formula);
  assert.ok(parsed, formula);
  const cutoff = Date.parse(parsed[1]);
  assert.ok(cutoff >= before - 10 * 60 * 1000 && cutoff <= after - 10 * 60 * 1000, parsed[1]);
  assert.deepEqual(
    lead.typedEmailFields('consent', 'jane@gmail.com', 'jane@googlemail.com'),
    { 'LP Consent': 'consent' }
  );
  assert.deepEqual(
    lead.typedEmailFields('consent', 'other@example.com', 'jane@example.com'),
    { 'LP Consent': 'consent | typed email: other@example.com', 'LP Email': 'other@example.com' }
  );
  const phone = lead.phoneFormula('+447700900123', 'recNEW');
  assert.equal(phone.includes('Full Name'), false);
  assert.match(phone, /\{Phone\}/);
});

test('formula values cannot break out of the string literal', () => {
  assert.equal(lead.formulaString("O'Brien"), "'O\\'Brien'");
  assert.equal(lead.formulaString('a\\b'), "'a\\\\b'");
  assert.equal(lead.formulaString("Ann'); TRUE()"), "'Ann\\'); TRUE()'");
  const phone = lead.phoneFormula("+447700900123", "rec'X");
  for (const variant of ['+447700900123', '447700900123', '07700900123', '00447700900123']) {
    assert.ok(phone.includes(lead.formulaString(variant)), variant);
  }
  assert.match(phone, /RECORD_ID\(\)!='rec\\'X'/);
  assert.match(phone, /\{Funnel Source\}='Meta'/);
  assert.equal(phone.includes("'Meta LP'"), false);
});

test('email formula keeps the existing most-recent email match and direct campaigns are labelled', () => {
  assert.equal(
    lead.emailFormula(" o'brien@example.com "),
    "OR(LOWER(TRIM({Email}))='o\\'brien@example.com',LOWER(TRIM({LP Email}))='o\\'brien@example.com')"
  );
  assert.equal(lead.emailFormula('jane@example.com').includes('Funnel Source'), false);
  assert.equal(lead.emailFormula('jane@example.com').includes('IS_AFTER'), false);
  assert.equal(lead.directCampaign('wtp', ''), 'WTP Direct');
  assert.equal(lead.directCampaign('wtp', '   '), 'WTP Direct');
  assert.equal(lead.directCampaign('wtp', ' Spring Sale '), 'WTP Direct | Spring Sale');
  assert.equal(lead.directCampaign('45c', ''), '45C Direct');
  assert.equal(lead.directCampaign('45c', 'Launch'), '45C Direct | Launch');
  assert.equal(lead.joinName('  Jane ', ' Doe '), 'Jane Doe');
  assert.equal(lead.joinName('Mary Ann', 'Smith'), 'Mary Ann Smith');
});

test('access start uses an email match and leaves name, source and campaign untouched', async () => {
  const calls = installAirtable({
    emailRecords: [{ id: 'recMETA', fields: { 'Full Name': 'Existing', 'Funnel Source': 'Meta', 'Campaign Name': 'Ad Name' } }]
  });
  const res = await post(startBody({ email: "o'brien@example.com", first: 'Pat', last: 'Meta' }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.recordId, 'recMETA');
  assert.equal(res.body.sig, lead.sign('recMETA'));
  assert.equal(calls.filter((call) => call.method === 'GET').length, 1);
  assert.match(calls[0].formula, /LOWER\(TRIM\(\{Email\}\)\)='o\\'brien@example.com'/);
  assert.equal(calls[0].formula.includes('{Phone}'), false);
  assert.equal(calls[0].formula.includes('Full Name'), false);
  const patch = calls.find((call) => call.method === 'PATCH');
  assert.deepEqual(Object.keys(patch.body.fields), ['LP Consent', 'LP Email', 'LP Name']);
  assert.equal(patch.body.fields['LP Name'], 'Pat Meta');
  assert.equal(patch.body.fields['LP Email'], "o'brien@example.com");
  assert.equal(patch.body.fields['Full Name'], undefined);
  assert.equal(patch.body.fields.Email, undefined);
  assert.equal(patch.body.fields['Funnel Source'], undefined);
  assert.equal(patch.body.fields['Campaign Name'], undefined);
  assert.match(patch.body.fields['LP Consent'], /guide-wtp\/access \| /);
  assert.match(patch.body.fields['LP Consent'], new RegExp(CONSENT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(patch.body.fields['LP Consent'], /\| typed email: o'brien@example.com$/);
  assert.equal(calls.some((call) => call.method === 'POST' || call.method === 'DELETE'), false);
});

test('access start with no email or name match creates nothing yet', async () => {
  const calls = installAirtable();
  const res = await post(startBody({ first: ' Jane ', last: ' Doe ', track: { campaign: 'Form Ad', adset: 'Broad' } }));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.recordId, null);
  const pending = lead.readPending(res.body.sig);
  assert.equal(pending.email, 'jane@example.com');
  assert.equal(pending.first, 'Jane');
  assert.equal(pending.last, 'Doe');
  assert.equal(pending.track.campaign, 'Form Ad');
  assert.equal(pending.track.adset, 'Broad');
  assert.equal(calls.filter((call) => call.method === 'GET').length, 2);
  assert.equal(calls[0].formula.includes('{Phone}'), false);
  assert.equal(calls[0].formula.includes('Full Name'), false);
  assert.match(calls[0].formula, /\{LP Email\}/);
  assert.equal(calls[0].formula.includes('IS_AFTER'), false);
  assert.match(calls[1].formula, /='jane doe'/);
  assert.match(calls[1].formula, /\{Meta Leadgen ID\}!=''/);
  assert.equal(calls.some((call) => call.method === 'POST' || call.method === 'PATCH' || call.method === 'DELETE'), false);
});

test('access email match treats gmail and googlemail as the same address', async () => {
  const googlemail = installAirtable({
    emailRecords: [{ id: 'recMETA', fields: { Email: 'rachelb3630@googlemail.com', 'Campaign Name': 'Instant form', 'Ad Set': 'Original ad set' } }]
  });
  const fromGmail = await post(startBody({
    email: '  RachelB3630@Gmail.com ',
    track: { campaign: 'WTP LP access test v1', adset: 'WTP LP access test v1 adset' }
  }));
  assert.equal(fromGmail.body.recordId, 'recMETA');
  assert.match(googlemail[0].formula, /LOWER\(TRIM\(\{Email\}\)\)='rachelb3630@gmail\.com'/);
  assert.match(googlemail[0].formula, /LOWER\(TRIM\(\{Email\}\)\)='rachelb3630@googlemail\.com'/);
  assert.match(googlemail[0].formula, /LOWER\(TRIM\(\{LP Email\}\)\)='rachelb3630@gmail\.com'/);
  assert.match(googlemail[0].formula, /LOWER\(TRIM\(\{LP Email\}\)\)='rachelb3630@googlemail\.com'/);
  assert.equal(googlemail[0].formula.includes('IS_AFTER'), false);
  assert.match(googlemail[0].formula, /^OR\(/);
  const gmailPatch = googlemail.find((call) => call.method === 'PATCH');
  assert.deepEqual(Object.keys(gmailPatch.body.fields), ['LP Consent', 'LP Name']);
  assert.equal(gmailPatch.body.fields['LP Name'], 'Jane Doe');
  assert.equal(gmailPatch.body.fields['Full Name'], undefined);
  assert.equal(gmailPatch.body.fields.Email, undefined);
  assert.equal(googlemail.some((call) => call.method === 'POST'), false);

  const gmail = installAirtable({
    emailRecords: [{ id: 'recGMAIL', fields: { Email: 'rachelb3630@gmail.com', 'Campaign Name': 'Keep' } }]
  });
  const fromGooglemail = await post(startBody({ email: 'rachelb3630@googlemail.com' }));
  assert.equal(fromGooglemail.body.recordId, 'recGMAIL');
  assert.match(gmail[0].formula, /rachelb3630@gmail\.com/);
  assert.match(gmail[0].formula, /rachelb3630@googlemail\.com/);
  assert.equal(gmail.some((call) => call.method === 'POST'), false);

  const otherLocal = lead.emailFormula('rachelb3631@gmail.com');
  assert.equal(otherLocal.includes('rachelb3630@gmail.com'), false);
  const outlook = lead.emailFormula('rachelb3630@outlook.com');
  assert.equal(
    outlook,
    "OR(LOWER(TRIM({Email}))='rachelb3630@outlook.com',LOWER(TRIM({LP Email}))='rachelb3630@outlook.com')"
  );
  assert.equal(outlook.includes('gmail.com'), false);
  const dotted = lead.emailFormula('rachel.b+tag@gmail.com');
  assert.match(dotted, /rachel\.b\+tag@gmail\.com/);
  assert.match(dotted, /rachel\.b\+tag@googlemail\.com/);
  assert.equal(dotted.includes("'rachelb@gmail.com'"), false);
  assert.equal(dotted.includes("'rachel.b@gmail.com'"), false);
  assert.equal(
    lead.emailFormula('jane@example.com'),
    "OR(LOWER(TRIM({Email}))='jane@example.com',LOWER(TRIM({LP Email}))='jane@example.com')"
  );

  const adDup = installAirtable({
    emailRecords: [{ id: 'recOLD', fields: { Email: 'rachelb3630@googlemail.com' } }]
  });
  await post(startBody({ route: 'ad', email: 'rachelb3630@gmail.com', track: { platform: 'facebook' } }));
  assert.match(adDup[0].formula, /rachelb3630@googlemail\.com/);
  assert.equal(adDup.find((call) => call.method === 'POST').body.fields.Duplicate, true);
  assert.equal(adDup.some((call) => call.method === 'PATCH'), false);
});

async function confirmAccess(start, guide) {
  return post({
    action: 'phone',
    route: 'access',
    guide: guide || 'wtp',
    phone: '07700900123',
    recordId: start.body.recordId,
    sig: start.body.sig
  });
}

test('unmatched access records drop only the fixed test campaign labels', async () => {
  const calls = installAirtable();
  const start = await post(startBody({
    guide: 'wtp',
    track: { campaign: 'WTP LP access test v1', adset: 'WTP LP access test v1 adset', ad: 'WTP form v1' }
  }));
  assert.equal(start.body.recordId, null);
  await confirmAccess(start, 'wtp');
  const created = calls.find((call) => call.method === 'POST').body.fields;
  assert.equal(created['Campaign Name'], 'WTP Confirmed Route');
  assert.equal(created['Ad Set'], 'WTP Confirmed Route');
  assert.equal(created['Campaign Name'].includes('WTP'), true);
  assert.equal(created['Campaign Name'].includes('45% Club'), false);
  assert.equal(created.Email, 'jane@example.com');
  assert.equal(created['Confirmed Phone'], '+447700900123');
  assert.equal(created['Funnel Source'], 'Other');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1);

  const club = installAirtable();
  const clubStart = await post(startBody({
    guide: '45c',
    email: 'club@example.com',
    track: { campaign: '45C LP access test v1', adset: '45C LP access test v1 adset' }
  }));
  await confirmAccess(clubStart, '45c');
  const clubCreated = club.find((call) => call.method === 'POST').body.fields;
  assert.equal(clubCreated['Campaign Name'], '45% Club Confirmed Route');
  assert.equal(clubCreated['Ad Set'], '45% Club Confirmed Route');
  assert.equal(clubCreated['Campaign Name'].includes('45% Club'), true);
  assert.equal(clubCreated['Funnel Source'], 'Other');

  const named = installAirtable();
  const namedStart = await post(startBody({
    email: 'named@example.com',
    track: { campaign: '45% Club LP access test v1', adset: '45% Club LP access test v1 adset' }
  }));
  await confirmAccess(namedStart);
  const namedCreated = named.find((call) => call.method === 'POST').body.fields;
  assert.equal(namedCreated['Campaign Name'], '45% Club Confirmed Route');
  assert.equal(namedCreated['Ad Set'], '45% Club Confirmed Route');

  const other = installAirtable();
  const otherStart = await post(startBody({
    email: 'other@example.com',
    track: { campaign: 'Form Ad', adset: 'Broad' }
  }));
  await confirmAccess(otherStart);
  const otherCreated = other.find((call) => call.method === 'POST').body.fields;
  assert.equal(otherCreated['Campaign Name'], 'Form Ad');
  assert.equal(otherCreated['Ad Set'], 'Broad');
  assert.equal(otherCreated['Funnel Source'], 'Other');

  const ad = installAirtable();
  await post(startBody({
    route: 'ad',
    email: 'ad@example.com',
    track: { campaign: 'WTP LP access test v1', adset: 'WTP LP access test v1 adset', platform: 'facebook' }
  }));
  const adCreated = ad.find((call) => call.method === 'POST').body.fields;
  assert.equal(adCreated['Campaign Name'], 'WTP Direct | WTP LP access test v1');
  assert.equal(adCreated['Ad Set'], 'WTP LP access test v1 adset');

  const matched = installAirtable({
    emailRecords: [{ id: 'recMETA', fields: { Email: 'jane@example.com', 'Campaign Name': 'Instant form', 'Ad Set': 'Original' } }]
  });
  const match = await post(startBody({
    track: { campaign: 'WTP LP access test v1', adset: 'WTP LP access test v1 adset' }
  }));
  assert.equal(match.body.recordId, 'recMETA');
  const matchedPatch = matched.find((call) => call.method === 'PATCH');
  assert.deepEqual(Object.keys(matchedPatch.body.fields), ['LP Consent', 'LP Name']);
  assert.equal(matchedPatch.body.fields['LP Name'], 'Jane Doe');
  assert.equal(matchedPatch.body.fields['Full Name'], undefined);
  assert.equal(matched.some((call) => call.method === 'POST'), false);
});

test('access no-match without a track campaign keeps the guide fallback', async () => {
  const calls = installAirtable();
  const start = await post(startBody({ guide: '45c' }));
  assert.equal(start.body.recordId, null);
  await confirmAccess(start, '45c');
  const created = calls.find((call) => call.method === 'POST').body.fields;
  assert.equal(created['Campaign Name'], 'Landing Page - The 45% Club');
  assert.equal(created['Funnel Source'], 'Other');
  assert.equal(created['Campaign Name'].includes('Direct'), false);
  assert.equal(created['Confirmed Phone'], '+447700900123');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1);
});

test('direct ad route labels new Meta LP records with the guide and utm campaign', async () => {
  const calls = installAirtable();
  const res = await post(startBody({
    route: 'ad',
    guide: '45C',
    track: { campaign: 'Launch', adId: 'ad9', platform: 'facebook' }
  }));
  assert.equal(calls.filter((call) => call.method === 'GET').length, 1);
  assert.match(calls[0].formula, /\{Email\}/);
  assert.equal(res.body.sig, lead.sign('recNEW'));
  const created = calls.find((call) => call.method === 'POST').body.fields;
  assert.equal(created.Duplicate, undefined);
  assert.equal(created['Full Name'], 'Jane Doe');
  assert.equal(created['LP Name'], 'Jane Doe');
  assert.equal(created['Funnel Source'], 'Meta');
  assert.equal(created['Campaign Name'], '45C Direct | Launch');
  assert.equal(created['Meta Ad ID'], 'ad9');
  assert.equal(created.Platform, 'facebook');

  const plain = installAirtable();
  await post(startBody({ route: 'ad', guide: 'wtp', track: { campaign: '   ' } }));
  assert.equal(plain.find((call) => call.method === 'POST').body.fields['Campaign Name'], 'WTP Direct');
});

test('phone and confirmed phone are stored as E.164 and a new access lead is kept when nothing matches', async () => {
  const rawNumbers = ['07700900123', '07700 900123', '+44 7700 900123', '447700900123', '00447700900123', '+447700900123'];
  for (const raw of rawNumbers) {
    const calls = installAirtable();
    const start = await post(startBody({ route: 'ad', email: `p${raw.length}@example.com` }));
    const phone = await post({
      action: 'phone', route: 'ad', guide: 'wtp', phone: raw,
      recordId: start.body.recordId, sig: start.body.sig
    });
    assert.equal(phone.body.ok, true, raw);
    assert.equal(phone.body.recordId, 'recNEW');
    assert.equal(phone.body.sig, lead.sign('recNEW'));
    const patch = calls.find((call) => call.method === 'PATCH');
    assert.equal(patch.body.fields.Phone, '+447700900123', raw);
    assert.equal(patch.body.fields['Valid Number?'], true);
    assert.equal(patch.body.fields.Duplicate, undefined);
  }

  const calls = installAirtable({
    recordFields: { recNEW: { 'Full Name': 'Jane Doe', 'LP Consent': 'stored consent' } }
  });
  const start = await post(startBody());
  const phone = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700 900123',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(phone.body.ok, true);
  assert.equal(phone.body.recordId, 'recNEW');
  assert.equal(phone.body.sig, lead.sign('recNEW'));
  const kinds = calls.filter((call) => call.formula).map((call) => (
    call.formula.includes('{Phone}') ? 'phone' : call.formula.includes('{Full Name}') ? 'name' : 'email'
  ));
  assert.deepEqual(kinds, ['email', 'name', 'phone', 'name']);
  const created = calls.find((call) => call.method === 'POST');
  assert.equal(created.body.fields['Confirmed Phone'], '+447700900123');
  assert.equal(created.body.fields['LP Confirmed'], true);
  assert.match(created.body.fields['LP Confirmed At'], /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(created.body.fields.Phone, undefined);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1);
  assert.equal(calls.some((call) => call.method === 'PATCH' || call.method === 'DELETE'), false);
});

test('the Meta phone window uses a JS cutoff and Phone Clean', () => {
  const before = Date.now();
  const formula = lead.phoneFormula('+447759885561', 'recMy6r8rwBBdVHJN');
  const after = Date.now();
  assert.equal(formula.includes('DATETIME_DIFF(NOW()'), false);
  assert.match(formula, /\{Funnel Source\}='Meta'/);
  assert.match(formula, /RECORD_ID\(\)!='recMy6r8rwBBdVHJN'/);
  assert.match(formula, /\{Phone Clean\}='\+447759885561'/);
  const parsed = /IS_AFTER\(\{Date Captured\}, DATETIME_PARSE\('([^']+)'\)\)/.exec(formula);
  assert.ok(parsed, formula);
  const cutoff = Date.parse(parsed[1]);
  assert.ok(cutoff >= before - 120 * 60 * 1000 && cutoff <= after - 120 * 60 * 1000, parsed[1]);
});

test('a matched Meta phone is confirmed on that record, not the new access record', async () => {
  const calls = installAirtable({
    phoneRecords: [{ id: 'recx87tiOyU4QGHdx', fields: { Phone: '+447759885561', 'Funnel Source': 'Meta' } }],
    recordFields: {
      recNEW: { 'LP Consent': `2026-11-12T12:38:20.592Z | guide-wtp/access | ${CONSENT}` }
    },
    noteStatus: 200
  });
  const start = await post(startBody({ email: 'anthonybetts246@outlook.com' }));
  const phone = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07759885561',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(phone.body.ok, true);
  assert.equal(phone.body.recordId, 'recx87tiOyU4QGHdx');
  const confirmed = calls.find((call) => call.method === 'PATCH' && call.recordId === 'recx87tiOyU4QGHdx');
  assert.equal(confirmed.body.fields['Confirmed Phone'], '+447759885561');
  assert.equal(confirmed.body.fields['LP Confirmed'], true);
  assert.match(confirmed.body.fields['LP Confirmed At'], /^\d{4}-\d{2}-\d{2}T/);
  assert.match(confirmed.body.fields['LP Consent'], new RegExp(CONSENT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(confirmed.body.fields['LP Email'], 'anthonybetts246@outlook.com');
  assert.equal(confirmed.body.fields['LP Name'], 'Jane Doe');
  for (const key of ['Full Name', 'Email', 'Funnel Source', 'Campaign Name', 'Phone']) {
    assert.equal(confirmed.body.fields[key], undefined, key);
  }
  assert.equal(calls.some((call) => call.method === 'POST' || call.recordId === 'recNEW'), false);

  const miss = installAirtable();
  const missStart = await post(startBody({ email: 'nobody@outlook.com' }));
  const missPhone = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07759885561',
    recordId: missStart.body.recordId, sig: missStart.body.sig
  });
  assert.equal(missPhone.body.recordId, 'recNEW');
  const self = miss.find((call) => call.method === 'POST');
  assert.equal(self.body.fields['LP Confirmed'], true);
  assert.equal(self.body.fields['Confirmed Phone'], '+447759885561');
  assert.equal(self.body.fields['Full Name'], 'Jane Doe');
  assert.equal(self.body.fields['LP Name'], 'Jane Doe');
  assert.equal(miss.filter((call) => call.method === 'POST').length, 1);
});

test('a new access lead adopts a recent Meta phone match and the next step uses that record', async () => {
  const calls = installAirtable({
    phoneRecords: [{ id: 'recPHONE', fields: { Phone: '+447700900123', 'Funnel Source': 'Meta', 'Campaign Name': 'Keep Me' } }],
    recordFields: {
      recNEW: {
        'Full Name': 'Jane Doe',
        'Funnel Source': 'Meta',
        'Campaign Name': 'Form Ad',
        'LP Consent': `2026-01-01T00:00:00.000Z | guide-wtp/access | ${CONSENT}`
      }
    },
    noteStatus: 200
  });
  const start = await post(startBody({ track: { campaign: 'Form Ad' } }));
  const phone = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700 900123',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(phone.body.ok, true);
  assert.equal(phone.body.recordId, 'recPHONE');
  assert.equal(phone.body.sig, lead.sign('recPHONE'));
  const nameGets = calls.filter((call) => call.formula && call.formula.includes('{Full Name}'));
  assert.equal(nameGets.length, 1);
  assert.match(nameGets[0].formula, /FIND\('@'/);
  assert.match(nameGets[0].formula, /='jane doe'/);
  const phoneGet = calls.find((call) => call.formula && call.formula.includes('{Phone}'));
  assert.match(phoneGet.formula, /\+447700900123/);
  assert.match(phoneGet.formula, /\{Confirmed Phone\}/);
  assert.equal(phoneGet.formula.includes('Funnel Source'), false);
  assert.equal(phoneGet.formula.includes('IS_AFTER'), false);
  const confirmed = calls.find((call) => call.method === 'PATCH' && call.recordId === 'recPHONE');
  assert.equal(confirmed.body.fields['Confirmed Phone'], '+447700900123');
  assert.equal(confirmed.body.fields['LP Confirmed'], true);
  assert.equal(confirmed.body.fields['LP Email'], 'jane@example.com');
  assert.equal(confirmed.body.fields['LP Name'], 'Jane Doe');
  assert.match(confirmed.body.fields['LP Consent'], /guide-wtp\/access/);
  for (const key of ['Full Name', 'Email', 'Funnel Source', 'Campaign Name', 'Lead Status', 'Phone']) {
    assert.equal(confirmed.body.fields[key], undefined, key);
  }
  assert.equal(calls.some((call) => call.method === 'POST' || call.method === 'DELETE'), false);
  assert.equal(calls.some((call) => call.recordId === 'recNEW'), false);

  const band = await post({
    action: 'band', route: 'access', guide: 'wtp', band: '100-250',
    recordId: phone.body.recordId, sig: phone.body.sig
  });
  assert.equal(band.body.ok, true);
  const bandPatch = calls.find((call) => call.body && call.body.fields && call.body.fields['Self-Declared Band']);
  assert.equal(bandPatch.recordId, 'recPHONE');
  assert.equal(bandPatch.body.fields['Self-Declared Band'], '£100,000 to £250,000');
});

test('an access start with no email match links an exact-name Meta lead', async () => {
  const calls = installAirtable({
    nameRecords: [{ id: 'recNAME', fields: { 'Full Name': 'jane DOE', 'Funnel Source': 'Meta' } }],
    recordFields: { recNEW: { 'Full Name': 'jane DOE', 'LP Consent': 'stored consent' } }
  });
  const start = await post(startBody({ first: 'jane', last: 'DOE' }));
  assert.equal(start.body.recordId, 'recNAME');
  assert.equal(start.body.sig, lead.sign('recNAME'));
  assert.equal(calls.some((call) => call.method === 'POST'), false);
  const nameGets = calls.filter((call) => call.formula && call.formula.includes('{Full Name}'));
  assert.equal(nameGets.length, 1);
  assert.match(nameGets[0].formula, /FIND\('@'/);
  assert.match(nameGets[0].formula, /='jane doe'/);
  const linked = calls.find((call) => call.method === 'PATCH');
  assert.equal(linked.recordId, 'recNAME');
  assert.equal(linked.body.fields['LP Name'], 'jane DOE');
  assert.equal(linked.body.fields['Full Name'], undefined);
  assert.equal(linked.body.fields.Email, undefined);
  assert.equal(linked.body.fields['LP Email'], 'jane@example.com');
  assert.match(linked.body.fields['LP Consent'], /typed email: jane@example.com$/);
  const phone = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '+447700900123',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(phone.body.recordId, 'recNAME');
  const confirmed = calls.find((call) => call.method === 'PATCH' && call.body.fields['Confirmed Phone']);
  assert.equal(confirmed.recordId, 'recNAME');
  assert.equal(confirmed.body.fields['Confirmed Phone'], '+447700900123');
  assert.equal(confirmed.body.fields['LP Name'], undefined);
  assert.equal(confirmed.body.fields['Full Name'], undefined);
  assert.equal(calls.filter((call) => call.formula && call.formula.includes('{Full Name}')).length, 1);
});

test('the combined band is accepted and the old splits are not', async () => {
  installAirtable();
  const start = await post(startBody({ route: 'ad', email: 'band@example.com' }));
  const ok = await post({
    action: 'band', route: 'ad', guide: 'wtp', band: '250-500',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(ok.body.ok, true);
  const bad = await post({
    action: 'band', route: 'ad', guide: 'wtp', band: '250-350',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.error, 'band');
});

test('an email match is not merged again by phone, and a missing notes field does not block the lead', async () => {
  const calls = installAirtable({
    emailRecords: [{ id: 'recEMAIL', fields: { 'Full Name': 'Jane Doe', 'Campaign Name': 'Original' } }],
    phoneRecords: [{ id: 'recPHONE', fields: { Phone: '+447700900123' } }]
  });
  const start = await post(startBody());
  assert.equal(start.body.sig, lead.sign('recEMAIL'));
  const phone = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700900123',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(phone.body.recordId, 'recEMAIL');
  assert.equal(phone.body.sig, lead.sign('recEMAIL'));
  assert.equal(calls.some((call) => call.formula && (call.formula.includes('{Phone}') || call.formula.includes('Full Name'))), false);
  const patch = calls.find((call) => call.method === 'PATCH' && call.body.fields['Confirmed Phone']);
  assert.equal(patch.recordId, 'recEMAIL');
  assert.equal(patch.body.fields['Confirmed Phone'], '+447700900123');

  lead.resetNoteFieldCache();
  const mergeCalls = installAirtable({
    phoneRecords: [{ id: 'recPHONE', fields: { Phone: '+447700900123' } }],
    recordFields: { recNEW: { 'Full Name': 'Jane Doe', 'LP Consent': 'stored consent' } },
    noteStatus: 422
  });
  const moved = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700900123',
    recordId: 'recNEW', sig: lead.signNew('recNEW')
  });
  assert.equal(moved.statusCode, 200);
  assert.equal(moved.body.ok, true);
  assert.equal(moved.body.recordId, 'recPHONE');
  const hitPatch = mergeCalls.find((call) => call.method === 'PATCH' && call.recordId === 'recPHONE');
  assert.equal(hitPatch.body.fields['LP Name'], 'Jane Doe');
  assert.equal(hitPatch.body.fields['Confirmed Phone'], '+447700900123');
  for (const key of ['Full Name', 'Email', 'Phone', 'Funnel Source', 'Campaign Name', 'Lead Status']) {
    assert.equal(hitPatch.body.fields[key], undefined, key);
  }
  const step1Writes = mergeCalls.filter((call) => call.method === 'PATCH' && call.recordId === 'recNEW');
  assert.deepEqual(step1Writes[0].body.fields, { Duplicate: true });
  const noteAttempts = step1Writes.slice(1);
  assert.equal(noteAttempts.length, lead.NOTE_FIELDS.length);
  for (const attempt of noteAttempts) {
    assert.equal(attempt.body.fields['Lead Status'], undefined);
    assert.equal(Object.keys(attempt.body.fields).length, 1);
  }
  assert.equal(mergeCalls.some((call) => call.method === 'DELETE'), false);

  const blankCalls = installAirtable({
    phoneRecords: [{ id: 'recPHONE', fields: { Phone: '+447700900123', 'Full Name': 'Existing Meta' } }],
    recordFields: { recPAD: { 'Full Name': '  Ada Lovelace  ', 'LP Consent': 'stored consent' } }
  });
  const padded = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700900123',
    recordId: 'recPAD', sig: lead.signNew('recPAD')
  });
  assert.equal(padded.body.recordId, 'recPHONE');
  const paddedHit = blankCalls.find((call) => call.method === 'PATCH' && call.recordId === 'recPHONE');
  assert.equal(paddedHit.body.fields['LP Name'], 'Ada Lovelace');
  assert.equal(paddedHit.body.fields['Full Name'], undefined);

  const noNameCalls = installAirtable({
    phoneRecords: [{ id: 'recPHONE', fields: { Phone: '+447700900123', 'Full Name': 'Existing Meta' } }],
    recordFields: { recNONAME: { 'LP Consent': 'stored consent' } }
  });
  const noName = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700900123',
    recordId: 'recNONAME', sig: lead.signNew('recNONAME')
  });
  assert.equal(noName.body.ok, true);
  const noNameHit = noNameCalls.find((call) => call.method === 'PATCH' && call.recordId === 'recPHONE');
  assert.equal(noNameHit.body.fields['LP Name'], undefined);
  assert.equal(noNameHit.body.fields['Full Name'], undefined);
});

test('a missing LP Name field is dropped and the lead still saves', async () => {
  function unknownLpName(fields) {
    return fields && Object.prototype.hasOwnProperty.call(fields, 'LP Name');
  }
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const call = parseCall(url, init);
    calls.push(call);
    const fields = call.body && call.body.fields;
    if (call.method === 'GET' && call.formula) {
      const records = call.formula.includes('{Email}')
        ? [{ id: 'recMETA', fields: { Email: 'jane@example.com', 'Full Name': 'Keep Me', 'Funnel Source': 'Meta', 'Campaign Name': 'Ad Name' } }]
        : [];
      return { ok: true, status: 200, json: async () => ({ records }) };
    }
    if ((call.method === 'PATCH' || call.method === 'POST') && unknownLpName(fields)) {
      return {
        ok: false,
        status: 422,
        json: async () => ({ error: { type: 'UNKNOWN_FIELD_NAME', message: 'Unknown field name: "LP Name"' } })
      };
    }
    if (call.method === 'PATCH') return { ok: true, status: 200, json: async () => ({ id: call.recordId, fields }) };
    if (call.method === 'POST') return { ok: true, status: 200, json: async () => ({ id: 'recNEW', fields }) };
    throw new Error(`unexpected ${call.method} ${call.url}`);
  };

  const matched = await post(startBody({ first: 'Pat', last: 'Typed' }));
  assert.equal(matched.body.ok, true);
  assert.equal(matched.body.recordId, 'recMETA');
  const patches = calls.filter((call) => call.method === 'PATCH');
  assert.equal(patches.length, 2);
  assert.equal(patches[0].body.fields['LP Name'], 'Pat Typed');
  assert.equal(patches[1].body.fields['LP Name'], undefined);
  assert.match(patches[1].body.fields['LP Consent'], /guide-wtp\/access/);
  for (const key of ['Full Name', 'Email', 'Funnel Source', 'Campaign Name']) {
    assert.equal(patches[1].body.fields[key], undefined, key);
  }

  calls.length = 0;
  const created = await post(startBody({ route: 'ad', email: 'fresh@example.com', first: 'Ada', last: 'Lovelace' }));
  assert.equal(created.body.ok, true);
  assert.equal(created.body.recordId, 'recNEW');
  const posts = calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.fields['Full Name'], 'Ada Lovelace');
  assert.equal(posts[0].body.fields['LP Name'], 'Ada Lovelace');
  assert.equal(posts[1].body.fields['LP Name'], undefined);
  assert.equal(posts[1].body.fields['Full Name'], 'Ada Lovelace');
  assert.equal(posts[1].body.fields.Email, 'fresh@example.com');
  assert.equal(posts[1].body.fields['Lead Status'], 'New');

  calls.length = 0;
  global.fetch = async (url, init = {}) => {
    const call = parseCall(url, init);
    calls.push(call);
    const fields = call.body && call.body.fields;
    if (call.method === 'GET') return { ok: true, status: 200, json: async () => ({ records: [] }) };
    if (call.method === 'POST' && unknownLpName(fields)) {
      return {
        ok: false,
        status: 422,
        json: async () => ({ error: { type: 'UNKNOWN_FIELD_NAME', message: 'Unknown field name: "LP Name"' } })
      };
    }
    if (call.method === 'POST') return { ok: true, status: 200, json: async () => ({ id: 'recNEW', fields }) };
    throw new Error(`unexpected ${call.method} ${call.url}`);
  };
  const start = await post(startBody({ email: 'newperson@example.com', first: 'New', last: 'Person' }));
  assert.equal(start.body.recordId, null);
  const phone = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700900123',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(phone.body.ok, true);
  assert.equal(phone.body.recordId, 'recNEW');
  const accessPosts = calls.filter((call) => call.method === 'POST');
  assert.equal(accessPosts.length, 2);
  assert.equal(accessPosts[0].body.fields['Full Name'], 'New Person');
  assert.equal(accessPosts[0].body.fields['LP Name'], 'New Person');
  assert.equal(accessPosts[1].body.fields['LP Name'], undefined);
  assert.equal(accessPosts[1].body.fields['Full Name'], 'New Person');
  assert.equal(accessPosts[1].body.fields.Email, 'newperson@example.com');
  assert.equal(accessPosts[1].body.fields['Confirmed Phone'], '+447700900123');
  assert.equal(accessPosts[1].body.fields['Lead Status'], 'New');
});

test('invalid numbers and bad sessions do not write', async () => {
  for (const raw of ['123', '07111111111', '07777777777', '02079460958', '']) {
    const res = await post({
      action: 'phone', route: 'ad', guide: 'wtp', phone: raw,
      recordId: 'recX', sig: lead.sign('recX')
    });
    assert.equal(res.body.ok, false, raw);
    assert.equal(res.body.error, 'invalid');
  }
  const res = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700900123',
    recordId: 'recX', sig: 'not-a-signature'
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'session');
});

test('ad route ticks Duplicate on the new record only', async () => {
  const emailCalls = installAirtable({
    emailRecords: [{ id: 'recOLD', fields: { Email: 'jane@example.com' } }]
  });
  const emailStart = await post(startBody({ route: 'ad' }));
  assert.equal(emailStart.body.ok, true);
  assert.equal(emailStart.body.recordId, 'recNEW');
  const created = emailCalls.find((call) => call.method === 'POST').body.fields;
  assert.equal(created.Duplicate, true);
  assert.equal(emailCalls.some((call) => call.method === 'PATCH'), false);
  assert.equal(emailCalls.some((call) => call.recordId === 'recOLD' && call.method !== 'GET'), false);

  const noneCalls = installAirtable();
  const noneStart = await post(startBody({ route: 'ad', email: 'new@example.com' }));
  assert.equal(noneCalls.find((call) => call.method === 'POST').body.fields.Duplicate, undefined);
  const nonePhone = await post({
    action: 'phone', route: 'ad', guide: 'wtp', phone: '07700900123',
    recordId: noneStart.body.recordId, sig: noneStart.body.sig
  });
  assert.equal(nonePhone.body.ok, true);
  const nonePatch = noneCalls.find((call) => call.method === 'PATCH');
  assert.equal(nonePatch.recordId, 'recNEW');
  assert.equal(nonePatch.body.fields.Phone, '+447700900123');
  assert.equal(nonePatch.body.fields.Duplicate, undefined);

  const phoneCalls = installAirtable({
    phoneRecords: [{ id: 'recOLDPHONE', fields: { Phone: '+447700900123' } }]
  });
  const phoneStart = await post(startBody({ route: 'ad', email: 'fresh@example.com' }));
  assert.equal(phoneCalls.find((call) => call.method === 'POST').body.fields.Duplicate, undefined);
  const phone = await post({
    action: 'phone', route: 'ad', guide: 'wtp', phone: '07700 900123',
    recordId: phoneStart.body.recordId, sig: phoneStart.body.sig
  });
  assert.equal(phone.body.recordId, 'recNEW');
  const phoneLookup = phoneCalls.find((call) => call.formula && call.formula.includes('{Phone}'));
  assert.match(phoneLookup.formula, /RECORD_ID\(\)!='recNEW'/);
  assert.match(phoneLookup.formula, /\+447700900123/);
  assert.equal(phoneLookup.formula.includes('Funnel Source'), false);
  const phonePatch = phoneCalls.find((call) => call.method === 'PATCH');
  assert.equal(phonePatch.recordId, 'recNEW');
  assert.equal(phonePatch.body.fields.Duplicate, true);
  assert.equal(phonePatch.body.fields.Phone, '+447700900123');
  assert.equal(phoneCalls.some((call) => call.recordId === 'recOLDPHONE' && call.method !== 'GET'), false);
});

test('a failed ad-route duplicate lookup still saves the lead', async () => {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const call = parseCall(url, init);
    calls.push(call);
    if (call.method === 'GET') throw new Error('airtable down');
    return { ok: true, status: 200, json: async () => ({ id: 'recNEW', fields: call.body.fields }) };
  };
  const res = await post(startBody({ route: 'ad', email: 'down@example.com' }));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.recordId, 'recNEW');
  assert.equal(calls.find((call) => call.method === 'POST').body.fields.Duplicate, undefined);
});

function capiCalls(calls) {
  return calls.filter((call) => call.url.includes('graph.facebook.com'));
}

async function saveBand(track, headers) {
  process.env.META_PIXEL_ID = 'pixel-test';
  process.env.META_CAPI_TOKEN = 'capi-test';
  const calls = installAirtable();
  const start = await post(startBody({
    route: 'ad',
    email: `band-${Math.random().toString(16).slice(2)}@example.com`,
    track
  }), headers);
  assert.equal(start.body.ok, true);
  const phone = await post({
    action: 'phone', route: 'ad', guide: 'wtp', phone: '07700911123',
    recordId: start.body.recordId, sig: start.body.sig, track
  }, headers);
  assert.equal(phone.body.ok, true);
  const band = await post({
    action: 'band', route: 'ad', guide: 'wtp', band: 'u100', eventId: 'evt-test',
    recordId: phone.body.recordId, sig: phone.body.sig, track,
    fbc: headers && headers.fbc
  }, headers);
  assert.equal(band.body.ok, true);
  return { calls, created: calls.find((call) => call.method === 'POST').body.fields };
}

test('ad route maps funnel source and campaign, and sends Meta events only for Meta traffic', async () => {
  assert.equal(lead.funnelSource({ platform: 'linkedin' }), 'LinkedIn');
  assert.equal(lead.funnelSource({ platform: 'LINKEDIN', fbc: 'fb.1.1.cookie' }), 'LinkedIn');
  assert.equal(lead.funnelSource({ platform: 'facebook' }), 'Meta');
  assert.equal(lead.funnelSource({ platform: 'IG' }), 'Meta');
  assert.equal(lead.funnelSource({ platform: 'google', fbclid: 'click' }), 'Meta');
  assert.equal(lead.funnelSource({ platform: 'email' }), 'Website');
  assert.equal(lead.funnelSource({ platform: 'tiktok' }), 'Other');
  assert.equal(lead.funnelSource({}), 'Other');
  assert.equal(lead.adCampaign('wtp', { platform: 'linkedin', medium: 'post' }), 'LinkedIn post');
  assert.equal(lead.adCampaign('wtp', { platform: 'linkedin', medium: 'dm' }), 'LinkedIn DM');
  assert.equal(lead.adCampaign('45c', { platform: 'linkedin', medium: 'post', campaign: 'Launch' }), '45C Direct | Launch');
  assert.equal(lead.adCampaign('wtp', {}), 'WTP Direct');
  assert.equal(lead.metaTraffic({ platform: 'linkedin' }, ''), false);
  assert.equal(lead.metaTraffic({ platform: 'google' }, 'fb.1.1.cookie'), true);
  assert.equal(lead.metaTraffic({ isMeta: true }, ''), false);

  try {
    const linkedin = await saveBand({ platform: 'linkedin', medium: 'post' });
    assert.equal(linkedin.created['Funnel Source'], 'LinkedIn');
    assert.equal(linkedin.created['Campaign Name'], 'LinkedIn post');
    assert.equal(linkedin.created.Platform, 'linkedin');
    assert.equal(capiCalls(linkedin.calls).length, 0);
    assert.equal(linkedin.calls.some((call) => call.method === 'POST'), true);

    const aliases = [
      ['facebook', 'Meta'],
      ['Instagram', 'Meta'],
      ['fb', 'Meta'],
      ['IG', 'Meta'],
      ['google', 'Google'],
      ['Email', 'Website'],
      ['tiktok', 'Other'],
      ['', 'Other']
    ];
    for (const [platform, source] of aliases) {
      const saved = await saveBand({ platform, medium: platform ? 'post' : '' });
      assert.equal(saved.created['Funnel Source'], source, platform || '(missing)');
      const sent = capiCalls(saved.calls);
      if (source === 'Meta') {
        assert.equal(sent.length, 1, platform);
        assert.equal(sent[0].body.data[0].event_name, 'Lead');
      } else {
        assert.equal(sent.length, 0, platform || '(missing)');
      }
    }

    const click = await saveBand({ fbclid: 'IwAR123' });
    assert.equal(click.created['Funnel Source'], 'Meta');
    assert.equal(click.created['Campaign Name'], 'WTP Direct');
    assert.equal(capiCalls(click.calls)[0].body.data[0].event_name, 'Lead');

    const cookieOnly = await saveBand(
      { platform: 'google', medium: 'cpc' },
      { cookie: '_fbc=fb.1.1700000000.AbC' }
    );
    assert.equal(cookieOnly.created['Funnel Source'], 'Google');
    assert.equal(cookieOnly.created['Campaign Name'], 'Google CPC');
    assert.equal(capiCalls(cookieOnly.calls)[0].body.data[0].event_name, 'Lead');
    assert.equal(capiCalls(cookieOnly.calls)[0].body.data[0].user_data.fbc, 'fb.1.1700000000.AbC');

    const explicit = await saveBand({ platform: 'linkedin', medium: 'dm', campaign: 'Spring Sale' });
    assert.equal(explicit.created['Funnel Source'], 'LinkedIn');
    assert.equal(explicit.created['Campaign Name'], 'WTP Direct | Spring Sale');
    assert.equal(capiCalls(explicit.calls).length, 0);

    const lied = await saveBand({ platform: 'linkedin', medium: 'post', isMeta: true });
    assert.equal(lied.created['Funnel Source'], 'LinkedIn');
    assert.equal(capiCalls(lied.calls).length, 0);

    process.env.META_PIXEL_ID = 'pixel-test';
    process.env.META_CAPI_TOKEN = 'capi-test';
    assert.equal(lead.accessCreateSource({ platform: 'facebook' }), 'Other');
    assert.equal(lead.accessCreateSource({ fbclid: 'click' }), 'Other');
    assert.equal(lead.accessCreateSource({ platform: 'google' }), 'Google');
    assert.equal(lead.accessCreateSource({ platform: 'linkedin' }), 'LinkedIn');
    assert.equal(lead.accessCreateSource({ platform: 'email' }), 'Website');
    assert.equal(lead.accessCreateSource({}), 'Other');

    const accessCalls = installAirtable();
    const accessStart = await post(startBody({ track: { platform: 'facebook', campaign: 'Form Ad' } }));
    assert.equal(accessStart.body.recordId, null);
    const accessPhone = await confirmAccess(accessStart);
    const accessBand = await post({
      action: 'band', route: 'access', guide: 'wtp', band: '100-250', eventId: 'evt-access',
      recordId: accessPhone.body.recordId, sig: accessPhone.body.sig,
      track: { platform: 'facebook', campaign: 'Form Ad' }
    });
    assert.equal(accessBand.body.ok, true);
    assert.equal(accessCalls.find((call) => call.method === 'POST').body.fields['Funnel Source'], 'Other');
    assert.equal(accessCalls.find((call) => call.method === 'POST').body.fields['Campaign Name'], 'Form Ad');
    assert.equal(capiCalls(accessCalls)[0].body.data[0].event_name, 'ConfirmedLead');

    const quietAccess = installAirtable();
    const quietStart = await post(startBody({ email: 'quiet@example.com' }));
    const quietPhone = await confirmAccess(quietStart);
    await post({
      action: 'band', route: 'access', guide: 'wtp', band: 'u100', eventId: 'evt-quiet',
      recordId: quietPhone.body.recordId, sig: quietPhone.body.sig, track: {}
    });
    assert.equal(quietAccess.find((call) => call.method === 'POST').body.fields['Funnel Source'], 'Other');
    assert.equal(capiCalls(quietAccess).length, 0);
  } finally {
    delete process.env.META_PIXEL_ID;
    delete process.env.META_CAPI_TOKEN;
  }
});

test('the browser fires the pixel event only for Meta traffic', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /medium: qs\.get\('utm_medium'\)/);
  assert.equal(html.includes('isMeta:'), false);
  const fn = html.slice(html.indexOf('function isMetaOrigin()'), html.indexOf('function applyRoute()'));
  const gate = new Function('track', 'cookie', `${fn}; return isMetaOrigin();`);
  const noCookie = () => '';
  assert.equal(gate({ platform: 'linkedin', fbclid: '' }, noCookie), false);
  assert.equal(gate({ platform: 'facebook', fbclid: '' }, noCookie), true);
  assert.equal(gate({ platform: 'ig', fbclid: '' }, noCookie), true);
  assert.equal(gate({ platform: 'google', fbclid: 'click' }, noCookie), true);
  assert.equal(gate({ platform: 'email', fbclid: '' }, () => 'fb.1.1.cookie'), true);
  assert.equal(gate({ platform: '', fbclid: '' }, noCookie), false);
  assert.match(html, /function px\(name,params,eid\)\{\s*if\(!isMetaOrigin\(\)\) return;/);
  assert.match(html, /function maybePixel\(\)\{ if\(isMetaOrigin\(\)\) loadPixel\(\); \}/);
  assert.equal(html.includes("if(ck==='yes') loadPixel()"), false);
});

test('the trust line keeps only Secure and the phone step carries the matched session', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /<div class="trust"><span>🔒 Secure<\/span><\/div>/);
  assert.equal(html.includes('No spam'), false);
  assert.equal(html.includes('ICO registered'), false);
  assert.ok(html.includes(CONSENT));
  assert.match(html, /if\(r\.recordId && r\.sig\)\{ state\.recordId=r\.recordId; state\.sig=r\.sig; \}/);
  assert.match(html, /state\.recordId=r\.recordId; state\.sig=r\.sig; state\.first=fn; state\.email=em;/);
  assert.match(html, /body\.recordId=state\.recordId; body\.sig=state\.sig;/);
});

test('a return visit hours later updates the lead matched by LP Email', async () => {
  const calls = installAirtable({
    emailRecords: [{
      id: 'recRACHAEL',
      fields: {
        Email: 'rachael.form@outlook.com',
        'LP Email': 'rachelb3630@gmail.com',
        'Full Name': 'Rachael Brown',
        'Funnel Source': 'Meta',
        'Campaign Name': 'Instant form',
        'Meta Ad ID': 'ad-keep'
      }
    }]
  });
  const res = await post(startBody({
    first: 'Rachael',
    last: 'Brown',
    email: 'RachelB3630@googlemail.com'
  }));
  assert.equal(res.body.recordId, 'recRACHAEL');
  assert.equal(res.body.sig, lead.sign('recRACHAEL'));
  assert.match(calls[0].formula, /LOWER\(TRIM\(\{LP Email\}\)\)='rachelb3630@gmail\.com'/);
  assert.match(calls[0].formula, /LOWER\(TRIM\(\{LP Email\}\)\)='rachelb3630@googlemail\.com'/);
  assert.equal(calls[0].formula.includes('IS_AFTER'), false);
  assert.equal(calls[0].formula.includes('Date Captured'), false);
  const patch = calls.find((call) => call.method === 'PATCH' && call.recordId === 'recRACHAEL');
  assert.equal(patch.body.fields['LP Email'], 'rachelb3630@googlemail.com');
  assert.equal(patch.body.fields['LP Name'], 'Rachael Brown');
  for (const key of ['Email', 'Full Name', 'Funnel Source', 'Campaign Name', 'Meta Ad ID']) {
    assert.equal(patch.body.fields[key], undefined, key);
  }
  const phone = await confirmAccess(res);
  assert.equal(phone.body.recordId, 'recRACHAEL');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
});

test('the same phone with a new email updates the existing lead', async () => {
  const calls = installAirtable({
    phoneRecords: [{
      id: 'recPHONE',
      fields: {
        Phone: '07700 900123',
        Email: 'meta.form@example.com',
        'Full Name': 'Jane Doe',
        'Funnel Source': 'Meta',
        'Campaign Name': 'Keep Me',
        'Meta Ad ID': 'ad1'
      }
    }]
  });
  const start = await post(startBody({ email: 'new.person@example.com', first: 'Someone', last: 'Else' }));
  assert.equal(start.body.recordId, null);
  const phone = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700 900123',
    recordId: start.body.recordId, sig: start.body.sig
  });
  assert.equal(phone.body.ok, true);
  assert.equal(phone.body.recordId, 'recPHONE');
  const phoneGet = calls.find((call) => call.formula && call.formula.includes('{Confirmed Phone}'));
  assert.equal(phoneGet.formula.includes('IS_AFTER'), false);
  assert.equal(phoneGet.formula.includes('Funnel Source'), false);
  const patch = calls.find((call) => call.method === 'PATCH');
  assert.equal(patch.recordId, 'recPHONE');
  assert.equal(patch.body.fields['Confirmed Phone'], '+447700900123');
  assert.equal(patch.body.fields['LP Confirmed'], true);
  assert.equal(patch.body.fields['LP Email'], 'new.person@example.com');
  assert.match(patch.body.fields['LP Consent'], /typed email: new\.person@example.com$/);
  assert.equal(patch.body.fields['LP Name'], 'Someone Else');
  for (const key of ['Email', 'Full Name', 'Funnel Source', 'Campaign Name', 'Meta Ad ID', 'Phone', 'Lead Status']) {
    assert.equal(patch.body.fields[key], undefined, key);
  }
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(
    calls.filter((call) => call.formula && call.formula.includes('{Full Name}') && !call.formula.includes('{Meta Leadgen ID}')).length,
    0
  );

  const confirmedOnly = installAirtable({
    phoneRecords: [{
      id: 'recCONF',
      fields: { 'Confirmed Phone': '+447700900123', Email: 'old@example.com', 'Campaign Name': 'Old', 'Funnel Source': 'Meta' }
    }]
  });
  const again = await post(startBody({ email: 'another@example.com', first: 'Ann', last: 'Other' }));
  const merged = await confirmAccess(again);
  assert.equal(merged.body.recordId, 'recCONF');
  assert.equal(confirmedOnly.some((call) => call.method === 'POST'), false);
  const confirmedPatch = confirmedOnly.find((call) => call.method === 'PATCH');
  assert.equal(confirmedPatch.body.fields['LP Email'], 'another@example.com');
  assert.equal(confirmedPatch.body.fields['LP Name'], 'Ann Other');
  assert.equal(confirmedPatch.body.fields.Email, undefined);
  assert.equal(confirmedPatch.body.fields['Full Name'], undefined);
  assert.equal(confirmedPatch.body.fields['Campaign Name'], undefined);
});

test('a brand-new person creates one record that includes the phone', async () => {
  const calls = installAirtable();
  const start = await post(startBody({
    track: { campaign: 'WTP LP access test v1', adset: 'WTP LP access test v1 adset', platform: 'facebook' }
  }));
  assert.equal(start.body.recordId, null);
  assert.equal(calls.some((call) => call.method !== 'GET'), false);
  const phone = await confirmAccess(start);
  assert.equal(phone.body.recordId, 'recNEW');
  assert.equal(phone.body.sig, lead.sign('recNEW'));
  const posts = calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 1);
  const created = posts[0].body.fields;
  assert.equal(created['Full Name'], 'Jane Doe');
  assert.equal(created['LP Name'], 'Jane Doe');
  assert.equal(created.Email, 'jane@example.com');
  assert.equal(created['Lead Status'], 'New');
  assert.equal(created['Confirmed Phone'], '+447700900123');
  assert.equal(created['LP Confirmed'], true);
  assert.equal(created['Campaign Name'], 'WTP Confirmed Route');
  assert.equal(created['Ad Set'], 'WTP Confirmed Route');
  assert.equal(created['Funnel Source'], 'Other');
  assert.equal(created.Phone, undefined);
  assert.equal(calls.some((call) => call.method === 'PATCH'), false);
});

test('an email typed in the surname box still matches the lead', async () => {
  const calls = installAirtable({
    anyNameRecords: [{
      id: 'recSURNAME',
      fields: {
        'Full Name': 'Jane Doe@gmail.com',
        Email: 'meta@example.com',
        'Funnel Source': 'Meta',
        'Campaign Name': 'Keep Me'
      }
    }]
  });
  const start = await post(startBody({ first: 'Jane', last: 'Doe@gmail.com', email: 'typed@example.com' }));
  assert.equal(start.body.recordId, null);
  assert.equal(calls.some((call) => call.method === 'POST'), false);
  const recent = calls.find((call) => call.formula && call.formula.includes('{Meta Leadgen ID}'));
  assert.match(recent.formula, /='jane doe'/);
  const phone = await confirmAccess(start);
  assert.equal(phone.body.recordId, 'recSURNAME');
  const exact = calls.filter((call) => call.formula && call.formula.includes('{Full Name}') && !call.formula.includes('{Meta Leadgen ID}'));
  assert.equal(exact.length, 1);
  assert.match(exact[0].formula, /='jane doe'/);
  assert.match(exact[0].formula, /FIND\('@'/);
  assert.equal(exact[0].formula.includes('IS_AFTER'), false);
  const patch = calls.find((call) => call.method === 'PATCH');
  assert.equal(patch.recordId, 'recSURNAME');
  assert.equal(patch.body.fields['LP Email'], 'typed@example.com');
  assert.equal(patch.body.fields['LP Name'], 'Jane Doe@gmail.com');
  assert.equal(patch.body.fields['Confirmed Phone'], '+447700900123');
  for (const key of ['Email', 'Full Name', 'Funnel Source', 'Campaign Name']) {
    assert.equal(patch.body.fields[key], undefined, key);
  }
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
});

test('leaving before the phone step creates no record', async () => {
  const calls = installAirtable();
  const res = await post(startBody({ email: 'left@example.com' }));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.recordId, null);
  assert.equal(lead.readPending(res.body.sig).email, 'left@example.com');
  assert.equal(calls.some((call) => call.method !== 'GET'), false);
  assert.equal(calls.length, 2);
  const band = await post({
    action: 'band', route: 'access', guide: 'wtp', band: 'u100',
    recordId: res.body.recordId, sig: res.body.sig
  });
  assert.equal(band.statusCode, 400);
  assert.equal(band.body.error, 'session');
  assert.equal(calls.some((call) => call.method !== 'GET'), false);
});

test('a pending token expires after two hours and a tampered token is rejected', async () => {
  const fresh = lead.signPending({
    iat: Date.now(),
    first: 'Jane', last: 'Doe', email: 'jane@example.com', consent: 'c', guide: 'wtp', track: {}
  });
  assert.equal(lead.readPending(fresh).email, 'jane@example.com');
  const stale = lead.signPending({
    iat: Date.now() - 2 * 60 * 60 * 1000 - 1000,
    first: 'Jane', last: 'Doe', email: 'jane@example.com', consent: 'c', guide: 'wtp', track: {}
  });
  assert.equal(lead.readPending(stale), null);
  const flipped = fresh.slice(0, -1) + (fresh.endsWith('a') ? 'b' : 'a');
  assert.equal(lead.readPending(flipped), null);
  const calls = installAirtable();
  const res = await post({
    action: 'phone', route: 'access', guide: 'wtp', phone: '07700900123',
    recordId: null, sig: stale
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'session');
  assert.equal(calls.length, 0);
});

test('step 1 without a recordId still hands the token to the phone step and n8n', async () => {
  process.env.N8N_WEBHOOK = 'https://n8n.example/hook';
  try {
    const calls = installAirtable();
    const start = await post(startBody({ email: 'token@example.com' }));
    const state = { recordId: start.body.recordId, sig: start.body.sig };
    assert.equal(state.recordId, null);
    assert.ok(state.sig);
    const started = calls.find((call) => String(call.url).includes('n8n.example'));
    assert.equal(started.body.step, 'start');
    assert.equal(started.body.route, 'access');
    assert.equal(started.body.created, false);
    assert.equal(started.body.recordId, null);
    assert.equal(started.body.sig, state.sig);
    assert.equal(started.body.email, 'token@example.com');
    assert.equal(started.body.first, 'Jane');
    assert.equal(started.body.guide, 'wtp');
    const phone = await post({
      action: 'phone', route: 'access', guide: 'wtp', phone: '07700900123',
      recordId: state.recordId, sig: state.sig
    });
    assert.equal(phone.body.ok, true);
    assert.equal(phone.body.recordId, 'recNEW');
    assert.equal(phone.body.sig, lead.sign('recNEW'));
    const state2 = phone.body.recordId && phone.body.sig
      ? { recordId: phone.body.recordId, sig: phone.body.sig }
      : state;
    const hooks = calls.filter((call) => String(call.url).includes('n8n.example'));
    assert.equal(hooks[1].body.step, 'phone');
    assert.equal(hooks[1].body.recordId, 'recNEW');
    assert.equal(hooks[1].body.guide, 'wtp');
    const band = await post({
      action: 'band', route: 'access', guide: 'wtp', band: 'u100',
      recordId: state2.recordId, sig: state2.sig
    });
    assert.equal(band.body.ok, true);
    const bandPatch = calls.find((call) => call.body && call.body.fields && call.body.fields['Self-Declared Band']);
    assert.equal(bandPatch.recordId, 'recNEW');
    assert.equal(bandPatch.body.fields['Self-Declared Band'], 'Under £100,000');
    assert.equal(calls.filter((call) => String(call.url).includes('n8n.example')).pop().body.guide, 'wtp');
  } finally {
    delete process.env.N8N_WEBHOOK;
  }
});

function freezeTimes(fields) {
  const out = {};
  for (const key of Object.keys(fields)) {
    out[key] = typeof fields[key] === 'string'
      ? fields[key].replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, 'TS')
      : fields[key];
  }
  return out;
}

test('WTP writes stay byte-identical for the same inputs', async () => {
  const adCalls = installAirtable();
  const ad = await post(startBody({
    route: 'ad',
    guide: 'wtp',
    track: { campaign: 'Launch', adset: 'Broad', adId: 'ad9', platform: 'facebook' }
  }));
  assert.equal(ad.body.ok, true);
  assert.deepEqual(freezeTimes(adCalls.find((call) => call.method === 'POST').body.fields), {
    'Full Name': 'Jane Doe',
    'LP Name': 'Jane Doe',
    Email: 'jane@example.com',
    'Lead Status': 'New',
    'Funnel Source': 'Meta',
    'Campaign Name': 'WTP Direct | Launch',
    'Ad Set': 'Broad',
    'Meta Ad ID': 'ad9',
    Platform: 'facebook',
    'LP Consent': `TS | guide-wtp | ${CONSENT}`
  });

  const accessCalls = installAirtable();
  const start = await post(startBody({ guide: 'wtp', track: {} }));
  assert.equal(start.body.recordId, null);
  const phone = await confirmAccess(start, 'wtp');
  assert.equal(phone.body.recordId, 'recNEW');
  assert.deepEqual(freezeTimes(accessCalls.find((call) => call.method === 'POST').body.fields), {
    'Full Name': 'Jane Doe',
    'LP Name': 'Jane Doe',
    Email: 'jane@example.com',
    'Lead Status': 'New',
    'Campaign Name': 'Landing Page - The Wealth Turning Point',
    'LP Consent': `TS | guide-wtp/access | ${CONSENT}`,
    'Confirmed Phone': '+447700900123',
    'LP Confirmed': true,
    'LP Confirmed At': 'TS',
    'Funnel Source': 'Other'
  });
  assert.equal(lead.consentMarker('wtp', 'ad'), 'guide-wtp');
  assert.equal(lead.consentMarker('wtp', 'access'), 'guide-wtp/access');
});

test('45C consent marker, campaign fallback, host choice and unknown guide', async () => {
  assert.equal(lead.consentMarker('45c', 'ad'), 'guide-45c');
  assert.equal(lead.consentMarker('45c', 'access'), 'guide-45c/access');
  assert.equal(lead.resolveGuide('guide-45c.trustevo.co.uk', 'nope'), '45c');
  assert.equal(lead.resolveGuide('GUIDE-45C.trustevo.co.uk:443', ''), '45c');
  assert.equal(lead.resolveGuide('guide-wtp.trustevo.co.uk', undefined), 'wtp');
  assert.equal(lead.resolveGuide('preview.vercel.app', '45C'), '45c');
  assert.equal(lead.resolveGuide('preview.vercel.app', 'not-a-guide'), 'wtp');
  assert.equal(lead.resolveGuide('evil.example', { guide: '45c' }), 'wtp');
  assert.equal(lead.requestHost({
    headers: { 'x-forwarded-host': 'guide-45c.trustevo.co.uk:443, internal.vercel.app', host: 'wrong.example' }
  }), 'guide-45c.trustevo.co.uk');

  const direct = installAirtable();
  const directRes = await post(startBody({
    route: 'ad',
    guide: '45c',
    email: 'direct45@example.com',
    track: {}
  }));
  assert.equal(directRes.body.ok, true);
  const directFields = direct.find((call) => call.method === 'POST').body.fields;
  assert.match(directFields['LP Consent'], /\| guide-45c \| /);
  assert.equal(directFields['LP Consent'].includes('guide-wtp'), false);
  assert.equal(directFields['Campaign Name'], '45C Direct');
  assert.equal(directFields['Funnel Source'], 'Other');

  const accessCalls = installAirtable();
  const accessStart = await post(startBody({ guide: '45c', email: 'access45@example.com', track: {} }));
  assert.equal(accessStart.body.recordId, null);
  assert.equal(lead.readPending(accessStart.body.sig).guide, '45c');
  await confirmAccess(accessStart, '45c');
  const accessFields = accessCalls.find((call) => call.method === 'POST').body.fields;
  assert.equal(accessFields['Campaign Name'], 'Landing Page - The 45% Club');
  assert.match(accessFields['LP Consent'], /\| guide-45c\/access \| /);
  assert.equal(accessFields['LP Consent'].includes('| guide-wtp'), false);
  assert.equal(accessFields['Funnel Source'], 'Other');
  assert.equal(accessFields['Confirmed Phone'], '+447700900123');

  const fromHost = installAirtable();
  const hostBody = startBody({
    route: 'ad',
    email: 'host45@example.com',
    guide: 'not-a-guide',
    track: { platform: 'facebook', campaign: 'Launch' }
  });
  const hostRes = await post(hostBody, { host: 'internal.vercel.app', 'x-forwarded-host': 'guide-45c.trustevo.co.uk' });
  assert.equal(hostRes.statusCode, 200);
  assert.equal(hostRes.body.ok, true);
  const hostFields = fromHost.find((call) => call.method === 'POST').body.fields;
  assert.equal(hostFields['Campaign Name'], '45C Direct | Launch');
  assert.equal(hostFields['Funnel Source'], 'Meta');
  assert.match(hostFields['LP Consent'], /\| guide-45c \| /);

  const unknown = installAirtable();
  const unknownBody = startBody({ route: 'ad', email: 'unknown@example.com', track: { platform: 'linkedin', medium: 'post' } });
  delete unknownBody.guide;
  const unknownRes = await post(unknownBody, { host: 'preview-abc.vercel.app' });
  assert.equal(unknownRes.body.ok, true);
  const unknownFields = unknown.find((call) => call.method === 'POST').body.fields;
  assert.equal(unknownFields['Campaign Name'], 'LinkedIn post');
  assert.equal(unknownFields['Funnel Source'], 'LinkedIn');
  assert.match(unknownFields['LP Consent'], /\| guide-wtp \| /);

  const namedHost = installAirtable();
  const namedBody = startBody({ route: 'ad', email: 'named-host@example.com', track: {} });
  delete namedBody.guide;
  await post(namedBody, { host: 'guide-wtp.trustevo.co.uk' });
  const namedFields = namedHost.find((call) => call.method === 'POST').body.fields;
  assert.equal(namedFields['Campaign Name'], 'WTP Direct');
  assert.match(namedFields['LP Consent'], /\| guide-wtp \| /);

  process.env.N8N_WEBHOOK = 'https://n8n.example/hook';
  try {
    const hooked = installAirtable();
    await post(startBody({ route: 'ad', guide: '45c', email: 'hook45@example.com', track: { platform: 'facebook' } }));
    const sent = hooked.find((call) => String(call.url).includes('n8n.example'));
    assert.equal(sent.body.step, 'start');
    assert.equal(sent.body.guide, '45c');
    assert.equal(sent.body.route, 'ad');
  } finally {
    delete process.env.N8N_WEBHOOK;
  }
});

test('cookie choices still store yes or no and only Accept loads the pixel', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /if\(ck==='yes'\) maybePixel\(\); else if\(ck!=='no'\) \$\('ck'\)\.style\.display='block'/);
  assert.match(html, /\$\('cka'\)\.onclick=function\(\)\{store\('te_ck','yes'\);\$\('ck'\)\.style\.display='none';maybePixel\(\)\}/);
  assert.match(html, /\$\('ckr'\)\.onclick=function\(\)\{store\('te_ck','no'\);\$\('ck'\)\.style\.display='none'\}/);
  assert.match(html, /\$\('ckopen'\)\.onclick=function\(e\)\{e\.preventDefault\(\);\$\('ck'\)\.style\.display='block'\}/);
  assert.match(html, /id="cka"/);
  assert.match(html, /id="ckr"/);
  assert.equal(html.includes('>Accept all<'), true);
  assert.equal(html.includes('>Reject non-essential<'), true);
});

test('the page chooses 45c from the host or ?g=45c and leaves every other host on wtp', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const source = html.slice(html.indexOf('window.TE_GUIDES = '), html.indexOf('function guideKey('));
  const guides = new Function('window', `${source}; return window.TE_GUIDES;`)({});
  assert.equal(guides['45c'].toc.length, 16);
  assert.equal(guides.wtp.toc.length, 16);
  assert.equal(guides['45c'].name, 'The 45% Club');
  assert.equal(guides['45c'].url, 'https://45-percent-club.trustevo.co.uk/');
  assert.equal(guides['45c'].pdf, 'https://45-percent-club.trustevo.co.uk/pdf');
  assert.equal(guides.wtp.pdf, 'https://wealth-turning-point.trustevo.co.uk/pdf');
  assert.equal(guides.wtp.url, 'https://wealth-turning-point.trustevo.co.uk/');
  assert.equal(/\.pdf[?"']/.test(html), false);
  assert.equal(html.includes('The-Wealth-Turning-Point'), false);
  assert.equal(html.includes('The-45-Club'), false);
  assert.equal(html.includes('?v='), false);
  assert.match(html, /href="\/favicon.png"/);
  const copy = JSON.stringify(guides['45c']);
  for (const word of ['trap', 'trick', 'loophole', 'avoid tax', 'guaranteed', 'secret']) {
    assert.equal(copy.toLowerCase().includes(word), false, word);
  }
  assert.equal(copy.includes('!'), false);
  const fn = html.slice(html.indexOf('function guideKey('), html.indexOf('function applyGuide('));
  const guideKey = new Function(`${fn}; return guideKey;`)();
  assert.equal(guideKey('guide-45c.trustevo.co.uk', ''), '45c');
  assert.equal(guideKey('guide-45c.trustevo.co.uk', '?utm_source=facebook'), '45c');
  assert.equal(guideKey('guide-wtp.trustevo.co.uk', ''), 'wtp');
  assert.equal(guideKey('guide-wtp.trustevo.co.uk', '?utm_campaign=Launch'), 'wtp');
  assert.equal(guideKey('preview-abc.vercel.app', '?g=45c'), '45c');
  assert.equal(guideKey('preview-abc.vercel.app', '?utm_source=facebook&g=45C'), '45c');
  assert.equal(guideKey('guide-wtp.trustevo.co.uk', '?g=45c'), '45c');
  assert.equal(guideKey('preview-abc.vercel.app', ''), 'wtp');
  assert.equal(guideKey('not-a-host.example', '?g=nope'), 'wtp');
  assert.equal(guideKey('not-a-host.example', '', '45c'), '45c');
  assert.equal(guideKey('guide-wtp.trustevo.co.uk', '', '45c'), 'wtp');
  assert.equal(guideKey('', ''), 'wtp');
});

test('access skips ConfirmedLead for Under £100,000 and still sends it for higher bands', async () => {
  assert.equal(lead.metaEventFor('access', 'u100'), null);
  assert.equal(lead.metaEventFor('access', '100-250'), 'ConfirmedLead');
  assert.equal(lead.metaEventFor('access', '500p'), 'ConfirmedLead');
  assert.equal(lead.metaEventFor('ad', 'u100'), 'Lead');

  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /state\.band==='u100'\?null:'ConfirmedLead'/);
  assert.match(html, /if\(ev\) px\(ev,/);

  process.env.META_PIXEL_ID = 'pixel-test';
  process.env.META_CAPI_TOKEN = 'capi-test';
  process.env.N8N_WEBHOOK = 'https://n8n.example/hook';
  const meta = { platform: 'facebook' };
  try {
    for (const guide of ['wtp', '45c']) {
      const calls = installAirtable();
      const start = await post(startBody({
        guide,
        email: `${guide}-u100@example.com`,
        track: meta
      }));
      const phone = await confirmAccess(start, guide);
      assert.equal(phone.body.ok, true);
      const band = await post({
        action: 'band', route: 'access', guide, band: 'u100', eventId: `evt-${guide}-u100`,
        recordId: phone.body.recordId, sig: phone.body.sig, track: meta
      });
      assert.equal(band.body.ok, true);
      assert.equal(capiCalls(calls).length, 0);
      const bandPatch = calls.find((call) => call.body && call.body.fields && call.body.fields['Self-Declared Band']);
      assert.equal(bandPatch.body.fields['Self-Declared Band'], 'Under £100,000');
      const hooks = calls.filter((call) => String(call.url).includes('n8n.example') && call.body && call.body.step === 'band');
      assert.equal(hooks.length, 1);
      assert.equal(hooks[0].body.band, 'Under £100,000');
      assert.equal(hooks[0].body.guide, guide);
      assert.equal(hooks[0].body.route, 'access');
    }

    const bands = [
      ['100-250', 36, 'evt-100-250'],
      ['250-500', 50, 'evt-250-500'],
      ['500p', 64, 'evt-500p']
    ];
    for (const [bandKey, value, eventId] of bands) {
      const calls = installAirtable();
      const start = await post(startBody({
        email: `${bandKey}@example.com`,
        track: meta
      }));
      const phone = await confirmAccess(start);
      const band = await post({
        action: 'band', route: 'access', guide: 'wtp', band: bandKey, eventId,
        recordId: phone.body.recordId, sig: phone.body.sig, track: meta
      });
      assert.equal(band.body.ok, true);
      const sent = capiCalls(calls);
      assert.equal(sent.length, 1, bandKey);
      assert.equal(sent[0].body.data[0].event_name, 'ConfirmedLead');
      assert.equal(sent[0].body.data[0].event_id, eventId);
      assert.equal(sent[0].body.data[0].custom_data.value, value);
      assert.equal(sent[0].body.data[0].custom_data.currency, 'GBP');
    }
  } finally {
    delete process.env.META_PIXEL_ID;
    delete process.env.META_CAPI_TOKEN;
    delete process.env.N8N_WEBHOOK;
  }
});
