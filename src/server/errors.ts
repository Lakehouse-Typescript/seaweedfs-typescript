export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function requireFound<T>(value: T | undefined): T {
  if (!value) {
    throw new HttpError(404, 'Entry not found');
  }
  return value;
}
