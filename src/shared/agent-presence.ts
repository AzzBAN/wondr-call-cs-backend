/**
 * Which agents have a browser connected right now. In memory (stage 1, one process), fed by signaling:
 * the agent socket connecting or dropping. Use cases ask it before routing or releasing an agent.
 */
export interface AgentPresence {
  /** One more socket for this agent. */
  connected(staffId: number): void;
  /** One socket fewer (an agent may have several tabs). */
  disconnected(staffId: number): void;
  isConnected(staffId: number): boolean;
  /** Connected before, and without any socket for longer than the grace period. Never-seen agents are not "gone". */
  isGone(staffId: number): boolean;
}

type Presence = { sockets: number; lastSeen: Date };

export function makeAgentPresence({ graceMs, clock }: { graceMs: number; clock: () => Date }): AgentPresence {
  // An agent that never connected has no entry: REST-only use (Postman) is not "gone".
  const agents = new Map<number, Presence>();

  const presence: AgentPresence = {
    connected(staffId) {
      const entry = agents.get(staffId);
      agents.set(staffId, { sockets: (entry?.sockets ?? 0) + 1, lastSeen: clock() });
    },
    disconnected(staffId) {
      const entry = agents.get(staffId);
      if (!entry) return;
      agents.set(staffId, { sockets: Math.max(0, entry.sockets - 1), lastSeen: clock() });
    },
    isConnected(staffId) {
      return (agents.get(staffId)?.sockets ?? 0) > 0;
    },
    isGone(staffId) {
      const entry = agents.get(staffId);
      if (!entry || entry.sockets > 0) return false;
      return clock().getTime() - entry.lastSeen.getTime() > graceMs;
    },
  };
  return Object.freeze(presence);
}
