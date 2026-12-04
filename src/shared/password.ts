/** Hashes staff passwords. Injected into use cases so tests can use a fast fake. */
export interface PasswordHasher {
  hash(plain: string): Promise<string>;
}

/** BCrypt (spec §5: STAFF_USER.password_hash). The 60-character hash fits VARCHAR2(100). */
export const bcryptPasswordHasher: PasswordHasher = {
  hash: (plain) => Bun.password.hash(plain, { algorithm: "bcrypt", cost: 10 }),
};
