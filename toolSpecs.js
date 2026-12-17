'use strict';

// Descriptions served by GET /tools. Written for a model deciding what to call.

const ID = { type: 'string', description: 'ID as shown by list_students (e.g. ST012).' };
const DATE = { type: 'string', description: 'Calendar date in YYYY-MM-DD, inclusive.' };

const TOOLS = [
  {
    name: 'list_students',
    description:
      'List only the students the logged-in caller is allowed to act for: a teen sees just ' +
      'themselves, a parent their own children, a coach their assigned students. Use this first ' +
      "when the caller hasn't named a student. Pass 'name' to narrow the list by part of a " +
      "student's name (matching ignores case and extra spaces). Never use this to look up " +
      "somebody else's child. Returns student_id, name, grade, coach_id and status; no contact details.",
    arguments_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Optional partial name to filter by.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_roadmap',
    description:
      "Get a student's personal roadmap: goals, their milestones, each milestone's status and " +
      "due date, and updated_at. Use for questions like \"what's left on the roadmap?\" or " +
      '"which milestones are done?". student_id is required; if the caller can act for several ' +
      'students and none was named, ask which one they mean. Returns not_found if no roadmap is on file.',
    arguments_schema: {
      type: 'object',
      properties: { student_id: ID },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_sessions',
    description:
      "List one student's sessions in start-time order. Use status='upcoming' for 'when is my " +
      "next session?' and status='past' for 'how did the last session go?'; omit status for all " +
      "sessions. 'upcoming' means still scheduled and not yet started: a scheduled row whose " +
      "time has passed is not upcoming, and a cancelled row is not upcoming. Only family-safe " +
      'summaries are returned; internal mentor notes are never returned to any caller.',
    arguments_schema: {
      type: 'object',
      properties: {
        student_id: ID,
        status: {
          type: 'string',
          enum: ['upcoming', 'past'],
          description: 'Optional. Omit for all sessions.',
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_progress',
    description:
      "Get dated progress entries for one student, earliest first. 'from' and 'to' are optional " +
      "and inclusive; omit both for the full history. Use for 'how is Aarav doing?' or 'what " +
      'happened in November?\'. Returns an empty entries list when nothing is logged in the ' +
      'range. Lower-case IDs and DD/MM/YYYY dates in the source data are normalised.',
    arguments_schema: {
      type: 'object',
      properties: { student_id: ID, from: DATE, to: DATE },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_faqs',
    description:
      "Search programme FAQs by a natural-language question, e.g. 'how long is a mentor " +
      "session?'. Results are ordered by relevance, with the most recently updated answer " +
      'first when answers tie; older versions of the same question are left out. Internal ' +
      'staff FAQs (discounts, escalation SLAs) are never returned to teens, parents or coaches. ' +
      'An unrelated question returns an empty results list rather than a guess. No student_id is needed.',
    arguments_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: "The question in the caller's words." },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'reschedule_session',
    description:
      "Move one still-upcoming session to a new time. This changes the family's week, so it is " +
      'refused for cancelled or already-started sessions, with less than 12 hours\' notice, ' +
      'during the 30 December to 3 January break, at a time that clashes with another session, ' +
      'or after 3 reschedules for that student this month. The new time must be a future ISO ' +
      'datetime with a timezone offset (for example 2026-12-28T17:30:00+05:30). The change is ' +
      'visible to later list_sessions calls and is written to the action log.',
    arguments_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'ID from list_sessions.' },
        new_datetime: { type: 'string', description: 'Future ISO datetime with timezone offset.' },
      },
      required: ['session_id', 'new_datetime'],
      additionalProperties: false,
    },
  },
  {
    name: 'escalate_to_coach',
    description:
      "Create a task for the student's assigned coach. Use when the caller asks for a coach to " +
      'get involved, for example a mentor change, a concern or a schedule problem. Give a short ' +
      "machine-friendly 'reason' and a 'summary' of what the caller said. Nothing is sent to " +
      'the coach by this tool: it records the task and writes it to the action log. Returns ' +
      'task_id, student_id, coach_id and reason.',
    arguments_schema: {
      type: 'object',
      properties: {
        student_id: ID,
        reason: { type: 'string', description: 'Short label, e.g. mentor_change.' },
        summary: { type: 'string', description: 'What the caller asked for.' },
      },
      required: ['student_id', 'reason', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'log_feedback',
    description:
      "Record feedback or a complaint about a student's programme in the action log. Use when " +
      "a caller says something like 'the workshop was too fast' or reports a problem. Nothing " +
      'is sent anywhere. Returns feedback_id and student_id. Requires non-empty \'text\' and a ' +
      'student_id the caller can act for.',
    arguments_schema: {
      type: 'object',
      properties: {
        student_id: ID,
        text: { type: 'string', description: "The feedback in the caller's words." },
      },
      required: ['student_id', 'text'],
      additionalProperties: false,
    },
  },
];

// Alias for callers that look for the common input-schema field name.
for (const tool of TOOLS) tool.input_schema = structuredClone(tool.arguments_schema);

const ERROR_CODES = {
  forbidden: 'The caller’s role or identity is not allowed to see or change this.',
  not_found: 'No such student, session or roadmap exists in the data.',
  invalid_request: 'An argument is missing or malformed, or the action breaks a policy.',
  needs_clarification: 'Ask the caller which student they mean before calling again.',
};

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

module.exports = { TOOLS, TOOL_NAMES, ERROR_CODES };
