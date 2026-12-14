export function sendJson(res, statusCode, payload) {
  res.status(statusCode).setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(payload));
}

export function setNoStoreSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/**
 * Unexpected errors are logged WITHOUT the error object: driver and provider errors can embed row values
 * (e.g. "Key (email)=(…) already exists"), request bodies, URLs or tokens. Only structural, non-personal
 * fields are kept so an incident can still be traced to an error class and constraint.
 */
export function describeErrorForLog(error) {
  const pick = (value) => (typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(value) ? value : undefined);
  return {
    name: pick(error?.name) ?? 'Error',
    code: pick(error?.code) ?? pick(String(error?.code ?? '')),
    constraint: pick(error?.constraint),
    table: pick(error?.table),
  };
}

export function handleError(res, error) {
  const pgCode = error?.code;
  const assignmentConstraint = /^(employee_area_periods_|op_assign_emp_active_area_idx)/.test(error?.constraint ?? '');
  const knownDatabaseError = pgCode === '23P01' && assignmentConstraint
    ? { status: 409, code: 'ASSIGNMENT_CONFLICT', message: 'La asignación entra en conflicto con otra vigencia.' }
    : pgCode === '23505'
      ? { status: 409, code: 'RESOURCE_CONFLICT', message: 'La operación entra en conflicto con un registro existente.' }
      : pgCode === '23503'
        ? { status: 400, code: 'INVALID_REFERENCE', message: 'Uno de los registros seleccionados no está disponible.' }
        : pgCode === '22P02'
          ? { status: 400, code: 'INVALID_IDENTIFIER', message: 'El formato de uno de los identificadores no es válido.' }
          : pgCode === '22007' || pgCode === '22008'
            ? { status: 400, code: 'INVALID_DATE', message: 'La fecha de vigencia no es válida.' }
            : null;
  const status = error?.status ?? knownDatabaseError?.status ?? 500;
  const code = error?.status ? error?.code : knownDatabaseError?.code;
  const message = error?.status ? error.message : knownDatabaseError?.message;
  if (status >= 500) {
    console.error('[api] unexpected error', JSON.stringify(describeErrorForLog(error)));
  }
  sendJson(res, status, {
    error: status >= 500 ? 'Unexpected API error' : message,
    // Machine-readable reason (e.g. 'PLAN_LIMIT') lets the frontend show the
    // upgrade UX instead of a generic error banner — never inferred from
    // the message string.
    ...(status < 500 && code ? { code } : {}),
    ...(status < 500 && error?.details && typeof error.details === 'object'
      ? { details: error.details } : {}),
    ...(status < 500 && error?.conflictingAssignmentId
      ? { conflictingAssignmentId: error.conflictingAssignmentId } : {}),
    ...(status < 500 && error?.fullDayType
      ? { fullDayType: error.fullDayType } : {}),
    ...(status < 500 && Number.isFinite(error?.minimumRestHours)
      ? { minimumRestHours: error.minimumRestHours } : {}),
    ...(status < 500 && error?.draftVersionId
      ? { draftVersionId: error.draftVersionId } : {}),
    ...(status < 500 && Array.isArray(error?.blockers)
      ? { blockers: error.blockers } : {}),
    ...(status < 500 && Number.isFinite(error?.relatedImports)
      ? { relatedImports: error.relatedImports } : {}),
  });
}
