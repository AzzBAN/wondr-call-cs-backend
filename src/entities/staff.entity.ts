import { InvalidStaffInput } from "./staff.errors";

// Values must match the CHECK constraints in db/01-ddl.sql exactly.

export const STAFF_ROLES = ["AGENT", "ADMIN"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const AGENT_AVAILABILITIES = ["OFFLINE", "AVAILABLE", "BUSY", "AWAY"] as const;
export type AgentAvailability = (typeof AGENT_AVAILABILITIES)[number];

/** The AGENT row: only staff with role AGENT have one (spec rule #10). */
export type AgentProfile = {
  employeeCode: string;
  availability: AgentAvailability;
  /** Used by dispatch to pick the agent idle the longest. */
  statusChangedAt: Date;
  createdAt: Date;
};

/** Full state of one STAFF_USER row plus its AGENT row (camelCase). */
export type StaffState = {
  id: number | null; // null until first saved
  fullName: string;
  email: string;
  /** BCrypt hash (spec §5). Never leaves the backend. */
  passwordHash: string;
  role: StaffRole;
  isActive: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  agent: AgentProfile | null;
};

export type RegisterStaffInput = {
  fullName: string;
  email: string;
  passwordHash: string;
  role: StaffRole;
  /** Required for AGENT, must be absent for ADMIN. */
  employeeCode?: string | null;
  now: Date;
};

/**
 * A bank staff account (STAFF_USER) with its agent profile (AGENT, 1:0..1).
 * The role never changes after registration: an AGENT row is referenced by calls, so it cannot be removed.
 */
export class Staff {
  private constructor(private state: StaffState) {}

  /** New account. Agents start OFFLINE. */
  static register(input: RegisterStaffInput): Staff {
    const employeeCode = optionalText(input.employeeCode, 20, "employeeCode");
    if (input.role === "AGENT" && employeeCode === null) throw new InvalidStaffInput("employeeCode is required for an AGENT");
    if (input.role === "ADMIN" && employeeCode !== null) throw new InvalidStaffInput("An ADMIN has no employeeCode");

    return new Staff({
      id: null,
      fullName: requiredText(input.fullName, 100, "fullName"),
      email: normalizeEmail(input.email),
      passwordHash: requiredText(input.passwordHash, 100, "passwordHash"),
      role: input.role,
      isActive: true,
      lastLoginAt: null,
      createdAt: input.now,
      updatedAt: input.now,
      agent:
        employeeCode === null
          ? null
          : { employeeCode, availability: "OFFLINE", statusChangedAt: input.now, createdAt: input.now },
    });
  }

  /** Rebuilds a stored account. Only the repository should call this. */
  static restore(state: StaffState): Staff {
    return new Staff({ ...state, agent: state.agent && { ...state.agent } });
  }

  get id(): number | null {
    return this.state.id;
  }
  get email(): string {
    return this.state.email;
  }
  get role(): StaffRole {
    return this.state.role;
  }

  /** Copy of the full state, for the repository and mappers. */
  snapshot(): Readonly<StaffState> {
    return { ...this.state, agent: this.state.agent && { ...this.state.agent } };
  }

  /** The repository calls this after INSERT. */
  markSaved(id: number): void {
    this.state.id = id;
  }
}

/** Plain read shape (what repository read queries and use cases return, never the entity). No password hash. */
export type StaffSummary = {
  id: number;
  fullName: string;
  email: string;
  role: StaffRole;
  isActive: boolean;
  lastLoginAt: Date | null;
  agent: { employeeCode: string; availability: AgentAvailability } | null;
};

export function toStaffSummary(staff: Staff): StaffSummary {
  const s = staff.snapshot();
  return {
    id: s.id!,
    fullName: s.fullName,
    email: s.email,
    role: s.role,
    isActive: s.isActive,
    lastLoginAt: s.lastLoginAt,
    agent: s.agent && { employeeCode: s.agent.employeeCode, availability: s.agent.availability },
  };
}

/** STAFF_USER.email: trimmed, lowercase (ck_staff_user_email), at most 150 characters. */
function normalizeEmail(value: string): string {
  const v = requiredText(value, 150, "email").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(v)) throw new InvalidStaffInput("email is invalid");
  return v;
}

function requiredText(value: string, max: number, field: string): string {
  const v = value.trim();
  if (v.length === 0) throw new InvalidStaffInput(`${field} is required`);
  if (v.length > max) throw new InvalidStaffInput(`${field} must be at most ${max} characters`);
  return v;
}

function optionalText(value: string | null | undefined, max: number, field: string): string | null {
  if (value == null || value.trim() === "") return null;
  return requiredText(value, max, field);
}
