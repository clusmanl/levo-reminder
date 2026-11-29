import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newDraft, type Medication } from '@/models/medication';
import { MAX_NUM_ID } from '@/services/repository';

const repo = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));
const notif = vi.hoisted(() => ({
  cancelForMedication: vi.fn(),
  ensurePermissions: vi.fn(),
  scheduleAll: vi.fn(),
}));

vi.mock('@/services/repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/repository')>()),
  LocalRepository: class { load = repo.load; save = repo.save; },
}));
vi.mock('@/services/notifications', () => notif);

// Le store est un singleton de module : on le recharge pour chaque test.
// Le dépôt simulé se comporte comme un vrai stockage : load() renvoie ce que save() (ou un écrivain externe) a écrit.
let stored: unknown;
const writeExternally = (data: unknown) => {
  stored = JSON.parse(JSON.stringify(data));
};

async function freshStore(initial: { nextNumId?: number; medications?: Medication[] } = {}) {
  vi.resetModules();
  writeExternally({ version: 1, nextNumId: 1, medications: [], ...initial });
  repo.load.mockImplementation(async () => JSON.parse(JSON.stringify(stored)));
  repo.save.mockImplementation(async (data: unknown) => writeExternally(data));
  const { useMedications } = await import('@/stores/medications');
  const store = useMedications();
  await store.init();
  return store;
}

const draft = (name = 'Lévo') => ({ ...newDraft(), name });

beforeEach(() => {
  Object.values(repo).forEach((fn) => fn.mockReset());
  Object.values(notif).forEach((fn) => fn.mockReset());
  repo.save.mockResolvedValue(undefined);
});

describe('init', () => {
  it('charge les médicaments et replanifie les notifications', async () => {
    const existing = { ...newDraft(), name: 'A', id: 'a', numId: 1, createdAt: '', log: {} };
    const store = await freshStore({ nextNumId: 2, medications: [existing] });
    expect(store.medications.value.map((m) => m.id)).toEqual(['a']);
    expect(notif.scheduleAll).toHaveBeenCalledTimes(1);
  });
});

describe('add', () => {
  it('crée un médicament avec id, numId incrémenté et journal vide, puis persiste et planifie', async () => {
    const store = await freshStore({ nextNumId: 5 });
    const a = await store.add(draft('A'));
    const b = await store.add(draft('B'));

    expect(a.numId).toBe(5);
    expect(b.numId).toBe(6);
    expect(a.id).not.toBe(b.id);
    expect(a.log).toEqual({});
    expect(repo.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ nextNumId: 7, medications: expect.arrayContaining([a, b]) }),
    );
    expect(notif.ensurePermissions).toHaveBeenCalled();
    expect(notif.scheduleAll).toHaveBeenLastCalledWith(expect.arrayContaining([a]));
  });

  it('ne partage pas la fréquence avec le brouillon', async () => {
    const store = await freshStore();
    const d = draft();
    const med = await store.add(d);
    d.frequency = { kind: 'weekdays', days: [1] };
    expect(med.frequency).toEqual({ kind: 'daily' });
  });
});

describe('add (limite de numId)', () => {
  it('refuse de créer un médicament au-delà de MAX_NUM_ID, sans rien écrire', async () => {
    const store = await freshStore({ nextNumId: MAX_NUM_ID });
    expect((await store.add(draft('dernier'))).numId).toBe(MAX_NUM_ID);

    repo.save.mockClear();
    await expect(store.add(draft('de trop'))).rejects.toThrow(/maximal/);
    expect(repo.save).not.toHaveBeenCalled();
    expect(store.medications.value).toHaveLength(1);
  });
});

describe('écriture externe (TakenActionReceiver)', () => {
  const entry = { status: 'taken' as const, at: '2026-10-03T08:00:00.000Z' };

  /** Simule le receiver : ajoute une prise directement dans le stockage, sans passer par le store. */
  function externalTaken(id: string, day: string) {
    const data = JSON.parse(JSON.stringify(stored));
    data.medications.find((m: Medication) => m.id === id).log[day] = entry;
    writeExternally(data);
  }

  it.each([
    ['add', (s: Awaited<ReturnType<typeof freshStore>>) => s.add(draft('B'))],
    ['update', (s: Awaited<ReturnType<typeof freshStore>>, id: string) => s.update(id, { ...draft('Renommé'), time: '07:00' })],
    ['setIntake', (s: Awaited<ReturnType<typeof freshStore>>, id: string) => s.setIntake(id, '2026-10-04', 'skipped')],
    ['remove (autre médicament)', (s: Awaited<ReturnType<typeof freshStore>>) => s.remove('autre')],
  ])('la prise externe est conservée après %s', async (_name, mutate) => {
    const a = { ...newDraft(), name: 'A', id: 'a', numId: 1, createdAt: '', log: {} };
    const other = { ...newDraft(), name: 'Autre', id: 'autre', numId: 2, createdAt: '', log: {} };
    const store = await freshStore({ nextNumId: 3, medications: [a, other] });

    externalTaken('a', '2026-10-03'); // le store en mémoire ne la connaît pas
    expect(store.get('a')!.log).toEqual({});
    await mutate(store, 'a');

    const saved = (stored as { medications: Medication[] }).medications.find((m) => m.id === 'a')!;
    expect(saved.log['2026-10-03']).toEqual(entry);
    expect(store.get('a')!.log['2026-10-03']).toEqual(entry);
    // Les relances sont planifiées à partir de l'état fusionné : le jour pris n'est plus à relancer.
    const lastMeds = notif.scheduleAll.mock.calls.at(-1)![0] as Medication[];
    expect(lastMeds.find((m) => m.id === 'a')!.log['2026-10-03']).toEqual(entry);
  });

  it('update (brouillon) ne touche pas au journal', async () => {
    const store = await freshStore();
    const med = await store.add(draft());
    await store.setIntake(med.id, '2026-10-03', 'taken');
    await store.update(med.id, { ...draft('Autre nom') });
    expect(store.get(med.id)!.log['2026-10-03'].status).toBe('taken');
  });

  it('les opérations sont exécutées l’une après l’autre, dans l’ordre', async () => {
    const store = await freshStore();
    const med = await store.add(draft());
    const [r1, r2, r3] = await Promise.all([
      store.setIntake(med.id, '2026-10-03', 'taken'),
      store.setIntake(med.id, '2026-10-04', 'taken'),
      store.update(med.id, { ...draft('X') }),
    ]);
    expect([r1, r2, r3]).toEqual([undefined, undefined, undefined]);
    expect(Object.keys(store.get(med.id)!.log).sort()).toEqual(['2026-10-03', '2026-10-04']);
    expect(store.get(med.id)!.name).toBe('X');
  });

  it("un stockage illisible (dépôt vide) n'efface pas l'état connu", async () => {
    const store = await freshStore();
    const med = await store.add(draft());
    writeExternally({ version: 1, nextNumId: 1, medications: [] });
    await store.setIntake(med.id, '2026-10-03', 'taken');
    expect(store.get(med.id)).toBeDefined();
  });

  it('plusieurs reload en attente partagent un seul rechargement et replanifient seulement si le plan change', async () => {
    const store = await freshStore();
    repo.load.mockClear();
    notif.scheduleAll.mockClear();
    await Promise.all([store.reload(), store.reload(), store.reload()]);
    expect(repo.load).toHaveBeenCalledTimes(1);
    expect(notif.scheduleAll).toHaveBeenCalledWith(expect.anything(), { onlyIfChanged: true });
  });
});

describe('update', () => {
  it('applique le brouillon, persiste et replanifie', async () => {
    const store = await freshStore();
    const med = await store.add(draft());
    notif.scheduleAll.mockClear();

    await store.update(med.id, { ...draft('Nouveau'), time: '07:30' });
    expect(store.get(med.id)).toMatchObject({ name: 'Nouveau', time: '07:30' });
    expect(notif.scheduleAll).toHaveBeenCalledWith(store.medications.value, { clearShownFor: med.id });
  });

  it('ignore un id inconnu', async () => {
    const store = await freshStore();
    await store.update('inconnu', draft());
    expect(repo.save).not.toHaveBeenCalled();
  });
});

describe('remove', () => {
  it('annule les notifications puis supprime et persiste', async () => {
    const store = await freshStore();
    const med = await store.add(draft());
    await store.remove(med.id);
    expect(notif.cancelForMedication).toHaveBeenCalledWith(expect.objectContaining({ id: med.id }));
    expect(store.get(med.id)).toBeUndefined();
    expect(repo.save).toHaveBeenLastCalledWith(expect.objectContaining({ medications: [] }));
  });

  it('replanifie les autres médicaments (budget libéré)', async () => {
    const store = await freshStore();
    const a = await store.add(draft('A'));
    const b = await store.add(draft('B'));
    notif.scheduleAll.mockClear();
    await store.remove(a.id);
    expect(notif.scheduleAll).toHaveBeenCalledWith([expect.objectContaining({ id: b.id })]);
  });
});

describe('setIntake', () => {
  it('enregistre une prise, la remplace, puis l\'efface avec null', async () => {
    const store = await freshStore();
    const med = await store.add(draft());

    await store.setIntake(med.id, '2026-10-03', 'taken');
    expect(store.get(med.id)!.log['2026-10-03'].status).toBe('taken');

    await store.setIntake(med.id, '2026-10-03', 'skipped');
    expect(store.get(med.id)!.log['2026-10-03'].status).toBe('skipped');

    await store.setIntake(med.id, '2026-10-03', null);
    expect(store.get(med.id)!.log).toEqual({});
  });

  it('replanifie après chaque changement (pour stopper ou rétablir les relances)', async () => {
    const store = await freshStore();
    const med = await store.add(draft());
    notif.scheduleAll.mockClear();
    await store.setIntake(med.id, '2026-10-03', 'taken');
    expect(notif.scheduleAll).toHaveBeenCalledTimes(1);
    expect(repo.save).toHaveBeenCalled();
  });

  it('rejette une clé de date invalide sans rien écrire', async () => {
    const store = await freshStore();
    const med = await store.add(draft());
    repo.save.mockClear();
    notif.scheduleAll.mockClear();
    for (const day of ['__proto__', '2026-13-40', '03/10/2026', '', 'constructor']) {
      await store.setIntake(med.id, day, 'taken');
    }
    expect(store.get(med.id)!.log).toEqual({});
    expect(repo.save).not.toHaveBeenCalled();
    expect(notif.scheduleAll).not.toHaveBeenCalled();
  });
});

describe('reload', () => {
  it('relit le stockage (prise écrite en arrière-plan) puis replanifie', async () => {
    const existing = { ...newDraft(), name: 'A', id: 'a', numId: 1, createdAt: '', log: {} };
    const store = await freshStore({ nextNumId: 2, medications: [existing] });
    expect(store.get('a')!.log).toEqual({});

    const entry = { status: 'taken' as const, at: '2026-10-03T08:00:00.000Z' };
    repo.load.mockResolvedValue({
      version: 1,
      nextNumId: 3,
      medications: [{ ...existing, log: { '2026-10-03': entry } }],
    });
    notif.scheduleAll.mockClear();
    await store.reload();

    expect(store.get('a')!.log['2026-10-03']).toEqual(entry);
    expect(notif.scheduleAll).toHaveBeenCalledTimes(1);
    expect((await store.add(draft('B'))).numId).toBe(3);
  });

  it('init ne recharge pas une seconde fois, reload si', async () => {
    const store = await freshStore();
    repo.load.mockClear();
    await store.init();
    expect(repo.load).not.toHaveBeenCalled();
    await store.reload();
    expect(repo.load).toHaveBeenCalledTimes(1);
  });
});
