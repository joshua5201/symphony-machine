// Network failures may wrap several socket errors in an AggregateError.
// Persist diagnostic codes only. Messages can contain URLs or response bodies.
export function startupErrorCodes(error: unknown): (string | number)[] {
  const codes = new Set<string | number>();
  const seen = new Set<Error>();
  function visit(value: unknown) {
    if (!(value instanceof Error) || seen.has(value)) return;
    seen.add(value);
    const code = (value as NodeJS.ErrnoException).code;
    if (
      typeof code === "number" ||
      (typeof code === "string" &&
        /^(?:E[A-Z0-9_]+|UND_ERR_[A-Z_]+|CERT_[A-Z_]+|DEPTH_ZERO_SELF_SIGNED_CERT)$/.test(
          code,
        ))
    )
      codes.add(code);
    visit(value.cause);
    if (value instanceof AggregateError) value.errors.forEach(visit);
  }
  visit(error);
  return [...codes];
}
