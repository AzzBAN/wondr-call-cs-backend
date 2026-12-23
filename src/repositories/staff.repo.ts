import oracledb from "oracledb";
import { likeEscape } from "../database";
import { Staff, type AgentAvailability, type StaffRole, type StaffSummary } from "../entities/staff/staff.entity";
import { DuplicateStaff } from "../entities/staff/staff.errors";
import type { Page, PageParams } from "../shared/page";
import type { Query, Tx } from "./types";
import { conflict } from "../shared/app-error";

export type ListStaffParams = PageParams & { role: StaffRole | null };

/** Everything use cases can do with STAFF_USER + AGENT (one Staff entity = one STAFF_USER row + its AGENT row). */
export interface StaffRepository {
  // ---- Entity (write side): runs inside the caller's transaction `tx`
  findById(tx: Tx, id: number): Promise<Staff | null>;
  /** By login email (compared lowercased, like ck_staff_user_email). Includes inactive accounts: the caller decides. */
  findByEmail(tx: Tx, email: string): Promise<Staff | null>;
  /**
   * Longest-idle active AVAILABLE agent (`ORDER BY a.status_changed_at, u.id`). With `notRejecting`, skips agents
   * who REJECTED that call after `since` (the reject cooldown). Not locked (ORA-02014): save() checks
   * availabilityWhenLoaded.
   */
  findIdlestAvailableAgent(tx: Tx, notRejecting?: { callId: number; since: Date }): Promise<Staff | null>;
  /**
   * Ids of agents in one of `availabilities`, optionally only those that have been in it since `since` or
   * longer. For sweeps: they reload each agent in its own transaction before acting.
   */
  listAgentIds(tx: Tx, filter: { availabilities: readonly AgentAvailability[]; since?: Date }): Promise<number[]>;
  /**
   * INSERT STAFF_USER (+ AGENT, whose employee code the database generates) when id is null (throws DuplicateStaff
   * on an email clash), otherwise UPDATE both.
   * Whenever the agent's availability differs from the loaded one (and for a new agent) it also appends an
   * AGENT_STATUS_LOG row, in the same transaction. Updating AGENT is conditional on the loaded availability (409).
   */
  save(tx: Tx, staff: Staff): Promise<void>;

  // ---- Read side for screens: own pooled connection, plain summaries, no transaction
  /** Search by exact email or employee code, or part of the name; optional role filter. */
  list(params: ListStaffParams): Promise<Page<StaffSummary>>;
  findSummaryById(id: number): Promise<StaffSummary | null>;
}

// Tables STAFF_USER + AGENT (db/01-ddl.sql). Oracle returns column names in UPPERCASE.
type StaffRow = {
  ID: number;
  FULL_NAME: string;
  EMAIL: string;
  PASSWORD_HASH: string;
  ROLE: string;
  IS_ACTIVE: number;
  LAST_LOGIN_AT: Date | null;
  CREATED_AT: Date;
  UPDATED_AT: Date;
  EMPLOYEE_CODE: string | null;
  AVAILABILITY: string | null;
  STATUS_CHANGED_AT: Date | null;
  AGENT_CREATED_AT: Date | null;
};

type SummaryRow = Pick<StaffRow, "ID" | "FULL_NAME" | "EMAIL" | "ROLE" | "IS_ACTIVE" | "LAST_LOGIN_AT" | "EMPLOYEE_CODE" | "AVAILABILITY" | "STATUS_CHANGED_AT"> & {
  TOTAL?: number;
};

const SELECT_ALL = `
  SELECT u.id, u.full_name, u.email, u.password_hash, u.role, u.is_active, u.last_login_at, u.created_at, u.updated_at,
         a.employee_code, a.availability, a.status_changed_at, a.created_at AS agent_created_at
    FROM STAFF_USER u
    LEFT JOIN AGENT a ON a.user_id = u.id`;

// Never selects password_hash: summaries leave the backend.
const SUMMARY_COLUMNS = `u.id, u.full_name, u.email, u.role, u.is_active, u.last_login_at, a.employee_code, a.availability, a.status_changed_at`;

function toEntity(row: StaffRow): Staff {
  return Staff.restore({
    id: row.ID,
    fullName: row.FULL_NAME,
    email: row.EMAIL,
    passwordHash: row.PASSWORD_HASH,
    role: row.ROLE as StaffRole,
    isActive: row.IS_ACTIVE === 1,
    lastLoginAt: row.LAST_LOGIN_AT,
    createdAt: row.CREATED_AT,
    updatedAt: row.UPDATED_AT,
    agent:
      row.EMPLOYEE_CODE === null
        ? null
        : {
            employeeCode: row.EMPLOYEE_CODE,
            availability: row.AVAILABILITY as AgentAvailability,
            statusChangedAt: row.STATUS_CHANGED_AT!,
            createdAt: row.AGENT_CREATED_AT!,
          },
  });
}

const toSummary = (r: SummaryRow): StaffSummary => ({
  id: r.ID,
  fullName: r.FULL_NAME,
  email: r.EMAIL,
  role: r.ROLE as StaffRole,
  isActive: r.IS_ACTIVE === 1,
  lastLoginAt: r.LAST_LOGIN_AT,
  agent:
    r.EMPLOYEE_CODE === null
      ? null
      : { employeeCode: r.EMPLOYEE_CODE, availability: r.AVAILABILITY as AgentAvailability, statusChangedAt: r.STATUS_CHANGED_AT! },
});

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; errorNum?: unknown } | null;
  return e?.code === "ORA-00001" || e?.errorNum === 1;
}

export function makeStaffRepository({ query }: { query: Query }): StaffRepository {
  /** AGENT_STATUS_LOG: shift analytics (PRD §5.2.A), written in the same transaction as the change. */
  async function logStatus(tx: Tx, agentId: number, status: AgentAvailability, changedAt: Date): Promise<void> {
    await query(`INSERT INTO AGENT_STATUS_LOG (agent_id, status, changed_at) VALUES (:agentId, :status, :changedAt)`, { agentId, status, changedAt }, {}, tx);
  }

  const repository: StaffRepository = {
    async findById(tx, id) {
      const { rows = [] } = await query<StaffRow>(`${SELECT_ALL} WHERE u.id = :id`, { id }, {}, tx);
      return rows[0] ? toEntity(rows[0]) : null;
    },

    async findByEmail(tx, email) {
      const { rows = [] } = await query<StaffRow>(`${SELECT_ALL} WHERE u.email = :email`, { email: email.trim().toLowerCase() }, {}, tx);
      return rows[0] ? toEntity(rows[0]) : null;
    },

    async listAgentIds(tx, { availabilities, since }) {
      if (availabilities.length === 0) return [];
      const binds: Record<string, string | Date | null> = { since: since ?? null };
      const names = availabilities.map((value, i) => {
        binds[`a${i}`] = value;
        return `:a${i}`;
      });
      const { rows = [] } = await query<{ USER_ID: number }>(
        `SELECT user_id FROM AGENT
          WHERE availability IN (${names.join(", ")}) AND (:since IS NULL OR status_changed_at <= :since)
          ORDER BY status_changed_at, user_id`,
        binds,
        {},
        tx,
      );
      return rows.map((r) => r.USER_ID);
    },

    async findIdlestAvailableAgent(tx, notRejecting) {
      // CALL_EVENT is read through ix_call_event_call (call_id, event_type).
      const cooldown = notRejecting
        ? `AND NOT EXISTS (SELECT 1 FROM CALL_EVENT e
                            WHERE e.call_id = :callId AND e.event_type = 'REJECTED'
                              AND e.actor_id = u.id AND e.created_at > :since)`
        : "";
      const { rows = [] } = await query<StaffRow>(
        `${SELECT_ALL}
         WHERE u.is_active = 1 AND a.availability = 'AVAILABLE' ${cooldown}
         ORDER BY a.status_changed_at, u.id
         FETCH FIRST 1 ROW ONLY`,
        notRejecting ? { callId: notRejecting.callId, since: notRejecting.since } : {},
        {},
        tx,
      );
      return rows[0] ? toEntity(rows[0]) : null;
    },
    async save(tx, staff) {
      const s = staff.snapshot();

      if (s.id === null) {
        let id: number;
        try {
          const result = await query<{ id: number[] }>(
            `INSERT INTO STAFF_USER (full_name, email, password_hash, role, is_active, last_login_at, created_at, updated_at)
             VALUES (:fullName, :email, :passwordHash, :role, :isActive, :lastLoginAt, :createdAt, :updatedAt)
             RETURNING id INTO :id`,
            {
              fullName: s.fullName,
              email: s.email,
              passwordHash: s.passwordHash,
              role: s.role,
              isActive: s.isActive ? 1 : 0,
              lastLoginAt: s.lastLoginAt,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
            },
            {},
            tx,
          );
          id = result.outBinds!.id[0]!;
        } catch (err) {
          if (isUniqueViolation(err)) throw new DuplicateStaff(s.email);
          throw err;
        }
        if (s.agent) {
          // employee_code comes from the column DEFAULT (V10), never from the application.
          const { availability, statusChangedAt, createdAt } = s.agent;
          const inserted = await query<{ employeeCode: string[] }>(
            `INSERT INTO AGENT (user_id, availability, status_changed_at, created_at)
             VALUES (:id, :availability, :statusChangedAt, :createdAt)
             RETURNING employee_code INTO :employeeCode`,
            { id, availability, statusChangedAt, createdAt, employeeCode: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 20 } },
            {},
            tx,
          );
          await logStatus(tx, id, availability, statusChangedAt);
          staff.markSaved(id, inserted.outBinds!.employeeCode[0]!);
          return;
        }
        staff.markSaved(id);
        return;
      }

      // role never changes (see Staff), so it is not updated.
      try {
        await query(
          `UPDATE STAFF_USER
              SET full_name = :fullName, email = :email, password_hash = :passwordHash, is_active = :isActive,
                  last_login_at = :lastLoginAt, updated_at = :updatedAt
            WHERE id = :id`,
          {
            fullName: s.fullName,
            email: s.email,
            passwordHash: s.passwordHash,
            isActive: s.isActive ? 1 : 0,
            lastLoginAt: s.lastLoginAt,
            updatedAt: s.updatedAt,
            id: s.id,
          },
          {},
          tx,
        );
      } catch (err) {
        if (isUniqueViolation(err)) throw new DuplicateStaff(s.email);
        throw err;
      }
      if (s.agent) {
        const result = await query(
          `UPDATE AGENT
            SET availability = :availability,
                status_changed_at = :statusChangedAt
          WHERE user_id = :id
            AND availability = :availabilityWhenLoaded`,
          { availability: s.agent.availability, statusChangedAt: s.agent.statusChangedAt, id: s.id, availabilityWhenLoaded: staff.availabilityWhenLoaded },
          {},
          tx,
        );
        if (result.rowsAffected === 0) {
          throw conflict("Agent availability was changed by another request; reload and try again");
        }
        if (s.agent.availability !== staff.availabilityWhenLoaded) {
          await logStatus(tx, s.id, s.agent.availability, s.agent.statusChangedAt);
        }
      }
      staff.markSaved(s.id);
    },

    async list({ q, role, page, pageSize }) {
      const { rows = [] } = await query<SummaryRow>(
        `SELECT ${SUMMARY_COLUMNS}, COUNT(*) OVER () AS total
           FROM STAFF_USER u
           LEFT JOIN AGENT a ON a.user_id = u.id
          WHERE (:role IS NULL OR u.role = :role)
            AND (:search IS NULL
                 OR u.email = LOWER(:exact)
                 OR a.employee_code = :exact
                 OR UPPER(u.full_name) LIKE '%' || UPPER(:pattern) || '%' ESCAPE '\\')
          ORDER BY u.full_name, u.id
         OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY`,
        {
          role,
          search: q,
          exact: q,
          pattern: q === null ? null : likeEscape(q),
          offset: (page - 1) * pageSize,
          pageSize,
        },
      );
      return { items: rows.map(toSummary), page, pageSize, total: rows[0]?.TOTAL ?? 0 };
    },

    async findSummaryById(id) {
      const { rows = [] } = await query<SummaryRow>(`SELECT ${SUMMARY_COLUMNS} FROM STAFF_USER u LEFT JOIN AGENT a ON a.user_id = u.id WHERE u.id = :id`, { id });
      return rows[0] ? toSummary(rows[0]) : null;
    },
  };
  return Object.freeze(repository);
}
