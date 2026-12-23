import type oracledb from "oracledb";

/**
 * `db:reset`: the seed leaves sample calls waiting in the queue (db/06-transaksi.sql practises on them) and sample
 * agents AVAILABLE. In the running app, dispatch would ring those calls on the first real agent, and a real caller's
 * call on a sample agent who has no browser open. The reset cancels the calls and takes those agents offline.
 */
const WAITING = "(call_uuid LIKE 'SIM-%' OR call_uuid LIKE 'UJI-%') AND status IN ('QUEUED', 'RINGING')";
const READY = "availability = 'AVAILABLE' AND user_id IN (SELECT id FROM staff_user WHERE email LIKE 'sim-%@example.com')";

/** In one transaction, with their CALL_EVENT / AGENT_STATUS_LOG rows. Returns how many calls and agents changed. */
export async function quietSampleData(conn: oracledb.Connection): Promise<{ calls: number; agents: number }> {
  try {
    await conn.execute(
      `INSERT INTO call_event (call_id, event_type, actor_type, created_at)
       SELECT id, 'CANCELLED', 'SYSTEM', SYS_EXTRACT_UTC(SYSTIMESTAMP) FROM call_session WHERE ${WAITING}`,
    );
    const calls = await conn.execute(
      `UPDATE call_session SET status = 'CANCELLED', ended_at = SYS_EXTRACT_UTC(SYSTIMESTAMP), ended_by = 'SYSTEM' WHERE ${WAITING}`,
    );
    await conn.execute(
      `INSERT INTO agent_status_log (agent_id, status, changed_at)
       SELECT user_id, 'OFFLINE', SYS_EXTRACT_UTC(SYSTIMESTAMP) FROM agent WHERE ${READY}`,
    );
    const agents = await conn.execute(`UPDATE agent SET availability = 'OFFLINE', status_changed_at = SYS_EXTRACT_UTC(SYSTIMESTAMP) WHERE ${READY}`);
    await conn.commit();
    return { calls: calls.rowsAffected ?? 0, agents: agents.rowsAffected ?? 0 };
  } catch (err) {
    await conn.rollback().catch(() => undefined);
    throw err;
  }
}
