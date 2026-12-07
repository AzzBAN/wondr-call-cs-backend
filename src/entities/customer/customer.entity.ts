import { InvalidCustomerInput } from "./customer.errors";

/** Core banking customer number (CUSTOMER.cif_number, VARCHAR2(20)). The key that links CS to core banking. */
export class Cif {
  private constructor(readonly value: string) {}

  static of(value: string): Cif {
    const v = value.trim();
    if (v.length === 0 || v.length > 20) throw new InvalidCustomerInput("Invalid CIF number");
    return new Cif(v);
  }

  equals(other: Cif): boolean {
    return this.value === other.value;
  }

  toString(): string {
    return this.value;
  }
}

export type CustomerState = {
  id: number | null;
  cif: Cif;
  wondrUserId: string | null;
  fullName: string;
  phone: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type CustomerProfile = {
  wondrUserId?: string | null;
  fullName: string;
  phone?: string | null;
};

export type UpdateCustomerProfileInput = {
  fullName?: string;
  phone?: string | null;
  wondrUserId?: string | null;
};

export class Customer {
  private constructor(private state: CustomerState) {}

  static register(input: CustomerProfile & { cif: Cif; now: Date }): Customer {
    return new Customer({
      id: null,
      cif: input.cif,
      wondrUserId: optionalText(input.wondrUserId, 64, "wondrUserId"),
      fullName: requiredText(input.fullName, 100, "fullName"),
      phone: optionalText(input.phone, 20, "phone"),
      createdAt: input.now,
      updatedAt: input.now,
    });
  }

  static restore(state: CustomerState): Customer {
    return new Customer({ ...state });
  }

  syncProfile(profile: CustomerProfile, now: Date): boolean {
    const next = {
      wondrUserId: optionalText(profile.wondrUserId, 64, "wondrUserId") ?? this.state.wondrUserId,
      fullName: requiredText(profile.fullName, 100, "fullName"),
      phone: optionalText(profile.phone, 20, "phone") ?? this.state.phone,
    };
    const changed = next.wondrUserId !== this.state.wondrUserId || next.fullName !== this.state.fullName || next.phone !== this.state.phone;

    if (changed) {
      this.state = { ...this.state, ...next, updatedAt: now };
    }
    return changed;
  }

  updateProfile(patch: UpdateCustomerProfileInput, now: Date): void {
    const next = {
      fullName: patch.fullName !== undefined ? requiredText(patch.fullName, 100, "fullName") : this.state.fullName,
      phone: patch.phone !== undefined ? optionalText(patch.phone, 20, "phone") : this.state.phone,
      wondrUserId:
        patch.wondrUserId !== undefined ? optionalText(patch.wondrUserId, 64, "wondrUserId") : this.state.wondrUserId,
    };
    const changed =
      next.fullName !== this.state.fullName ||
      next.phone !== this.state.phone ||
      next.wondrUserId !== this.state.wondrUserId;

    if (changed) {
      this.state = { ...this.state, ...next, updatedAt: now };
    }
  }
  get id(): number | null {
    return this.state.id;
  }
  get cif(): Cif {
    return this.state.cif;
  }
  get fullName(): string {
    return this.state.fullName;
  }

  /** Copy of the full state, for the repository and mappers. */
  snapshot(): Readonly<CustomerState> {
    return { ...this.state };
  }

  /** The repository calls this after INSERT. */
  markSaved(id: number): void {
    this.state.id = id;
  }
}

/** Plain read shape (what repository read queries and use cases return, never the entity). */
export type CustomerSummary = {
  id: number;
  cif: string;
  wondrUserId: string | null;
  fullName: string;
  phone: string | null;
};

export function toCustomerSummary(customer: Customer): CustomerSummary {
  const s = customer.snapshot();
  return { id: s.id!, cif: s.cif.value, wondrUserId: s.wondrUserId, fullName: s.fullName, phone: s.phone };
}

/** Trims and checks a required text field against its column length. */
export function requiredText(value: string, max: number, field: string): string {
  const v = value.trim();
  if (v.length === 0) throw new InvalidCustomerInput(`${field} is required`);
  if (v.length > max) throw new InvalidCustomerInput(`${field} must be at most ${max} characters`);
  return v;
}

/** Same as requiredText, but empty/missing becomes null. */
export function optionalText(value: string | null | undefined, max: number, field: string): string | null {
  if (value == null || value.trim() === "") return null;
  return requiredText(value, max, field);
}
