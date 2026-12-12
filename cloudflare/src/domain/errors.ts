/** A request that breaks a business rule (not enough stock, above MRP, ...). HTTP 400, message shown to the user. */
export class BillingError extends Error {}

/** HTTP error with a status and a message for the user. */
export class ApiError extends Error {
  constructor(public status: number, message: string, public fieldErrors?: Record<string, string>) {
    super(message);
  }
}

export const notFound = (what: string, id: string) => new ApiError(404, `${what} not found: ${id}`);

/** A phone column refused a number (constraints *_max_10_digits, migration ..._phone_max_10_digits). */
export const PHONE_TOO_LONG = 'Phone number: no more than 10 digits (+91 or a leading 0 is not counted).';
