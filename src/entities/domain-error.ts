/**
 * A business rule was violated inside an entity (e.g. invalid call status transition,
 * verification limit reached). Subclass it per rule in entities/<name>.errors.ts.
 * Entities know nothing about HTTP; the error handler maps every DomainError to 409.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}
