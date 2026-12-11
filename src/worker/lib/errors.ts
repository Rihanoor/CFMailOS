/**
 * Application error carrying an HTTP status and a Resend-compatible error name.
 * The public API serialises it as { statusCode, name, message }.
 */
export class AppError extends Error {
  public constructor(
    public readonly status: number,
    public override readonly name: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, name = "validation_error") => new AppError(422, name, message);
export const notFound = (message = "Not found") => new AppError(404, "not_found", message);
export const forbidden = (message = "You do not have permission to do this.") => new AppError(403, "forbidden", message);
export const conflict = (message: string, name = "conflict") => new AppError(409, name, message);

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error && typeof error === "object" && "issues" in error && Array.isArray((error as { issues: unknown[] }).issues)) {
    const issue = (error as { issues: { path?: PropertyKey[]; message: string }[] }).issues[0];
    const path = issue?.path?.length ? `\`${issue.path.join(".")}\`: ` : "";
    return new AppError(422, "validation_error", `${path}${issue?.message ?? "Invalid request"}`);
  }
  if (error instanceof SyntaxError) return new AppError(400, "validation_error", "Request body must be valid JSON.");
  console.error(JSON.stringify({ message: "unhandled error", error: error instanceof Error ? { message: error.message, stack: error.stack } : String(error) }));
  return new AppError(500, "application_error", "Internal server error. Please try again later.");
}
