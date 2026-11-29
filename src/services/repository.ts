import { Preferences } from '@capacitor/preferences';
import {
  isDateKey,
  MAX_REPEATS,
  type Frequency,
  type IntakeEntry,
  type Medication,
} from '@/models/medication';

export interface AppData {
  version: 1;
  nextNumId: number;
  medications: Medication[];
}

export interface MedicationRepository {
  load(): Promise<AppData>;
  save(data: AppData): Promise<void>;
}

// Même clé (groupe SharedPreferences « CapacitorStorage ») lue par TakenActionReceiver.java.
const KEY = 'levo-reminder-data';

/** Borne haute de numId : les identifiants de notification doivent rester dans un Int32 (voir notifications.ts). */
export const MAX_NUM_ID = 21_473;

const emptyData = (): AppData => ({ version: 1, nextNumId: 1, medications: [] });

/* ---------- validation des données lues ---------- */

type Raw = Record<string, unknown>;

const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

function parseFrequency(raw: unknown): Frequency | null {
  if (!isObject(raw)) return null;
  switch (raw.kind) {
    case 'daily':
      return { kind: 'daily' };
    case 'weekdays': {
      if (!Array.isArray(raw.days) || !raw.days.every((d) => isInt(d, 0, 6))) return null;
      return { kind: 'weekdays', days: [...new Set(raw.days as number[])] };
    }
    case 'interval':
      if (!isInt(raw.everyDays, 1, 365) || !isDateKey(raw.startDate)) return null;
      return { kind: 'interval', everyDays: raw.everyDays, startDate: raw.startDate };
    default:
      return null;
  }
}

/** Ne retient que les clés qui sont des dates valides (écarte « __proto__ », « constructor »…). */
function parseLog(raw: unknown): Record<string, IntakeEntry> {
  const log: Record<string, IntakeEntry> = {};
  if (!isObject(raw)) return log;
  for (const key of Object.keys(raw)) {
    const entry = raw[key];
    if (!isDateKey(key) || !isObject(entry)) continue;
    if (entry.status !== 'taken' && entry.status !== 'skipped') continue;
    log[key] = { status: entry.status, at: typeof entry.at === 'string' ? entry.at : '' };
  }
  return log;
}

function parseMedication(raw: unknown): Medication | null {
  if (!isObject(raw)) return null;
  const { id, numId, name, time, maxRepeats, repeatIntervalMin, enabled } = raw;
  if (typeof id !== 'string' || !id || id.length > 100) return null;
  if (!isInt(numId, 1, MAX_NUM_ID)) return null;
  if (typeof name !== 'string' || !name.trim() || name.length > 200) return null;
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  if (!isInt(maxRepeats, 0, MAX_REPEATS)) return null;
  if (!isInt(repeatIntervalMin, 1, 1440)) return null;
  if (typeof enabled !== 'boolean') return null;
  const frequency = parseFrequency(raw.frequency);
  if (!frequency) return null;
  return {
    id,
    numId,
    name,
    time,
    frequency,
    maxRepeats,
    repeatIntervalMin,
    enabled,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    log: parseLog(raw.log),
  };
}

/** Données stockées → données sûres ; tout ce qui est invalide est écarté (jamais d'exception). */
export function parseAppData(raw: unknown): AppData {
  if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.medications)) return emptyData();

  const ids = new Set<string>();
  const numIds = new Set<number>();
  const medications: Medication[] = [];
  for (const item of raw.medications) {
    const med = parseMedication(item);
    if (!med || ids.has(med.id) || numIds.has(med.numId)) continue;
    ids.add(med.id);
    numIds.add(med.numId);
    medications.push(med);
  }

  const minNext = medications.reduce((max, m) => Math.max(max, m.numId), 0) + 1;
  // Borné à MAX_NUM_ID + 1 : au-delà, add() refuse de créer un médicament (identifiants Int32).
  const stored = isInt(raw.nextNumId, 1, Number.MAX_SAFE_INTEGER) ? Math.min(raw.nextNumId, MAX_NUM_ID + 1) : minNext;
  const nextNumId = Math.max(stored, minNext);
  return { version: 1, nextNumId, medications };
}

export class LocalRepository implements MedicationRepository {
  async load(): Promise<AppData> {
    try {
      const { value } = await Preferences.get({ key: KEY });
      if (value) return parseAppData(JSON.parse(value));
    } catch {
      /* données illisibles : on repart de zéro, l'appli doit quand même démarrer */
    }
    return emptyData();
  }

  async save(data: AppData): Promise<void> {
    await Preferences.set({ key: KEY, value: JSON.stringify(data) });
  }
}
