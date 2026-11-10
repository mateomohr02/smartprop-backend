export type ErrorDetail = { field?: string; message: string };

export class AppError extends Error {
  readonly statusCode: number;
  readonly status: "fail" | "error";
  readonly isOperational = true;
  readonly errors: ErrorDetail[] | undefined;

  constructor(message: string, statusCode: number, errors?: ErrorDetail[]) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.status = statusCode >= 400 && statusCode < 500 ? "fail" : "error";
    this.errors = errors;
  }
}
