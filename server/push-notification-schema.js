const db = require('./db');

// Both schema initialization paths support every event that the push worker handles.
// The actual PostgreSQL 17 normalized definition is compared, not just its name.
const EVENT_TYPES = Object.freeze(['check_created', 'check_answered', 'check_rerouted', 'check_reminder']);
const definitionFor = types => "CHECK ((event_type = ANY (ARRAY[" + types.map(type => "'" + type + "'::text").join(', ') + "])))";
const EXPECTED = definitionFor(EVENT_TYPES);
const KNOWN_DEFINITIONS = new Set([definitionFor(EVENT_TYPES.slice(0, 2)), definitionFor(EVENT_TYPES.slice(0, 3)), EXPECTED]);
const EVENT_SQL = EVENT_TYPES.map(type => "'" + type + "'").join(', ');

async function ensurePushNotificationEventConstraint() {
  // Fast path: do not drop/recreate the existing already-correct constraint at startup.
  // On actual legacy schemas, serialize DDL and check again under the lock.
  const current = await db.query(
    `SELECT oid, contype, convalidated, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conrelid = 'public.push_notifications'::regclass
        AND conname = 'push_notifications_event_type_check'`
  );
  if (current.rows[0]?.contype === 'c' && current.rows[0].convalidated && current.rows[0].definition === EXPECTED) return;

  await db.withTransaction(async client => {
    await client.query('LOCK TABLE public.push_notifications IN ACCESS EXCLUSIVE MODE');
    const locked = await client.query(
      `SELECT contype, convalidated, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE conrelid = 'public.push_notifications'::regclass
          AND conname = 'push_notifications_event_type_check'`
    );
    const existing = locked.rows[0];
    if (existing?.contype === 'c' && existing.convalidated && existing.definition === EXPECTED) return;
    if (existing && (existing.contype !== 'c' || !KNOWN_DEFINITIONS.has(existing.definition))) {
      // Do not guess the meaning of an unrecognized (possibly newer) constraint.
      throw new Error('ZWEICHECK_PUSH_CONSTRAINT_REVIEW_REQUIRED');
    }
    await client.query('ALTER TABLE public.push_notifications DROP CONSTRAINT IF EXISTS push_notifications_event_type_check');
    // Known legacy events are widened, never removed. Unexpected data must fail closed;
    // a failed ADD rolls back the DROP and leaves every existing row untouched.
    await client.query(`ALTER TABLE public.push_notifications ADD CONSTRAINT push_notifications_event_type_check CHECK (event_type IN (${EVENT_SQL}))`);
  });
}

module.exports = { EVENT_TYPES, ensurePushNotificationEventConstraint };
