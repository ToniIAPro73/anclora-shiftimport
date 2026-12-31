/**
 * Configurable shift type registry.
 *
 * Domain concept: ShiftTypeDefinition describes a kind of shift
 * (label, color, whether it counts as worked time).
 * Import aliases (PDF parser tokens like OFF) are kept separate
 * and resolved onto type ids via resolveShiftTypeId.
 *
 * The effective registry is DEFAULT_SHIFT_TYPES (neutral, generic for any
 * shift worker) merged with per-user overrides persisted in localStorage.
 * Company-specific types (e.g. JT) and aliases (dl/aj/td) are NOT product
 * defaults; they live in SHIFT_TYPE_PRESET_EXAMPLE as documentation and can
 * be loaded via mergeShiftTypeOverrides.
 */
export interface ShiftTypeDefinition {
  id: string;
  label: string;
  shortLabel: string;
  color: string;
  countsAsWork: boolean;
  category?: string;
  /** Whether the event occupies a concrete half-open time interval. */
  timed?: boolean;
  /** Whether the event represents the whole calendar day. */
  allDay?: boolean;
  /** Whole-day events cannot coexist with timed events on the same date. */
  exclusive?: boolean;
  /** Domain accounting flags; countsAsWork remains as a legacy alias. */
  contributesWorkedTime?: boolean;
  contributesAbsenceTime?: boolean;
  /** Archived types are hidden from AddShiftModal and statistics but kept for
   * existing shifts and can be restored; they are never hard-deleted. */
  archived?: boolean;
}

export interface ShiftTypeOverrides {
  types: ShiftTypeDefinition[];
  aliases: Record<string, string>;
}

const SHIFT_TYPES_STORAGE_KEY = 'anclora_shiftimport_shift_types_v1';

export const DEFAULT_SHIFT_TYPES: ShiftTypeDefinition[] = [
  {
    id: 'Regular', label: 'Regular', shortLabel: 'Regular', color: '#3b82f6', countsAsWork: true,
    category: 'work', timed: true, allDay: false, exclusive: false, contributesWorkedTime: true, contributesAbsenceTime: false,
  },
  {
    id: 'Comida', label: 'Comida', shortLabel: 'Comida', color: '#0f766e', countsAsWork: false,
    category: 'break', timed: true, allDay: false, exclusive: false, contributesWorkedTime: false, contributesAbsenceTime: false,
  },
  {
    id: 'Libre', label: 'Libre', shortLabel: 'Libres', color: '#ef4444', countsAsWork: false,
    category: 'absence', timed: false, allDay: true, exclusive: true, contributesWorkedTime: false, contributesAbsenceTime: false,
  },
  {
    id: 'Vacaciones', label: 'Vacaciones', shortLabel: 'VAC.', color: '#16a34a', countsAsWork: false,
    category: 'absence', timed: false, allDay: true, exclusive: true, contributesWorkedTime: false, contributesAbsenceTime: false,
  },
  {
    id: 'Baja', label: 'Baja', shortLabel: 'Bajas', color: '#ed9cdc', countsAsWork: false,
    category: 'absence', timed: false, allDay: true, exclusive: true, contributesWorkedTime: false, contributesAbsenceTime: false,
  },
  {
    id: 'Ausencia', label: 'Ausencia', shortLabel: 'AUS.', color: '#a855f7', countsAsWork: false,
    category: 'absence', timed: true, allDay: false, exclusive: false, contributesWorkedTime: false, contributesAbsenceTime: true,
  },
  {
    id: 'Extras', label: 'Extras', shortLabel: 'Extras', color: '#D4AF37', countsAsWork: true,
    category: 'work', timed: true, allDay: false, exclusive: false, contributesWorkedTime: true, contributesAbsenceTime: false,
  },
];

export const FALLBACK_SHIFT_TYPE_COLOR = '#3b82f6';

const DEFAULT_SHIFT_TYPE_ALIASES: Record<string, string> = {
  regular: 'Regular',
  trabajo: 'Regular',
  comida: 'Comida',
  lunch: 'Comida',
  libre: 'Libre',
  'día libre': 'Libre',
  'dia libre': 'Libre',
  'day off': 'Libre',
  off: 'Libre',
  dl: 'Libre',
  aj: 'Libre',
  vacaciones: 'Vacaciones',
  'vac.': 'Vacaciones',
  vac: 'Vacaciones',
  baja: 'Baja',
  'sick leave': 'Baja',
  ausencia: 'Ausencia',
  ausencias: 'Ausencia',
  absence: 'Ausencia',
  absences: 'Ausencia',
  extras: 'Extras',
};

/**
 * Normalizes an import token by stripping surrounding whitespace and checking
 * for exact match against known day-off tokens (DL and AJ), case-insensitively.
 * Rejects prefixes/suffixes like AJ1, BAJ, AJ-2.
 */
export const isDayOffCode = (token: string | null | undefined): boolean => {
  if (typeof token !== 'string') return false;
  const normalized = token.trim().toUpperCase();
  return normalized === 'DL' || normalized === 'AJ';
};

/**
 * Example preset for the legacy GroundSync-derived company calendar.
 * Loading it (mergeShiftTypeOverrides(SHIFT_TYPE_PRESET_EXAMPLE)) restores
 * the inherited behavior: JT as a work type and the company PDF tokens.
 */
export const SHIFT_TYPE_PRESET_EXAMPLE: ShiftTypeOverrides = {
  types: [
    { id: 'JT', label: 'JT', shortLabel: 'JT', color: '#a78bfa', countsAsWork: true, category: 'work' },
  ],
  aliases: {
    jt: 'JT',
    dl: 'Libre',
    aj: 'Libre',
    td: 'Regular',
  },
};

const EMPTY_OVERRIDES: ShiftTypeOverrides = { types: [], aliases: {} };

/**
 * The pure ingestion core (src/ingestion/core) calls into this registry
 * from node-environment tests with no `localStorage` global. Overrides are
 * a no-op there — the generic default registry still applies.
 */
const hasLocalStorage = (): boolean => typeof localStorage !== 'undefined';

const normalizeTypeDefinition = (raw: Partial<ShiftTypeDefinition> | null | undefined): ShiftTypeDefinition | null => {
  const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
  if (!id) {
    return null;
  }

  return {
    id,
    label: typeof raw?.label === 'string' && raw.label.trim() ? raw.label.trim() : id,
    shortLabel: typeof raw?.shortLabel === 'string' && raw.shortLabel.trim() ? raw.shortLabel.trim() : id,
    color: typeof raw?.color === 'string' && raw.color.trim() ? raw.color.trim() : FALLBACK_SHIFT_TYPE_COLOR,
    countsAsWork: typeof raw?.countsAsWork === 'boolean' ? raw.countsAsWork : true,
    category: typeof raw?.category === 'string' && raw.category.trim() ? raw.category.trim() : undefined,
    timed: typeof raw?.timed === 'boolean' ? raw.timed : undefined,
    allDay: typeof raw?.allDay === 'boolean' ? raw.allDay : undefined,
    exclusive: typeof raw?.exclusive === 'boolean' ? raw.exclusive : undefined,
    contributesWorkedTime: typeof raw?.contributesWorkedTime === 'boolean' ? raw.contributesWorkedTime : undefined,
    contributesAbsenceTime: typeof raw?.contributesAbsenceTime === 'boolean' ? raw.contributesAbsenceTime : undefined,
    archived: raw?.archived === true,
  };
};

const normalizeOverrides = (raw: Partial<ShiftTypeOverrides> | null | undefined): ShiftTypeOverrides => ({
  types: Array.isArray(raw?.types)
    ? raw.types.map(normalizeTypeDefinition).filter((type): type is ShiftTypeDefinition => type !== null)
    : [],
  aliases: raw?.aliases && typeof raw.aliases === 'object'
    ? Object.fromEntries(
      Object.entries(raw.aliases)
        .map(([token, typeId]) => [token.trim().toLowerCase(), String(typeId).trim()])
        .filter(([token, typeId]) => Boolean(token) && Boolean(typeId)),
    )
    : {},
});

export const loadShiftTypeOverrides = (): ShiftTypeOverrides => {
  if (!hasLocalStorage()) {
    return { ...EMPTY_OVERRIDES, types: [], aliases: {} };
  }
  const data = localStorage.getItem(SHIFT_TYPES_STORAGE_KEY);
  if (!data) {
    return { ...EMPTY_OVERRIDES, types: [], aliases: {} };
  }

  try {
    return normalizeOverrides(JSON.parse(data) as Partial<ShiftTypeOverrides>);
  } catch (e) {
    console.error('Failed to parse shift type overrides from storage', e);
    return { ...EMPTY_OVERRIDES, types: [], aliases: {} };
  }
};

export const saveShiftTypeOverrides = (overrides: ShiftTypeOverrides): void => {
  if (!hasLocalStorage()) {
    return;
  }
  localStorage.setItem(SHIFT_TYPES_STORAGE_KEY, JSON.stringify(normalizeOverrides(overrides)));
};

/**
 * Merges additional types/aliases into the stored overrides and persists them.
 * Types replace by id; aliases replace by token.
 */
export const mergeShiftTypeOverrides = (addition: ShiftTypeOverrides): ShiftTypeOverrides => {
  const current = loadShiftTypeOverrides();
  const typesById = new Map(current.types.map((type) => [type.id, type]));
  for (const type of addition.types) {
    const normalized = normalizeTypeDefinition(type);
    if (normalized) {
      typesById.set(normalized.id, normalized);
    }
  }

  const next = normalizeOverrides({
    types: [...typesById.values()],
    aliases: { ...current.aliases, ...addition.aliases },
  });
  saveShiftTypeOverrides(next);
  return next;
};

export const upsertShiftType = (definition: ShiftTypeDefinition): ShiftTypeOverrides => {
  const canonicalDefault = DEFAULT_SHIFT_TYPES.find((type) => type.id.toLowerCase() === definition.id.trim().toLowerCase());
  return mergeShiftTypeOverrides({
    types: [{ ...definition, id: canonicalDefault?.id ?? definition.id }],
    aliases: {},
  });
};

export const setShiftTypeAlias = (token: string, typeId: string): ShiftTypeOverrides =>
  mergeShiftTypeOverrides({ types: [], aliases: { [token]: typeId } });

/**
 * Full effective registry: neutral defaults merged with user overrides
 * (overrides replace defaults by id, and can add new types), including
 * archived types. Used by the shift-type management UI.
 */
export const getAllShiftTypesForManagement = (): ShiftTypeDefinition[] => {
  const overrides = loadShiftTypeOverrides();
  const typesById = new Map(DEFAULT_SHIFT_TYPES.map((type) => [type.id, type]));
  for (const type of overrides.types) {
    typesById.set(type.id, type);
  }
  return [...typesById.values()];
};

/**
 * Effective registry for shift entry/reporting: same as above minus
 * archived types.
 */
export const getShiftTypes = (): ShiftTypeDefinition[] =>
  getAllShiftTypesForManagement().filter((type) => !type.archived);

/** Archives or restores a type in place (id, and all other fields, unchanged). */
export const setShiftTypeArchived = (typeId: string, archived: boolean): ShiftTypeOverrides => {
  const current = getAllShiftTypesForManagement().find((type) => type.id === typeId);
  if (!current) {
    return loadShiftTypeOverrides();
  }
  return mergeShiftTypeOverrides({ types: [{ ...current, archived }], aliases: {} });
};

/**
 * Permanently removes a custom (non-default) type from the overrides.
 * Default types (DEFAULT_SHIFT_TYPES) can only be archived, never deleted,
 * since resolveShiftTypeId/shift history must keep resolving them.
 */
export const deleteCustomShiftType = (typeId: string): ShiftTypeOverrides => {
  if (DEFAULT_SHIFT_TYPES.some((type) => type.id === typeId)) {
    return loadShiftTypeOverrides();
  }
  const current = loadShiftTypeOverrides();
  const next = normalizeOverrides({
    types: current.types.filter((type) => type.id !== typeId),
    aliases: Object.fromEntries(Object.entries(current.aliases).filter(([, target]) => target !== typeId)),
  });
  saveShiftTypeOverrides(next);
  return next;
};

/**
 * Resolves a raw token or alias (parser tokens, user input, stored labels)
 * to a type id: custom aliases first, then default aliases, then an
 * id/label match against the effective registry. Null when unknown.
 */
export const resolveShiftTypeId = (token: string): string | null => {
  const normalized = token.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  const types = getAllShiftTypesForManagement();
  const isKnownTypeId = (typeId: string): boolean => types.some((type) => type.id === typeId);

  const customTarget = loadShiftTypeOverrides().aliases[normalized];
  if (customTarget && isKnownTypeId(customTarget)) {
    return customTarget;
  }

  const defaultTarget = DEFAULT_SHIFT_TYPE_ALIASES[normalized];
  if (defaultTarget && isKnownTypeId(defaultTarget)) {
    return defaultTarget;
  }

  return types.find(
    (type) => type.id.toLowerCase() === normalized || type.label.toLowerCase() === normalized,
  )?.id ?? null;
};

export const isValidColor = (color: unknown): color is string => {
  if (typeof color !== 'string') return false;
  const trimmed = color.trim();
  if (!trimmed) return false;
  return (
    /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed) ||
    /^(rgb|hsl)a?\(.+\)$/i.test(trimmed)
  );
};

// Includes archived types so shifts already recorded under an archived type
// still render with their correct color/countsAsWork.
export const getShiftTypeDefinition = (typeId: string): ShiftTypeDefinition | undefined =>
  getAllShiftTypesForManagement().find((type) => type.id === typeId);

export interface ShiftTypeSemantics {
  timed: boolean;
  allDay: boolean;
  exclusive: boolean;
  contributesWorkedTime: boolean;
  contributesAbsenceTime: boolean;
}

/**
 * Resolves compatibility/accounting semantics independently of visible labels.
 * Older custom definitions are upgraded in memory: non-working types without
 * explicit timing metadata remain whole-day, while typed intervals stay timed.
 */
export const getShiftTypeSemantics = (typeId: string): ShiftTypeSemantics => {
  const definition = getShiftTypeDefinition(typeId);
  const normalized = typeId.trim().toLowerCase();
  const timed = definition?.timed ?? (normalized === 'ausencia' || normalized === 'ausencias' || definition?.countsAsWork === true);
  const allDay = definition?.allDay ?? !timed;
  const exclusive = definition?.exclusive ?? allDay;
  return {
    timed,
    allDay,
    exclusive,
    contributesWorkedTime: definition?.contributesWorkedTime ?? definition?.countsAsWork !== false,
    contributesAbsenceTime: definition?.contributesAbsenceTime ?? (normalized === 'ausencia' || normalized === 'ausencias'),
  };
};

export const getShiftTypeColor = (typeId: string): string => {
  const normalized = typeof typeId === 'string' ? typeId.trim() : '';
  if (!normalized) return FALLBACK_SHIFT_TYPE_COLOR;

  // Direct lookup first (handles canonical IDs, custom types, and archived types)
  const directDef = getShiftTypeDefinition(normalized);
  if (directDef && isValidColor(directDef.color)) {
    return directDef.color;
  }

  // Fallback to alias / case-insensitive resolution (e.g. 'off' -> 'Libre', 'dl' -> 'Libre')
  const resolvedId = resolveShiftTypeId(normalized);
  if (resolvedId && resolvedId !== normalized) {
    const resolvedDef = getShiftTypeDefinition(resolvedId);
    if (resolvedDef && isValidColor(resolvedDef.color)) {
      return resolvedDef.color;
    }
  }

  return FALLBACK_SHIFT_TYPE_COLOR;
};

export const shiftTypeCountsAsWork = (typeId: string): boolean =>
  getShiftTypeDefinition(typeId)?.countsAsWork ?? true;
