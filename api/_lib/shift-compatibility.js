/**
 * Authoritative server-side compatibility semantics. The persisted database
 * keeps the existing shape (shift_type, counts_as_work and nullable times);
 * these domain properties are derived from the canonical type and interval.
 */
const ABSENCE_TYPES = new Set(['ausencia', 'ausencias', 'absence', 'absences']);
const AREA_REST_TYPES = new Set(['libre', 'día libre', 'dia libre', 'day off', 'off', 'dl', 'aj']);
const GLOBAL_ABSENCE_FULL_DAY_TYPES = new Set(['vacaciones', 'baja', 'leave', 'sick leave']);
const FULL_DAY_TYPES = new Set([...AREA_REST_TYPES, ...GLOBAL_ABSENCE_FULL_DAY_TYPES]);

export function canonicalShiftType(value) {
  const type = String(value ?? '').trim();
  const normalized = type.toLowerCase();
  if (normalized === 'comida' || normalized === 'lunch') return 'Comida';
  if (ABSENCE_TYPES.has(normalized)) return 'Ausencia';
  if (AREA_REST_TYPES.has(normalized)) return 'Libre';
  if (normalized === 'vac' || normalized === 'vac.') return 'Vacaciones';
  return type || 'Regular';
}

/** Whole-day types (Libre, Vacaciones, Baja...) never carry hours: they are dropped on every write path. */
export function isFullDayShiftType(shiftType) {
  return FULL_DAY_TYPES.has(canonicalShiftType(shiftType).toLowerCase());
}

export function withoutFullDayTimes(row) {
  return isFullDayShiftType(row?.shiftType) ? { ...row, startTime: null, endTime: null } : row;
}

export function getShiftSemantics({ shiftType, countsAsWork, startTime, endTime } = {}) {
  const input = arguments[0] ?? {};
  const resolvedType = shiftType ?? input.shift_type;
  const resolvedCountsAsWork = countsAsWork ?? input.counts_as_work;
  const resolvedStartTime = startTime ?? input.start_time;
  const resolvedEndTime = endTime ?? input.end_time;
  const type = canonicalShiftType(resolvedType);
  const normalized = type.toLowerCase();
  const hasTimes = Boolean(resolvedStartTime && resolvedEndTime);
  const isAbsence = ABSENCE_TYPES.has(normalized);
  const isMeal = normalized === 'comida';
  const allDay = FULL_DAY_TYPES.has(normalized) || (!hasTimes && !isAbsence && !isMeal && resolvedCountsAsWork === false);
  const timed = isMeal || isAbsence || hasTimes || resolvedCountsAsWork === true;
  return {
    type,
    timed,
    allDay,
    exclusive: allDay,
    contributesWorkedTime: resolvedCountsAsWork !== false && !isAbsence && !isMeal && !FULL_DAY_TYPES.has(normalized),
    contributesAbsenceTime: isAbsence,
  };
}

function isAreaSpecificRest(semantics) {
  return AREA_REST_TYPES.has(String(semantics?.type ?? '').toLowerCase());
}

function isGlobalAbsenceType(semantics) {
  const normalized = String(semantics?.type ?? '').toLowerCase();
  return ABSENCE_TYPES.has(normalized) || GLOBAL_ABSENCE_FULL_DAY_TYPES.has(normalized);
}

export function rangesOverlap(startTime, endTime, existingStartTime, existingEndTime) {
  const toMinutes = (value) => {
    const [hours, minutes] = String(value).slice(0, 5).split(':').map(Number);
    return hours * 60 + minutes;
  };
  const start = toMinutes(startTime);
  const endBase = toMinutes(endTime);
  const end = endBase <= start ? endBase + 1440 : endBase;
  const existingStart = toMinutes(existingStartTime);
  const existingEndBase = toMinutes(existingEndTime);
  const existingEnd = existingEndBase <= existingStart ? existingEndBase + 1440 : existingEndBase;
  return start < existingEnd && existingStart < end;
}

export function findAssignmentConflict(existingRows, incoming, excludeId = null) {
  const incomingSemantics = getShiftSemantics(incoming);
  const incomingAreaId = incoming?.areaId ?? incoming?.area_id ?? null;
  for (const existing of existingRows) {
    if (excludeId && existing.id === excludeId) continue;
    const existingSemantics = getShiftSemantics(existing);
    const existingAreaId = existing?.areaId ?? existing?.area_id ?? null;
    const differentAreas = Boolean(incomingAreaId && existingAreaId && incomingAreaId !== existingAreaId);
    // Area-specific rest (Libre) only blocks records within the same area;
    // global absences (Vacaciones, Baja, Ausencia) and timed overlaps apply across all areas.
    if (differentAreas && (isAreaSpecificRest(incomingSemantics) || isAreaSpecificRest(existingSemantics))
      && !isGlobalAbsenceType(incomingSemantics) && !isGlobalAbsenceType(existingSemantics)) {
      continue;
    }
    if (incomingSemantics.exclusive || existingSemantics.exclusive) {
      return {
        code: 'FULL_DAY_CONFLICT',
        existing,
        incoming: incomingSemantics,
        fullDayType: existingSemantics.exclusive ? existingSemantics.type : incomingSemantics.type,
      };
    }
    if (incomingSemantics.timed && existingSemantics.timed
      && rangesOverlap(
        incoming.startTime ?? incoming.start_time,
        incoming.endTime ?? incoming.end_time,
        existing.startTime ?? existing.start_time,
        existing.endTime ?? existing.end_time,
      )) {
      return { code: 'OVERLAP', existing, incoming: incomingSemantics };
    }
  }
  return null;
}

export function assertTimedTypeHasTimes({ shiftType, countsAsWork, startTime, endTime }) {
  const semantics = getShiftSemantics({ shiftType, countsAsWork, startTime, endTime });
  if (semantics.timed && (!startTime || !endTime)) {
    const error = new Error('Timed shift types require startTime and endTime');
    error.code = 'SHIFT_TIMES_REQUIRED';
    error.status = 400;
    throw error;
  }
}
