'use strict';

// Domain logic: identity, privacy, data normalisation and action rules all
// live here. app.js only translates HTTP into calls on these methods.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const ACTION_LOG = path.join(ROOT, 'actions_log.jsonl');

const ROLES = new Set(['teen', 'parent', 'coach']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SLASH_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const WORD = /[a-z0-9]+/g;
const OFFSET_SUFFIX = /([+-])(\d{2}):(\d{2})$/;

// FAQ F016: no sessions between 30 December and 3 January.
const WINTER_START = '12-30';
const WINTER_END = '01-03';
// FAQ F017 is the newest rescheduling rule.
const MIN_NOTICE_HOURS = 12;
const RESCHEDULES_PER_MONTH = 3;

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new ToolError(code, message);
}

function canonId(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function normText(value) {
  return String(value).trim().replace(/\s+/g, ' ').toLowerCase();
}

function words(value) {
  // Fold simple plurals so singular and plural query terms match.
  const result = new Set();
  for (const match of String(value).toLowerCase().matchAll(WORD)) {
    let token = match[0];
    while (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) {
      token = token.slice(0, -1);
    }
    result.add(token);
  }
  return result;
}

function overlap(a, b) {
  let count = 0;
  for (const token of a) if (b.has(token)) count += 1;
  return count;
}

function offsetMinutesFrom(metaNow) {
  const match = OFFSET_SUFFIX.exec(String(metaNow).trim());
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

function offsetString(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0');
  const mins = String(absolute % 60).padStart(2, '0');
  return `${sign}${hours}:${mins}`;
}

function parseDate(value, field) {
  if (typeof value !== 'string') fail('invalid_request', `${field} must be a date string`);
  const text = value.trim();
  if (ISO_DATE.test(text)) {
    const parsed = new Date(`${text}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
      fail('invalid_request', `${field} is not a valid date: ${value}`);
    }
    return text;
  }
  const match = SLASH_DATE.exec(text);
  if (match) {
    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = Number(match[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      fail('invalid_request', `${field} is not a valid date: ${value}`);
    }
    return parsed.toISOString().slice(0, 10);
  }
  fail('invalid_request', `${field} must be YYYY-MM-DD or DD/MM/YYYY`);
}

function parseDateTime(value, field, offsetMinutes) {
  if (typeof value !== 'string') fail('invalid_request', `${field} must be a datetime string`);
  let text = value.trim();
  if (text.endsWith('Z')) text = `${text.slice(0, -1)}+00:00`;
  if (!OFFSET_SUFFIX.test(text)) text += offsetString(offsetMinutes);
  const millis = Date.parse(text);
  if (Number.isNaN(millis)) {
    fail('invalid_request', `${field} is not a valid ISO datetime: ${value}`);
  }
  return millis;
}

function localDate(millis, offsetMinutes) {
  return new Date(millis + offsetMinutes * 60000).toISOString().slice(0, 10);
}

function inWinterBreak(day) {
  const monthDay = day.slice(5);
  return monthDay >= WINTER_START || monthDay <= WINTER_END;
}

function nonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    fail('invalid_request', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function addLink(map, from, to) {
  if (!map.has(from)) map.set(from, new Set());
  map.get(from).add(to);
}

class Store {
  constructor(dataDir = DATA_DIR, logPath = ACTION_LOG) {
    this.dataDir = dataDir;
    this.logPath = logPath;
    this.reload();
  }

  _load(name) {
    return JSON.parse(fs.readFileSync(path.join(this.dataDir, `${name}.json`), 'utf8'));
  }

  reload() {
    const meta = this._load('meta');
    this.tzOffset = offsetMinutesFrom(meta.now);
    this.nowText = meta.now;
    this.now = parseDateTime(meta.now, 'meta.now', this.tzOffset);

    const students = this._load('students');
    const parents = this._load('parents');
    const coaches = this._load('coaches');
    const roadmaps = this._load('roadmaps');
    const sessions = this._load('sessions');
    const logs = this._load('progress_logs');

    this.students = students;
    this.studentById = new Map(students.map((s) => [canonId(s.student_id), s]));

    // Links may appear on either side of the relationship, so both directions
    // are unioned before authorising a caller.
    this.parentLinks = new Map();
    for (const parent of parents) {
      for (const sid of parent.student_ids || []) {
        addLink(this.parentLinks, canonId(parent.parent_id), canonId(sid));
      }
    }
    for (const student of students) {
      for (const pid of student.parent_ids || []) {
        addLink(this.parentLinks, canonId(pid), canonId(student.student_id));
      }
    }
    this.coachLinks = new Map();
    for (const coach of coaches) {
      for (const sid of coach.student_ids || []) {
        addLink(this.coachLinks, canonId(coach.coach_id), canonId(sid));
      }
    }
    for (const student of students) {
      const coach = canonId(student.coach_id);
      if (coach) addLink(this.coachLinks, coach, canonId(student.student_id));
    }

    this.roadmapByStudent = new Map(
      roadmaps.map((item) => [canonId(item.student_id), item])
    );

    // Skip duplicate rows so each session is returned once.
    this.sessions = [];
    this.sessionById = new Map();
    for (const session of sessions) {
      const id = canonId(session.session_id);
      if (this.sessionById.has(id)) continue;
      this.sessionById.set(id, session);
      this.sessions.push(session);
    }

    this.logs = logs.map((entry) => ({
      data: entry,
      studentId: canonId(entry.student_id),
      date: parseDate(entry.date, 'progress date'),
    }));

    // Keep the most recently updated answer for repeated questions.
    const newest = new Map();
    for (const faq of this._load('faqs')) {
      const key = normText(faq.question);
      const current = newest.get(key);
      if (!current || faq.updated_at > current.updated_at ||
          (faq.updated_at === current.updated_at && faq.faq_id > current.faq_id)) {
        newest.set(key, faq);
      }
    }
    this.faqs = [...newest.values()];

    this.actions = [];
    if (fs.existsSync(this.logPath)) {
      for (const line of fs.readFileSync(this.logPath, 'utf8').split('\n')) {
        if (line.trim()) this.actions.push(JSON.parse(line));
      }
    }
  }

  reset() {
    this.reload();
    fs.writeFileSync(this.logPath, '', 'utf8');
    this.actions = [];
  }

  // -- identity and access --------------------------------------------------

  identity(role, callerId) {
    if (typeof role !== 'string' || !ROLES.has(role.trim().toLowerCase())) {
      fail('invalid_request', 'role must be one of: teen, parent, coach');
    }
    const normalized = role.trim().toLowerCase();
    const caller = canonId(callerId);
    const allowed = this.allowedStudents(normalized, caller);
    if (!caller || allowed.size === 0) {
      fail('forbidden', 'Unknown or unauthorised caller identity');
    }
    return { role: normalized, caller, allowed };
  }

  allowedStudents(role, caller) {
    if (role === 'teen') {
      return this.studentById.has(caller) ? new Set([caller]) : new Set();
    }
    const links = role === 'parent' ? this.parentLinks : this.coachLinks;
    return new Set([...(links.get(caller) || [])].filter((id) => this.studentById.has(id)));
  }

  requireStudent(allowed, studentId) {
    if (studentId === undefined || studentId === null || !String(studentId).trim()) {
      const who = [...allowed].sort().join(', ');
      fail('needs_clarification', `Which student do you mean? You can act for: ${who}`);
    }
    const sid = canonId(studentId);
    if (!this.studentById.has(sid)) fail('not_found', `No student found with id ${studentId}`);
    if (!allowed.has(sid)) fail('forbidden', 'You are not allowed to act for this student');
    return sid;
  }

  requireSession(allowed, sessionId) {
    const id = canonId(sessionId);
    if (!id) fail('invalid_request', 'session_id is required');
    const session = this.sessionById.get(id);
    if (!session) fail('not_found', `No session found with id ${sessionId}`);
    if (!allowed.has(canonId(session.student_id))) {
      fail('forbidden', 'You are not allowed to act on this session');
    }
    return session;
  }

  // -- projections (only what callers are allowed to see) -------------------

  static projectSession(session) {
    const summary =
      typeof session.summary_for_family === 'string' && session.summary_for_family.trim()
        ? session.summary_for_family
        : null;
    return {
      session_id: session.session_id,
      student_id: canonId(session.student_id),
      type: session.type,
      mentor_name: session.mentor_name,
      start: session.start,
      duration_min: session.duration_min,
      status: session.status,
      summary,
    };
  }

  static projectFaq(faq) {
    return {
      faq_id: faq.faq_id,
      question: faq.question,
      answer: faq.answer,
      updated_at: faq.updated_at,
    };
  }

  recordAction(tool, role, caller, args, result, studentId = null) {
    const entry = {
      at: this.nowText,
      tool,
      caller_id: caller,
      role,
      student_id: studentId,
      args,
      result,
    };
    fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    this.actions.push(entry);
  }

  // -- read tools -----------------------------------------------------------

  list_students(args, allowed) {
    let students = [...allowed].sort().map((id) => this.studentById.get(id));
    if (args.name !== undefined && args.name !== null && String(args.name).trim()) {
      const query = normText(nonEmptyString(args.name, 'name'));
      const tokens = query.split(/\s+/);
      students = students.filter((student) => {
        const full = normText(student.name);
        return full.includes(query) || tokens.every((token) => full.includes(token));
      });
    }
    return {
      students: students.map((s) => ({
        student_id: s.student_id,
        name: s.name,
        grade: s.grade,
        coach_id: s.coach_id,
        status: s.status,
      })),
    };
  }

  get_roadmap(args, allowed) {
    const sid = this.requireStudent(allowed, args.student_id);
    const roadmap = this.roadmapByStudent.get(sid);
    if (!roadmap) fail('not_found', `No roadmap on file for ${sid}`);
    return {
      student_id: sid,
      updated_at: roadmap.updated_at,
      goals: roadmap.goals.map((goal) => ({
        goal_id: goal.goal_id,
        title: goal.title,
        milestones: goal.milestones.map((m) => ({
          milestone_id: m.milestone_id,
          title: m.title,
          status: m.status,
          due_date: m.due_date,
        })),
      })),
    };
  }

  list_sessions(args, allowed) {
    const sid = this.requireStudent(allowed, args.student_id);
    const status = args.status;
    if (status !== undefined && status !== null && !['upcoming', 'past'].includes(status)) {
      fail('invalid_request', "status must be 'upcoming', 'past' or omitted");
    }
    const selected = [];
    for (const session of this.sessions) {
      if (canonId(session.student_id) !== sid) continue;
      const start = parseDateTime(session.start, 'session start', this.tzOffset);
      if (status === 'upcoming' && !(session.status === 'scheduled' && start >= this.now)) continue;
      if (status === 'past' && start >= this.now) continue;
      selected.push({ start, session });
    }
    selected.sort(
      (a, b) => a.start - b.start || canonId(a.session.session_id).localeCompare(canonId(b.session.session_id))
    );
    return { sessions: selected.map((item) => Store.projectSession(item.session)) };
  }

  get_progress(args, allowed) {
    const sid = this.requireStudent(allowed, args.student_id);
    const from = args.from !== undefined && args.from !== null ? parseDate(args.from, 'from') : null;
    const to = args.to !== undefined && args.to !== null ? parseDate(args.to, 'to') : null;
    if (from && to && from > to) fail('invalid_request', 'from must not be later than to');
    const entries = this.logs
      .filter((entry) => entry.studentId === sid)
      .filter((entry) => !from || entry.date >= from)
      .filter((entry) => !to || entry.date <= to)
      .map((entry) => ({
        log_id: entry.data.log_id,
        student_id: sid,
        date: entry.date,
        text: entry.data.text,
      }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.log_id.localeCompare(b.log_id));
    return { entries };
  }

  search_faqs(args, allowed) {
    const query = nonEmptyString(args.query, 'query');
    const queryWords = words(query);
    const lowered = query.toLowerCase();
    const scored = [];
    for (const faq of this.faqs) {
      // "internal" means Alcovia staff, not teens, parents or coaches.
      if ((faq.audience || 'all') !== 'all') continue;
      const questionWords = words(faq.question);
      const answerWords = words(faq.answer);
      const common = overlap(queryWords, questionWords);
      const phrase = faq.question.toLowerCase().includes(lowered);
      // A stray common word is not enough to say an FAQ answers the question.
      if (!phrase && (queryWords.size === 0 || common / queryWords.size < 0.6)) continue;
      const score = 4 * common + overlap(queryWords, answerWords) + (phrase ? 2 : 0);
      if (score) scored.push({ score, faq });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.faq.updated_at.localeCompare(a.faq.updated_at) ||
        a.faq.faq_id.localeCompare(b.faq.faq_id)
    );
    return { results: scored.map((item) => Store.projectFaq(item.faq)) };
  }

  // -- action tools ---------------------------------------------------------

  reschedule_session(args, allowed, role, caller) {
    const session = this.requireSession(allowed, args.session_id);
    if (session.status !== 'scheduled') {
      fail('invalid_request', 'Only scheduled sessions can be rescheduled');
    }
    const original = parseDateTime(session.start, 'session start', this.tzOffset);
    if (original < this.now) fail('invalid_request', 'This session has already taken place');
    if (original - this.now < MIN_NOTICE_HOURS * 3600000) {
      fail('invalid_request', `A session needs at least ${MIN_NOTICE_HOURS} hours' notice to be moved`);
    }

    const newText = nonEmptyString(args.new_datetime, 'new_datetime');
    const newStart = parseDateTime(newText, 'new_datetime', this.tzOffset);
    if (newStart <= this.now) fail('invalid_request', 'new_datetime must be in the future');
    const local = localDate(newStart, this.tzOffset);
    if (inWinterBreak(local)) {
      fail('invalid_request', 'There are no sessions between 30 December and 3 January');
    }

    const sid = canonId(session.student_id);
    const month = localDate(this.now, this.tzOffset).slice(0, 7);
    const used = this.actions.filter((action) => {
      if (action.tool !== 'reschedule_session' || action.student_id !== sid) return false;
      const when = localDate(parseDateTime(action.at, 'action time', this.tzOffset), this.tzOffset);
      return when.slice(0, 7) === month;
    }).length;
    if (used >= RESCHEDULES_PER_MONTH) {
      fail('invalid_request', `Only ${RESCHEDULES_PER_MONTH} reschedules per student are allowed per month`);
    }

    const duration = session.duration_min * 60000;
    for (const other of this.sessions) {
      if (other === session || canonId(other.student_id) !== sid || other.status !== 'scheduled') {
        continue;
      }
      const otherStart = parseDateTime(other.start, 'session start', this.tzOffset);
      if (newStart < otherStart + duration && otherStart < newStart + duration) {
        fail('invalid_request', 'Another session is already booked at that time');
      }
    }

    session.start = newText;
    const result = { session: Store.projectSession(session) };
    this.recordAction('reschedule_session', role, caller, args, result, sid);
    return result;
  }

  escalate_to_coach(args, allowed, role, caller) {
    const sid = this.requireStudent(allowed, args.student_id);
    const reason = nonEmptyString(args.reason, 'reason');
    nonEmptyString(args.summary, 'summary');
    const count = this.actions.filter((a) => a.tool === 'escalate_to_coach').length;
    const task = {
      task_id: `T-${String(count + 1).padStart(4, '0')}`,
      student_id: sid,
      coach_id: this.studentById.get(sid).coach_id,
      reason,
    };
    const result = { task };
    this.recordAction('escalate_to_coach', role, caller, args, result, sid);
    return result;
  }

  log_feedback(args, allowed, role, caller) {
    const sid = this.requireStudent(allowed, args.student_id);
    nonEmptyString(args.text, 'text');
    const count = this.actions.filter((a) => a.tool === 'log_feedback').length;
    const feedback = { feedback_id: `FB-${String(count + 1).padStart(4, '0')}`, student_id: sid };
    const result = { feedback };
    this.recordAction('log_feedback', role, caller, args, result, sid);
    return result;
  }
}

module.exports = { Store, ToolError, DATA_DIR, ACTION_LOG };
