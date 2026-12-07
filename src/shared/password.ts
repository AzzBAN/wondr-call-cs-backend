/** Hashes staff passwords. Injected into use cases so tests can use a fast fake. */
export interface PasswordHasher {
  hash(plain: string): Promise<string>;
}

/** Checks a password against a stored hash (login). */
export interface PasswordVerifier {
  /** false for a wrong password and for a malformed hash (e.g. a seed placeholder); never throws. */
  verify(plain: string, hash: string): Promise<boolean>;
}

// $2a/$2b/$2y, two-digit cost, 22-char salt + 31-char digest.
const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

/** True when `hash` looks like a BCrypt hash. Seed placeholders do not. */
export const isBcryptHash = (hash: string): boolean => BCRYPT_HASH.test(hash);

const BCRYPT_COST = 10;
const hashBcrypt = (plain: string) => Bun.password.hash(plain, { algorithm: "bcrypt", cost: BCRYPT_COST });

// A real hash (of a password nobody has) to spend the same time on when there is nothing valid to check
// against. A constant, so even the very first miss costs one check, not two.
const DECOY_HASH = "$2b$10$qx3O0d1q5wZJpETNxzxQ7u6HHiY4D0yBkLB17GeNa8VtRP22RXAWu";

/** BCrypt (spec §5: STAFF_USER.password_hash). The 60-character hash fits VARCHAR2(100). */
export const bcryptPasswordHasher: PasswordHasher & PasswordVerifier = {
  hash: hashBcrypt,
  async verify(plain, hash) {
    // No hash, or a malformed one (seed placeholder): still pay for one BCrypt check, so login takes
    // the same time whether or not the account exists or can log in (no user enumeration by timing).
    const usable = isBcryptHash(hash);
    try {
      const matches = await Bun.password.verify(plain, usable ? hash : DECOY_HASH);
      return usable && matches;
    } catch {
      return false;
    }
  },
};
