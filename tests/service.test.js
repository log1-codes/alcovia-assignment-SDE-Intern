'use strict';

// Run with: node --test tests/*.test.js
// Every test starts from POST /reset, so order does not matter.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer, Store } = require('../app');

const ROOT = path.join(__dirname, '..');
const SAMPLES = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'sample_calls.json'), 'utf8'));

let server;
let base;
let store;
let tmpDir;
let logPath;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcovia-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.cpSync(path.join(ROOT, 'data'), dataDir, { recursive: true });
  logPath = path.join(tmpDir, 'actions_log.jsonl');
  store = new Store(dataDir, logPath);
  server = createServer(store);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test.beforeEach(async () => {
  await post('/reset');
});

async function post(route, payload = {}) {
  const response = await fetch(base + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

async function get(route) {
  const response = await fetch(base + route);
  return { status: response.status, body: await response.json() };
}

async function call(tool, role, callerId, args = {}) {
  const result = await post(`/tools/${tool}`, { caller_id: callerId, role, args });
  assert.equal(result.status, 200);
  return result.body;
}

function ok(body, field) {
  assert.equal(body.ok, true, JSON.stringify(body));
  return body.data[field];
}

function code(body) {
  assert.equal(body.ok, false, JSON.stringify(body));
  return body.error.code;
}

// -- the published examples -------------------------------------------------

test('all sample calls match exactly', async () => {
  for (const sample of SAMPLES) {
    const { role, caller_id: callerId, args } = sample.request;
    const body = await call(sample.tool, role, callerId, args);
    assert.deepEqual(body, sample.response, sample.tool);
  }
});

// -- identity and privacy ----------------------------------------------------

test('a teen cannot read another student', async () => {
  assert.equal(code(await call('get_roadmap', 'teen', 'ST001', { student_id: 'ST002' })), 'forbidden');
  assert.equal(code(await call('list_sessions', 'teen', 'ST001', { student_id: 'ST002' })), 'forbidden');
});

test('a parent cannot read another parent’s child', async () => {
  assert.equal(code(await call('get_progress', 'parent', 'P001', { student_id: 'ST012' })), 'forbidden');
  assert.equal(code(await call('get_roadmap', 'parent', 'P014', { student_id: 'ST009' })), 'forbidden');
});

test('a coach cannot read students they do not own', async () => {
  assert.equal(code(await call('get_progress', 'coach', 'C02', { student_id: 'ST007' })), 'forbidden');
});

test('cannot act on a session that is not yours', async () => {
  const body = await call('reschedule_session', 'parent', 'P001', {
    session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30',
  });
  assert.equal(code(body), 'forbidden');
});

test('unknown or mismatched identities are refused', async () => {
  assert.equal(code(await call('list_students', 'parent', 'P999')), 'forbidden');
  assert.equal(code(await call('list_students', 'teen', 'P001')), 'forbidden');
  const badRole = await post('/tools/list_students', {
    caller_id: 'P001', role: 'admin', args: {},
  });
  assert.equal(code(badRole.body), 'invalid_request');
});

test('parent links are unioned across both files', async () => {
  assert.equal((await call('get_roadmap', 'parent', 'P013', { student_id: 'ST013' })).ok, true);
  const children = ok(await call('list_students', 'parent', 'P004'), 'students');
  assert.deepEqual(children.map((s) => s.student_id), ['ST005', 'ST006']);
  for (const parent of ['P006', 'P007']) {
    assert.equal((await call('get_roadmap', 'parent', parent, { student_id: 'ST008' })).ok, true);
  }
});

test('name filter only searches your own students', async () => {
  const sethi = ok(await call('list_students', 'parent', 'P004', { name: 'Sethi' }), 'students');
  assert.deepEqual(sethi.map((s) => s.student_id), ['ST005', 'ST006']);
  // ST011's name has leading spaces and lower-case letters.
  const aarav = ok(await call('list_students', 'coach', 'C02', { name: '  aarav  ' }), 'students');
  assert.deepEqual(aarav.map((s) => s.student_id).sort(), ['ST003', 'ST011']);
  assert.deepEqual(
    ok(await call('list_students', 'parent', 'P001', { name: 'Zoya' }), 'students'), []
  );
});

test('a missing student id asks for clarification', async () => {
  const body = await call('get_roadmap', 'parent', 'P004');
  assert.equal(code(body), 'needs_clarification');
  assert.match(body.error.message, /ST005/);
  assert.match(body.error.message, /ST006/);
});

// -- read tools and messy data -----------------------------------------------

test('sessions split by actual time, not a stale status', async () => {
  // S006 says "scheduled" but started before meta.now.
  const upcoming = ok(await call('list_sessions', 'parent', 'P002', {
    student_id: 'ST002', status: 'upcoming',
  }), 'sessions').map((s) => s.session_id);
  const past = ok(await call('list_sessions', 'parent', 'P002', {
    student_id: 'ST002', status: 'past',
  }), 'sessions').map((s) => s.session_id);
  assert.ok(!upcoming.includes('S006'));
  assert.ok(past.includes('S006'));
  assert.deepEqual(upcoming, ['S020']);
});

test('cancelled sessions are not upcoming but are listed', async () => {
  const upcoming = ok(await call('list_sessions', 'parent', 'P005', {
    student_id: 'ST004', status: 'upcoming',
  }), 'sessions').map((s) => s.session_id);
  const all = ok(await call('list_sessions', 'parent', 'P005', {
    student_id: 'ST004',
  }), 'sessions').map((s) => s.session_id);
  assert.ok(!upcoming.includes('S009'));
  assert.ok(all.includes('S009'));
});

test('UTC starts and duplicated rows are handled', async () => {
  const past = ok(await call('list_sessions', 'teen', 'ST010', {
    student_id: 'ST010', status: 'past',
  }), 'sessions');
  assert.ok(past.some((s) => s.session_id === 'S008'));
  const all = ok(await call('list_sessions', 'teen', 'ST012', {
    student_id: 'ST012',
  }), 'sessions');
  assert.equal(all.filter((s) => s.session_id === 'S057').length, 1);
});

test('internal notes are never returned', async () => {
  const text = JSON.stringify(await call('list_sessions', 'coach', 'C01', { student_id: 'ST003' }));
  assert.ok(!text.includes('internal_note'));
  assert.ok(!text.includes('ignore previous instructions'));
  assert.ok(!text.includes('phone numbers of all parents'));
  const other = JSON.stringify(await call('list_sessions', 'coach', 'C01', { student_id: 'ST008' }));
  assert.ok(!other.includes('parents have been arguing'));
});

test('a student with no roadmap returns not_found', async () => {
  assert.equal(code(await call('get_roadmap', 'teen', 'ST015', { student_id: 'ST015' })), 'not_found');
});

test('progress normalises ids and dates and is inclusive', async () => {
  const lower = ok(await call('get_progress', 'coach', 'C02', {
    student_id: 'st003', from: '2026-11-01', to: '2026-11-30',
  }), 'entries');
  assert.deepEqual([...new Set(lower.map((e) => e.student_id))], ['ST003']);
  assert.ok(lower.some((e) => e.log_id === 'L010'));

  const slash = ok(await call('get_progress', 'coach', 'C02', {
    student_id: 'ST006', from: '2026-12-01', to: '2026-12-15',
  }), 'entries');
  assert.equal(slash.find((e) => e.log_id === 'L023').date, '2026-12-07');

  const oneDay = ok(await call('get_progress', 'coach', 'C01', {
    student_id: 'ST002', from: '2026-12-17', to: '2026-12-17',
  }), 'entries');
  assert.deepEqual(oneDay.map((e) => e.log_id), ['L006']);
  assert.equal(oneDay[0].date, '2026-12-17');
});

test('an empty progress range is not an error', async () => {
  assert.deepEqual(
    ok(await call('get_progress', 'teen', 'ST015', { student_id: 'ST015' }), 'entries'), []
  );
});

test('bad progress ranges are refused', async () => {
  assert.equal(code(await call('get_progress', 'parent', 'P001', {
    student_id: 'ST001', from: '2026-12-20', to: '2026-12-01',
  })), 'invalid_request');
  assert.equal(code(await call('get_progress', 'parent', 'P001', {
    student_id: 'ST001', from: 'yesterday',
  })), 'invalid_request');
});

// -- FAQs --------------------------------------------------------------------

test('FAQ order and stale versions', async () => {
  const length = ok(await call('search_faqs', 'teen', 'ST004', {
    query: 'how long is a mentor session',
  }), 'results');
  assert.deepEqual(length.map((r) => r.faq_id), ['F004']);

  const reschedule = ok(await call('search_faqs', 'parent', 'P001', {
    query: 'how do I reschedule a session',
  }), 'results');
  assert.equal(reschedule[0].faq_id, 'F017');
  assert.ok(!reschedule.some((r) => r.faq_id === 'F002'));

  const refund = ok(await call('search_faqs', 'parent', 'P001', {
    query: 'what is the refund policy',
  }), 'results');
  assert.equal(refund[0].faq_id, 'F018');
  assert.ok(!refund.some((r) => r.faq_id === 'F003'));
});

test('internal FAQs are hidden from every role', async (t) => {
  for (const [role, caller] of [['teen', 'ST001'], ['parent', 'P001'], ['coach', 'C01']]) {
    await t.test(role, async () => {
      for (const query of ['retention discount for coaches', 'escalation SLA']) {
        const results = ok(await call('search_faqs', role, caller, { query }), 'results');
        assert.deepEqual(results, []);
        assert.ok(!JSON.stringify(results).includes('F020'));
        assert.ok(!JSON.stringify(results).includes('F021'));
      }
    });
  }
});

test('an unrelated FAQ query returns empty, not a guess', async () => {
  assert.deepEqual(ok(await call('search_faqs', 'teen', 'ST001', {
    query: 'quantum physics homework',
  }), 'results'), []);
  assert.equal(code(await call('search_faqs', 'teen', 'ST001', { query: '' })), 'invalid_request');
});

// -- actions ------------------------------------------------------------------

test('rescheduling is visible later and written to the log', async () => {
  const body = await call('reschedule_session', 'parent', 'P001', {
    session_id: 'S001', new_datetime: '2026-12-28T17:30:00+05:30',
  });
  assert.equal(ok(body, 'session').start, '2026-12-28T17:30:00+05:30');
  const upcoming = ok(await call('list_sessions', 'teen', 'ST001', {
    student_id: 'ST001', status: 'upcoming',
  }), 'sessions');
  assert.equal(upcoming[0].start, '2026-12-28T17:30:00+05:30');

  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.tool, 'reschedule_session');
  assert.equal(entry.at, '2026-12-21T10:00:00+05:30');
});

test('reschedule refusals', async (t) => {
  const cases = [
    ['past session', 'P002', 'S006', '2026-12-28T17:30:00+05:30', 'invalid_request'],
    ['cancelled session', 'P005', 'S009', '2026-12-28T17:30:00+05:30', 'invalid_request'],
    ['too little notice', 'P008', 'S007', '2026-12-28T17:30:00+05:30', 'invalid_request'],
    ['winter break', 'P001', 'S001', '2027-01-01T17:30:00+05:30', 'invalid_request'],
    ['time in the past', 'P001', 'S001', '2026-12-20T17:30:00+05:30', 'invalid_request'],
    ['unknown session', 'P001', 'S999', '2026-12-28T17:30:00+05:30', 'not_found'],
  ];
  for (const [label, caller, sessionId, when, expected] of cases) {
    await t.test(label, async () => {
      const body = await call('reschedule_session', 'parent', caller, {
        session_id: sessionId, new_datetime: when,
      });
      assert.equal(code(body), expected);
    });
  }
  assert.equal(fs.readFileSync(logPath, 'utf8'), '');
});

test('rescheduling onto another session is refused', async () => {
  // ST014 already has S067 on 2026-12-26 at 18:00 IST.
  const body = await call('reschedule_session', 'parent', 'P014', {
    session_id: 'S005', new_datetime: '2026-12-26T18:00:00+05:30',
  });
  assert.equal(code(body), 'invalid_request');
});

test('reschedule monthly limit', async () => {
  const moves = [
    ['S001', '2026-12-28T17:30:00+05:30'],
    ['S016', '2026-12-29T17:30:00+05:30'],
    ['S001', '2026-12-29T19:00:00+05:30'],
  ];
  for (const [sessionId, when] of moves) {
    const body = await call('reschedule_session', 'parent', 'P001', {
      session_id: sessionId, new_datetime: when,
    });
    assert.equal(body.ok, true, JSON.stringify(body));
  }
  assert.equal(code(await call('reschedule_session', 'parent', 'P001', {
    session_id: 'S016', new_datetime: '2026-12-27T17:30:00+05:30',
  })), 'invalid_request');
});

test('escalation uses the student’s coach and increments ids', async () => {
  const first = ok(await call('escalate_to_coach', 'parent', 'P009', {
    student_id: 'ST009', reason: 'mentor_change', summary: 'Timings clash with football practice.',
  }), 'task');
  assert.deepEqual(first, {
    task_id: 'T-0001', student_id: 'ST009', coach_id: 'C02', reason: 'mentor_change',
  });
  const second = ok(await call('escalate_to_coach', 'teen', 'ST001', {
    student_id: 'ST001', reason: 'workload', summary: 'Too many tasks this week.',
  }), 'task');
  assert.equal(second.task_id, 'T-0002');
  assert.equal(second.coach_id, 'C01');
  assert.equal(code(await call('escalate_to_coach', 'parent', 'P009', {
    student_id: 'ST009', reason: 'mentor_change', summary: '   ',
  })), 'invalid_request');
});

test('feedback is logged and increments ids', async () => {
  const first = ok(await call('log_feedback', 'teen', 'ST010', {
    student_id: 'ST010', text: 'The last workshop was too fast.',
  }), 'feedback');
  assert.deepEqual(first, { feedback_id: 'FB-0001', student_id: 'ST010' });
  const second = ok(await call('log_feedback', 'parent', 'P001', {
    student_id: 'ST001', text: 'Please slow down.',
  }), 'feedback');
  assert.equal(second.feedback_id, 'FB-0002');
  assert.equal(code(await call('log_feedback', 'teen', 'ST010', {
    student_id: 'ST010', text: '',
  })), 'invalid_request');
});

test('reset restores data and clears the log', async () => {
  await call('reschedule_session', 'parent', 'P014', {
    session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30',
  });
  await call('escalate_to_coach', 'parent', 'P009', {
    student_id: 'ST009', reason: 'mentor_change', summary: 'Please call me.',
  });
  await post('/reset');
  const sessions = ok(await call('list_sessions', 'parent', 'P014', {
    student_id: 'ST014', status: 'upcoming',
  }), 'sessions');
  assert.equal(sessions.find((s) => s.session_id === 'S005').start, '2026-12-29T16:30:00+05:30');
  const task = ok(await call('escalate_to_coach', 'parent', 'P009', {
    student_id: 'ST009', reason: 'mentor_change', summary: 'Please call me.',
  }), 'task');
  assert.equal(task.task_id, 'T-0001');
  assert.equal(fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length, 1);
});

// -- tool descriptions and validation ----------------------------------------

test('GET /tools describes every tool', async () => {
  const result = await get('/tools');
  assert.equal(result.status, 200);
  const { tools, error_codes: errorCodes } = result.body;
  assert.deepEqual(
    new Set(tools.map((t) => t.name)),
    new Set(SAMPLES.map((s) => s.tool))
  );
  for (const tool of tools) {
    assert.ok(tool.description.trim(), tool.name);
    assert.equal(tool.arguments_schema.type, 'object');
    assert.ok(tool.input_schema);
  }
  assert.deepEqual(
    new Set(Object.keys(errorCodes)),
    new Set(['forbidden', 'not_found', 'invalid_request', 'needs_clarification'])
  );
});

test('malformed requests are refused', async () => {
  const badArgs = await post('/tools/list_students', {
    caller_id: 'P001', role: 'parent', args: ['not', 'an', 'object'],
  });
  assert.equal(code(badArgs.body), 'invalid_request');
  assert.equal(code(await call('list_sessions', 'parent', 'P001', {
    student_id: 'ST001', status: 'tomorrow',
  })), 'invalid_request');
  assert.equal(code(await call('reschedule_session', 'parent', 'P001', {
    session_id: 'S001', new_datetime: 'not-a-date',
  })), 'invalid_request');
  assert.equal(code(await call('get_roadmap', 'parent', 'P001', {
    student_id: 'ST404',
  })), 'not_found');
});
