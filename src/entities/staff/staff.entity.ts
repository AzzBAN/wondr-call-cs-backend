import { InvalidStaffInput, InvalidStaffState, NotAnAgent } from "./staff.errors";

// Values must match the CHECK constraints in db/01-ddl.sql exactly.

export const STAFF_ROLES = ["AGENT", "SUPERVISOR", "ADMIN"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const AGENT_AVAILABILITIES = ["OFFLINE", "AVAILABLE", "BUSY", "WRAP_UP", "AWAY"] as const;
export type AgentAvailability = (typeof AGENT_AVAILABILITIES)[number];

/** What an agent may pick for themselves. BUSY and WRAP_UP are set by the system (calls). */
export const MANUAL_AGENT_AVAILABILITIES = ["OFFLINE", "AVAILABLE", "AWAY"] as const;
export type ManualAgentAvailability = (typeof MANUAL_AGENT_AVAILABILITIES)[number];

/**
 * Why a call let go of its agent; decides where the agent goes next (PRD §5.2.A):
 * - CONVERSATION_OVER (ENDED, FAILED): WRAP_UP, a short buffer for notes and a ticket.
 * - RING_ENDED (declined, or the caller/supervisor cancelled while ringing): AVAILABLE, the agent did nothing wrong.
 * - RING_TIMEOUT: AWAY, so an unattended browser cannot trap callers in a ring loop.
 * An inactive account, or an agent whose browser is gone, always goes OFFLINE.
 */
export type CallRelease = "CONVERSATION_OVER" | "RING_ENDED" | "RING_TIMEOUT";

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
  /** Required for AGENT, must be absent for SUPERVISOR and ADMIN. */
  employeeCode?: string | null;
  now: Date;
};

export type UpdateStaffProfileInput = {
  fullName?: string;
  email?: string;
  passwordHash?: string;
  employeeCode?: string;
  isActive?: boolean;
  now: Date;
};

/**
 * A bank staff account (STAFF_USER) with its agent profile (AGENT, 1:0..1).
 * The role never changes after registration: an AGENT row is referenced by calls, so it cannot be removed.
 */
export class Staff {
  private constructor(
    private state: StaffState,
    private loadedAvailability: AgentAvailability | null,
  ) {}

  /** New account. Agents start OFFLINE. */
  static register(input: RegisterStaffInput): Staff {
    const employeeCode = optionalText(input.employeeCode, 20, "employeeCode");
    if (input.role === "AGENT" && employeeCode === null) throw new InvalidStaffInput("employeeCode is required for an AGENT");
    if (input.role !== "AGENT" && employeeCode !== null) throw new InvalidStaffInput(`The ${input.role} role has no employeeCode`);

    return new Staff(
      {
        id: null,
        fullName: requiredText(input.fullName, 100, "fullName"),
        email: normalizeEmail(input.email),
        passwordHash: requiredText(input.passwordHash, 100, "passwordHash"),
        role: input.role,
        isActive: true,
        lastLoginAt: null,
        createdAt: input.now,
        updatedAt: input.now,
        agent: employeeCode === null ? null : { employeeCode, availability: "OFFLINE", statusChangedAt: input.now, createdAt: input.now },
      },
      employeeCode === null ? null : "OFFLINE",
    );
  }

  /** Rebuilds a stored account. Only the repository should call this. */
  static restore(state: StaffState): Staff {
    return new Staff({ ...state, agent: state.agent && { ...state.agent } }, state.agent?.availability ?? null);
  }

  get id(): number | null {
    return this.state.id;
  }
  get email(): string {
    return this.state.email;
  }
  get isActive(): boolean {
    return this.state.isActive;
  }
  get availability(): AgentAvailability | null {
    return this.state.agent?.availability ?? null;
  }
  get role(): StaffRole {
    return this.state.role;
  }

  get availabilityWhenLoaded(): AgentAvailability | null {
    return this.loadedAvailability;
  }

  /** Copy of the full state, for the repository and mappers. */
  snapshot(): Readonly<StaffState> {
    return { ...this.state, agent: this.state.agent && { ...this.state.agent } };
  }

  /** The repository calls this after INSERT. */
  markSaved(id: number): void {
    this.state.id = id;
    this.loadedAvailability = this.state.agent?.availability ?? null;
  }

  /** The agent's own choice. From WRAP_UP all three are allowed ("Ready Now" is AVAILABLE); BUSY is locked. */
  setAvailability(next: ManualAgentAvailability, now: Date): void {
    if (!MANUAL_AGENT_AVAILABILITIES.includes(next)) throw new InvalidStaffState(`${next} cannot be chosen`);
    const agent = this.requireActiveAgent(next === "OFFLINE");
    if (agent.availability === "BUSY") throw new InvalidStaffState("Cannot change availability while on a call");
    this.moveAgent(agent, next, now);
  }

  claimForCall(now: Date): void {
    const agent = this.requireActiveAgent(false);
    if (agent.availability !== "AVAILABLE") throw new InvalidStaffState("Agent is not AVAILABLE");
    this.moveAgent(agent, "BUSY", now);
  }

  /**
   * The agent's call ended (see CallRelease for where they go). `gone` = their browser has been disconnected
   * past the grace period. Does nothing when the agent is not BUSY: the call may have been released already.
   */
  releaseFromCall(reason: CallRelease, now: Date, { gone }: { gone: boolean }): void {
    const agent = this.requireActiveAgent(true);
    if (agent.availability !== "BUSY") return;
    if (!this.state.isActive || gone) return this.moveAgent(agent, "OFFLINE", now);
    this.moveAgent(agent, reason === "CONVERSATION_OVER" ? "WRAP_UP" : reason === "RING_TIMEOUT" ? "AWAY" : "AVAILABLE", now);
  }

  /** The wrap-up buffer is over: back to AVAILABLE, or OFFLINE when the browser is gone. No-op outside WRAP_UP. */
  endWrapUp(now: Date, { gone }: { gone: boolean }): void {
    const agent = this.requireActiveAgent(true);
    if (agent.availability !== "WRAP_UP") return;
    this.moveAgent(agent, !this.state.isActive || gone ? "OFFLINE" : "AVAILABLE", now);
  }

  /** The browser closed while the agent was AVAILABLE: calls must not be routed to it. Other states stay as they are. */
  markDisconnected(now: Date): void {
    const agent = this.requireActiveAgent(true);
    if (agent.availability === "AVAILABLE") this.moveAgent(agent, "OFFLINE", now);
  }

  /** Startup clean-up: an AVAILABLE or WRAP_UP agent with no browser goes OFFLINE. BUSY and AWAY are left alone. */
  markAbsent(now: Date): void {
    const agent = this.requireActiveAgent(true);
    if (agent.availability === "AVAILABLE" || agent.availability === "WRAP_UP") this.moveAgent(agent, "OFFLINE", now);
  }

  /**
   * Supervisor/admin reset of a stuck agent (PRD §5.3.4): OFFLINE from any state, BUSY included. The caller must
   * have dealt with the agent's call first (use case).
   */
  forceOffline(now: Date): void {
    this.moveAgent(this.requireActiveAgent(true), "OFFLINE", now);
  }

  /** A successful login (PRD §5.1). Does not count as a profile change. */
  recordLogin(now: Date): void {
    this.state.lastLoginAt = now;
  }

  private moveAgent(agent: AgentProfile, next: AgentAvailability, now: Date): void {
    if (agent.availability === next) return;
    this.state.agent = { ...agent, availability: next, statusChangedAt: now };
  }

  updateProfile(input: UpdateStaffProfileInput): void {
    const fullName = input.fullName !== undefined ? requiredText(input.fullName, 100, "fullName") : this.state.fullName;
    const email = input.email !== undefined ? normalizeEmail(input.email) : this.state.email;
    const passwordHash =
      input.passwordHash !== undefined ? requiredText(input.passwordHash, 100, "passwordHash") : this.state.passwordHash;
    const isActive = input.isActive !== undefined ? input.isActive : this.state.isActive;

    let nextAgent = this.state.agent;
    if (input.employeeCode !== undefined) {
      if (nextAgent === null) throw new InvalidStaffInput(`The ${this.state.role} role has no employeeCode`);
      const employeeCode = requiredText(input.employeeCode, 20, "employeeCode");
      if (employeeCode !== nextAgent.employeeCode) {
        nextAgent = { ...nextAgent, employeeCode };
      }
    }
    if (!isActive && nextAgent !== null && nextAgent.availability !== "BUSY" && nextAgent.availability !== "OFFLINE") {
      nextAgent = { ...nextAgent, availability: "OFFLINE", statusChangedAt: input.now };
    }

    const changed =
      fullName !== this.state.fullName ||
      email !== this.state.email ||
      passwordHash !== this.state.passwordHash ||
      isActive !== this.state.isActive ||
      nextAgent?.employeeCode !== this.state.agent?.employeeCode ||
      nextAgent?.availability !== this.state.agent?.availability;

    if (!changed) return;

    this.state = {
      ...this.state,
      fullName,
      email,
      passwordHash,
      isActive,
      updatedAt: input.now,
      agent: nextAgent,
    };
  }

  deactivate(now: Date): void {
    this.updateProfile({ isActive: false, now });
  }
  private requireActiveAgent(allowInactive: boolean): AgentProfile {
    if (!this.state.agent) throw new NotAnAgent();
    if (!allowInactive && !this.state.isActive) throw new InvalidStaffState("Inactive staff cannot go online");
    return this.state.agent;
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
  agent: { employeeCode: string; availability: AgentAvailability; statusChangedAt: Date } | null;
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
    agent: s.agent && { employeeCode: s.agent.employeeCode, availability: s.agent.availability, statusChangedAt: s.agent.statusChangedAt },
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
