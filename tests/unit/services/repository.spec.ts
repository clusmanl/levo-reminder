import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: store.get(key) ?? null }),
    set: async ({ key, value }: { key: string; value: string }) => void store.set(key, value),
  },
}));

import { Preferences } from '@capacitor/preferences';
import { LocalRepository, MAX_NUM_ID, parseAppData, type AppData } from '@/services/repository';

const KEY = 'levo-reminder-data';

const validMed = (over: Record<string, unknown> = {}) => ({
  id: 'med-1',
  numId: 1,
  name: 'Lévo',
  time: '08:30',
  frequency: { kind: 'daily' },
  maxRepeats: 3,
  repeatIntervalMin: 15,
  enabled: true,
  createdAt: '2026-10-01T00:00:00.000Z',
  log: { '2026-10-02': { status: 'taken', at: '2026-10-02T07:00:00.000Z' } },
  ...over,
});

const wrap = (medications: unknown[], extra: Record<string, unknown> = {}) => ({
  version: 1,
  nextNumId: 10,
  medications,
  ...extra,
});

describe('LocalRepository', () => {
  beforeEach(() => store.clear());

  it('renvoie des données vides au premier lancement', async () => {
    expect(await new LocalRepository().load()).toEqual({ version: 1, nextNumId: 1, medications: [] });
  });

  it("relit ce qu'il a sauvegardé", async () => {
    const repo = new LocalRepository();
    const data = { version: 1, nextNumId: 4, medications: [validMed({ numId: 3 })] } as AppData;
    await repo.save(data);
    expect(await repo.load()).toEqual(data);
  });

  it('utilise la clé lue par le receiver natif', async () => {
    await new LocalRepository().save({ version: 1, nextNumId: 1, medications: [] });
    expect(store.has(KEY)).toBe(true);
  });

  it('repart de zéro si les données stockées sont corrompues', async () => {
    store.set(KEY, '{pas du json');
    expect(await new LocalRepository().load()).toEqual({ version: 1, nextNumId: 1, medications: [] });
  });

  it('repart de zéro si le stockage lui-même échoue', async () => {
    const original = Preferences.get;
    Preferences.get = () => Promise.reject(new Error('boom'));
    try {
      expect(await new LocalRepository().load()).toEqual({ version: 1, nextNumId: 1, medications: [] });
    } finally {
      Preferences.get = original;
    }
  });
});

describe('parseAppData', () => {
  const empty = { version: 1, nextNumId: 1, medications: [] };

  it.each([null, 42, 'x', [], {}, { version: 2, medications: [] }, { version: 1, medications: 'x' }])(
    'données de forme invalide (%j) : données vides',
    (raw) => {
      expect(parseAppData(raw)).toEqual(empty);
    },
  );

  it('conserve un médicament valide tel quel', () => {
    const med = validMed();
    expect(parseAppData(wrap([med]))).toEqual({ version: 1, nextNumId: 10, medications: [med] });
  });

  it('accepte les trois types de fréquence', () => {
    const freqs = [
      { kind: 'daily' },
      { kind: 'weekdays', days: [1, 3] },
      { kind: 'interval', everyDays: 30, startDate: '2026-10-03' },
    ];
    const out = parseAppData(wrap(freqs.map((frequency, i) => validMed({ id: `m${i}`, numId: i + 1, frequency }))));
    expect(out.medications.map((m) => m.frequency)).toEqual(freqs);
  });

  it.each([
    ['id vide', { id: '' }],
    ['id non chaîne', { id: 5 }],
    ['numId nul', { numId: 0 }],
    ['numId non entier', { numId: 1.5 }],
    ['numId trop grand pour un identifiant Int32', { numId: 21_474 }],
    ['nom vide', { name: '   ' }],
    ['nom non chaîne', { name: { a: 1 } }],
    ['heure mal formée', { time: '8:30' }],
    ['heure hors plage', { time: '24:00' }],
    ['maxRepeats trop grand', { maxRepeats: 11 }],
    ['maxRepeats négatif', { maxRepeats: -1 }],
    ['repeatIntervalMin nul', { repeatIntervalMin: 0 }],
    ['enabled non booléen', { enabled: 'true' }],
    ['fréquence inconnue', { frequency: { kind: 'monthly' } }],
    ['fréquence absente', { frequency: undefined }],
    ['jour de semaine hors plage', { frequency: { kind: 'weekdays', days: [7] } }],
    ['intervalle nul', { frequency: { kind: 'interval', everyDays: 0, startDate: '2026-10-03' } }],
    ['date de départ invalide', { frequency: { kind: 'interval', everyDays: 2, startDate: '2026-02-31' } }],
  ])('écarte un médicament invalide : %s', (_label, over) => {
    const out = parseAppData(wrap([validMed(over), validMed({ id: 'ok', numId: 2 })]));
    expect(out.medications.map((m) => m.id)).toEqual(['ok']);
  });

  it("écarte les entrées qui ne sont pas des objets", () => {
    const out = parseAppData(wrap([null, 3, 'x', [], validMed()]));
    expect(out.medications).toHaveLength(1);
  });

  it("écarte les doublons d'id et de numId", () => {
    const out = parseAppData(wrap([validMed(), validMed({ numId: 2 }), validMed({ id: 'autre' })]));
    expect(out.medications.map((m) => m.id)).toEqual(['med-1']);
  });

  it('corrige nextNumId pour dépasser le plus grand numId', () => {
    const meds = [validMed({ id: 'a', numId: 4 }), validMed({ id: 'b', numId: 9 })];
    expect(parseAppData(wrap(meds, { nextNumId: 2 })).nextNumId).toBe(10);
    expect(parseAppData(wrap(meds, { nextNumId: 'x' })).nextNumId).toBe(10);
    expect(parseAppData(wrap(meds, { nextNumId: 25 })).nextNumId).toBe(25);
    expect(parseAppData(wrap([], { nextNumId: -3 })).nextNumId).toBe(1);
  });

  it('borne nextNumId à MAX_NUM_ID + 1', () => {
    expect(parseAppData(wrap([], { nextNumId: 10_000_000 })).nextNumId).toBe(MAX_NUM_ID + 1);
    expect(parseAppData(wrap([], { nextNumId: MAX_NUM_ID + 1 })).nextNumId).toBe(MAX_NUM_ID + 1);
    const last = [validMed({ id: 'z', numId: MAX_NUM_ID })];
    expect(parseAppData(wrap(last, { nextNumId: 5 })).nextNumId).toBe(MAX_NUM_ID + 1);
  });

  describe('journal', () => {
    it('ignore les clés qui ne sont pas des dates valides, dont __proto__', () => {
      const entry = JSON.stringify({ status: 'taken', at: 'x' });
      const log = JSON.parse(
        `{"__proto__": ${entry}, "constructor": ${entry}, "2026-13-01": ${entry}, "2026-10-05": ${entry}}`,
      );
      const [med] = parseAppData(wrap([validMed({ log })])).medications;
      expect(Object.keys(med.log)).toEqual(['2026-10-05']);
      expect(Object.getPrototypeOf(med.log)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).status).toBeUndefined();
    });

    it('ignore les entrées de statut invalide ou de forme incorrecte', () => {
      const log = {
        '2026-10-01': { status: 'maybe', at: '' },
        '2026-10-02': 'taken',
        '2026-10-03': null,
        '2026-10-04': { status: 'skipped' },
      };
      const [med] = parseAppData(wrap([validMed({ log })])).medications;
      expect(med.log).toEqual({ '2026-10-04': { status: 'skipped', at: '' } });
    });

    it('accepte un journal absent ou invalide (journal vide)', () => {
      expect(parseAppData(wrap([validMed({ log: undefined })])).medications[0].log).toEqual({});
      expect(parseAppData(wrap([validMed({ log: [1, 2] })])).medications[0].log).toEqual({});
    });
  });

  it('ne conserve pas de champs inconnus ni de prototype pollué', () => {
    const raw = JSON.parse('{"version":1,"nextNumId":2,"__proto__":{"polluted":true},"medications":[]}');
    parseAppData(raw);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const [med] = parseAppData(wrap([validMed({ extra: 'x' })])).medications;
    expect(med).not.toHaveProperty('extra');
  });
});
