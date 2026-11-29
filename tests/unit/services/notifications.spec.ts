import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDraft, type Medication } from '@/models/medication';
import { setLocale } from '@/i18n';
import { MESSAGES } from '@/services/notificationMessages';

const native = vi.hoisted(() => ({ value: true }));
const App = vi.hoisted(() => ({ addListener: vi.fn() }));
const LocalNotifications = vi.hoisted(() => ({
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  checkExactNotificationSetting: vi.fn(),
  changeExactNotificationSetting: vi.fn(),
  getPending: vi.fn(),
  cancel: vi.fn(),
  getDeliveredNotifications: vi.fn(),
  removeDeliveredNotifications: vi.fn(),
  schedule: vi.fn(),
  createChannel: vi.fn(),
  registerActionTypes: vi.fn(),
  addListener: vi.fn(),
  deleteChannel: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => native.value } }));
vi.mock('@capacitor/app', () => ({ App }));
vi.mock('@capacitor/local-notifications', () => ({ LocalNotifications }));

import {
  cancelForMedication,
  ensurePermissions,
  epochDay,
  initNotifications,
  MAX_NOTIFICATIONS,
  messageFor,
  notificationId,
  planNotifications,
  REPEAT_INTAKES,
  scheduleAll,
  setupNotifications,
} from '@/services/notifications';

function makeMed(overrides: Partial<Medication> = {}): Medication {
  return {
    ...newDraft(),
    id: 'med-1',
    numId: 7,
    name: 'Lévo',
    createdAt: '2026-10-01T00:00:00Z',
    log: {},
    ...overrides,
  };
}

const scheduled = () =>
  (LocalNotifications.schedule.mock.calls[0]?.[0].notifications ?? []) as Array<{
    id: number;
    title: string;
    schedule: { at: Date };
    channelId: string;
    actionTypeId?: string;
    extra: { medId: string; date: string; level: number };
  }>;

beforeEach(() => {
  native.value = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 3, 8, 0)); // 3 oct. 2026, 08:00 (heure locale)
  Object.values(LocalNotifications).forEach((fn) => fn.mockReset());
  App.addListener.mockReset();
  LocalNotifications.getPending.mockResolvedValue({ notifications: [] });
  LocalNotifications.getDeliveredNotifications.mockResolvedValue({ notifications: [] });
});

afterEach(() => vi.useRealTimers());

describe('messageFor', () => {
  it('remplace {name} dans le titre et le corps', () => {
    for (let level = 0; level < MESSAGES.fr.length; level++) {
      for (const r of [0, 0.5, 0.999]) {
        const { title, body } = messageFor('Lévo', level, () => r);
        expect(`${title} ${body}`).not.toContain('{name}');
      }
    }
  });

  it('choisit le message selon le tirage aléatoire, dans le niveau demandé', () => {
    const first = messageFor('X', 2, () => 0);
    const last = messageFor('X', 2, () => 0.999);
    expect(first.title).toBe(MESSAGES.fr[2][0][0].replaceAll('{name}', 'X'));
    expect(last.title).toBe(MESSAGES.fr[2][29][0].replaceAll('{name}', 'X'));
  });

  it('reste sur le dernier niveau au-delà, et sur le premier en dessous de 0', () => {
    const lastLevel = MESSAGES.fr.length - 1;
    expect(messageFor('X', 99, () => 0.3)).toEqual(messageFor('X', lastLevel, () => 0.3));
    expect(messageFor('X', -1, () => 0.3)).toEqual(messageFor('X', 0, () => 0.3));
  });
});

describe('messageFor en anglais', () => {
  it('pioche dans le jeu anglais selon la locale', () => {
    setLocale('en');
    const { title } = messageFor('X', 2, () => 0);
    expect(title).toBe(MESSAGES.en[2][0][0].replaceAll('{name}', 'X'));
    expect(title).not.toBe(MESSAGES.fr[2][0][0].replaceAll('{name}', 'X'));
  });
});

describe('notificationId', () => {
  const day = epochDay(new Date(2026, 9, 3));

  it('epochDay compte les jours locaux depuis 1970-01-01', () => {
    expect(epochDay(new Date(1970, 0, 1))).toBe(0);
    expect(epochDay(new Date(1970, 0, 2, 23, 59))).toBe(1);
    expect(epochDay(new Date(2026, 9, 3))).toBe(Math.round(Date.UTC(2026, 9, 3) / 86_400_000));
  });

  it('encode médicament, jour (modulo 1000) et niveau', () => {
    const id = notificationId(7, day, 2);
    expect(id).toBe(7 * 100_000 + (day % 1000) * 100 + 2);
    expect(Math.floor(id / 100_000)).toBe(7);
    expect(id % 100).toBe(2);
    // les relances d'un jour partagent la base id - id % 100
    expect(notificationId(7, day, 0)).toBe(id - 2);
  });

  it("n'a aucune collision sur 365 jours x 11 niveaux, même à cheval sur un multiple de 1000", () => {
    const start = 19_990; // franchit 20 000
    const ids = new Set<number>();
    for (let d = start; d < start + 365; d++) {
      for (let level = 0; level <= 10; level++) ids.add(notificationId(5, d, level));
    }
    expect(ids.size).toBe(365 * 11);
  });

  it('reste un int32 jusqu\'au numId maximal (21473)', () => {
    expect(notificationId(21_473, 999, 10)).toBeLessThan(2 ** 31);
    expect(notificationId(21_474, 999, 10)).toBeGreaterThan(2 ** 31 - 1);
  });
});

describe('planNotifications', () => {
  const now = () => new Date(2026, 9, 3, 8, 0);
  const levels = (list: Array<{ level: number }>, level: number) => list.filter((n) => n.level === level);

  it('médicament tous les 30 jours : un rappel par prise sur 365 jours', () => {
    const med = makeMed({
      maxRepeats: 0,
      frequency: { kind: 'interval', everyDays: 30, startDate: '2026-10-03' },
    });
    const plan = planNotifications([med], now());
    expect(plan).toHaveLength(13); // jours 0, 30, … 360
    expect(plan[0].date).toBe('2026-10-03');
    expect(plan.at(-1)!.date).toBe('2027-09-28');
    expect(plan.every((n) => n.level === 0)).toBe(true);
  });

  it('relances seulement pour les 7 prochaines prises', () => {
    const med = makeMed({
      maxRepeats: 2,
      frequency: { kind: 'interval', everyDays: 30, startDate: '2026-10-03' },
    });
    const plan = planNotifications([med], now());
    expect(levels(plan, 0)).toHaveLength(13);
    expect(levels(plan, 1)).toHaveLength(REPEAT_INTAKES);
    expect(levels(plan, 2)).toHaveLength(REPEAT_INTAKES);
    const withRepeats = new Set(plan.filter((n) => n.level > 0).map((n) => n.date));
    expect([...withRepeats].sort()).toEqual(plan.filter((n) => n.level === 0).slice(0, REPEAT_INTAKES).map((n) => n.date));
  });

  it("compte pour une prise du jour celle dont il ne reste que des relances", () => {
    vi.setSystemTime(new Date(2026, 9, 3, 10, 20));
    const plan = planNotifications([makeMed({ time: '10:00', maxRepeats: 2, repeatIntervalMin: 15 })], new Date());
    expect(plan.filter((n) => n.date === '2026-10-03').map((n) => n.level)).toEqual([2]);
  });

  it('ignore les jours déjà enregistrés, les médicaments désactivés et respecte la fréquence', () => {
    const log = { '2026-10-04': { status: 'skipped' as const, at: '' } };
    const plan = planNotifications(
      [
        makeMed({ maxRepeats: 0, frequency: { kind: 'weekdays', days: [1] }, log }),
        makeMed({ id: 'off', numId: 8, enabled: false }),
      ],
      now(),
    );
    expect(plan.every((n) => n.medId === 'med-1')).toBe(true);
    expect(plan.slice(0, 2).map((n) => n.date)).toEqual(['2026-10-05', '2026-10-12']);
    expect(plan).toHaveLength(52); // un lundi par semaine sur 365 jours
  });

  it('un médicament quotidien garde 365 rappels (relances comprises, sous le budget)', () => {
    const plan = planNotifications([makeMed({ maxRepeats: 3 })], now());
    expect(levels(plan, 0)).toHaveLength(365);
    expect(plan).toHaveLength(365 + 7 * 3);
  });

  it('respecte le budget global et garde les plus proches dans le temps', () => {
    const meds = [
      makeMed({ id: 'a', numId: 1, time: '09:00', maxRepeats: 3 }),
      makeMed({ id: 'b', numId: 2, time: '12:00', maxRepeats: 3 }),
      makeMed({ id: 'c', numId: 3, time: '18:30', maxRepeats: 3 }),
    ];
    const all = planNotifications(meds, now(), Infinity);
    const plan = planNotifications(meds, now());
    expect(all.length).toBeGreaterThan(MAX_NOTIFICATIONS);
    expect(plan).toHaveLength(MAX_NOTIFICATIONS);
    expect(plan).toEqual(all.slice(0, MAX_NOTIFICATIONS));
    const times = plan.map((n) => n.at.getTime());
    expect(times).toEqual([...times].sort((x, y) => x - y));
    expect(plan.at(-1)!.at.getTime()).toBeLessThanOrEqual(all[MAX_NOTIFICATIONS].at.getTime());
    // tous les médicaments sont représentés
    expect(new Set(plan.map((n) => n.medId))).toEqual(new Set(['a', 'b', 'c']));
  });

  it('produit des identifiants uniques, au schéma date absolue, entre médicaments', () => {
    const meds = [
      makeMed({ id: 'a', numId: 1, maxRepeats: 10 }),
      makeMed({ id: 'b', numId: 21_473, maxRepeats: 10 }),
    ];
    const plan = planNotifications(meds, now(), Infinity);
    expect(new Set(plan.map((n) => n.id)).size).toBe(plan.length);
    expect(Math.max(...plan.map((n) => n.id))).toBeLessThan(2 ** 31);
    for (const n of plan) {
      const med = meds.find((m) => m.id === n.medId)!;
      expect(n.id).toBe(notificationId(med.numId, epochDay(n.at), n.level));
      expect(Math.floor(n.id / 100_000)).toBe(med.numId);
    }
  });
});

describe('scheduleAll', () => {
  it('ne fait rien hors plateforme native', async () => {
    native.value = false;
    await scheduleAll([makeMed()]);
    expect(LocalNotifications.getPending).not.toHaveBeenCalled();
    expect(LocalNotifications.schedule).not.toHaveBeenCalled();
  });

  it('planifie rappel + relances aux bonnes heures, dans le canal v2', async () => {
    await scheduleAll([makeMed({ time: '10:00', maxRepeats: 2, repeatIntervalMin: 15 })]);
    const list = scheduled();
    expect(list).toHaveLength(365 + 7 * 2);

    const today = list.filter((n) => n.extra.date === '2026-10-03');
    expect(today.map((n) => [n.schedule.at.getHours(), n.schedule.at.getMinutes()])).toEqual([
      [10, 0],
      [10, 15],
      [10, 30],
    ]);
    expect(today.map((n) => n.extra.level)).toEqual([0, 1, 2]);
    expect(list.every((n) => n.extra.medId === 'med-1' && n.channelId === 'levo-reminders-v2')).toBe(true);
  });

  it("planifie tous les médicaments en un seul appel, dans la limite du budget", async () => {
    await scheduleAll([
      makeMed({ id: 'a', numId: 1, maxRepeats: 3 }),
      makeMed({ id: 'b', numId: 2, maxRepeats: 3 }),
      makeMed({ id: 'c', numId: 3, maxRepeats: 3 }),
    ]);
    expect(LocalNotifications.schedule).toHaveBeenCalledTimes(1);
    expect(scheduled()).toHaveLength(MAX_NOTIFICATIONS);
  });

  it("n'envoie rien pour un jour déjà pris ou ignoré", async () => {
    const log = {
      '2026-10-03': { status: 'taken' as const, at: '2026-10-03T07:00:00Z' },
      '2026-10-04': { status: 'skipped' as const, at: '2026-10-03T07:00:00Z' },
    };
    await scheduleAll([makeMed({ maxRepeats: 0, log })]);
    const dates = scheduled().map((n) => n.extra.date);
    expect(dates).not.toContain('2026-10-03');
    expect(dates).not.toContain('2026-10-04');
    expect(dates).toHaveLength(363);
  });

  it("annule toutes les notifications en attente avant de replanifier, et ne planifie rien si désactivé", async () => {
    LocalNotifications.getPending.mockResolvedValue({
      notifications: [{ id: notificationId(7, 100, 0) }, { id: notificationId(8, 100, 0) }],
    });
    await scheduleAll([makeMed({ enabled: false })]);
    expect(LocalNotifications.cancel).toHaveBeenCalledWith({
      notifications: [{ id: notificationId(7, 100, 0) }, { id: notificationId(8, 100, 0) }],
    });
    expect(LocalNotifications.schedule).not.toHaveBeenCalled();
  });

  it('ne retire des notifications affichées que celles devenues sans objet', async () => {
    const taken = { id: 1, extra: { medId: 'med-1', date: '2026-10-02' } };
    const stillDue = { id: 2, extra: { medId: 'med-1', date: '2026-10-01' } };
    const otherMed = { id: 3, extra: { medId: 'med-2', date: '2026-10-02' } };
    const orphan = { id: 4, extra: { medId: 'supprime', date: '2026-10-02' } };
    const foreign = { id: 5 };
    LocalNotifications.getDeliveredNotifications.mockResolvedValue({
      notifications: [taken, stillDue, otherMed, orphan, foreign],
    });
    const log = { '2026-10-02': { status: 'taken' as const, at: '' } };
    await scheduleAll([makeMed({ log }), makeMed({ id: 'med-2', numId: 8 })]);
    expect(LocalNotifications.removeDeliveredNotifications).toHaveBeenCalledWith({ notifications: [taken, orphan] });
  });

  it('retire toutes les notifications affichées du médicament modifié (clearShownFor)', async () => {
    const mine = { id: 1, extra: { medId: 'med-1', date: '2026-10-01' } };
    const other = { id: 2, extra: { medId: 'med-2', date: '2026-10-01' } };
    LocalNotifications.getDeliveredNotifications.mockResolvedValue({ notifications: [mine, other] });
    await scheduleAll([makeMed(), makeMed({ id: 'med-2', numId: 8 })], { clearShownFor: 'med-1' });
    expect(LocalNotifications.removeDeliveredNotifications).toHaveBeenCalledWith({ notifications: [mine] });
  });
});

describe('scheduleAll avec onlyIfChanged', () => {
  const pendingFromPlan = () => scheduled().map((n) => ({ id: n.id, schedule: { at: n.schedule.at.toISOString() } }));

  it('ne touche à rien si le plan est identique aux notifications en attente', async () => {
    const meds = [makeMed({ maxRepeats: 1 })];
    await scheduleAll(meds);
    LocalNotifications.getPending.mockResolvedValue({ notifications: pendingFromPlan() });
    LocalNotifications.cancel.mockClear();
    LocalNotifications.schedule.mockClear();

    await scheduleAll(meds, { onlyIfChanged: true });
    expect(LocalNotifications.cancel).not.toHaveBeenCalled();
    expect(LocalNotifications.schedule).not.toHaveBeenCalled();
  });

  it('replanifie si une date diffère, si une notification manque ou si une est en trop', async () => {
    const meds = [makeMed({ maxRepeats: 0 })];
    await scheduleAll(meds);
    const pending = pendingFromPlan();
    const check = async (list: unknown[]) => {
      LocalNotifications.getPending.mockResolvedValue({ notifications: list });
      LocalNotifications.schedule.mockClear();
      await scheduleAll(meds, { onlyIfChanged: true });
      expect(LocalNotifications.schedule).toHaveBeenCalledTimes(1);
    };
    await check([{ ...pending[0], schedule: { at: new Date(2026, 9, 3, 11, 0).toISOString() } }, ...pending.slice(1)]);
    await check(pending.slice(1));
    await check([...pending, { id: 999, schedule: { at: new Date(2030, 0, 1).toISOString() } }]);
  });

  it('retire quand même les notifications affichées devenues sans objet', async () => {
    const meds = [makeMed({ maxRepeats: 0, log: { '2026-10-02': { status: 'taken' as const, at: '' } } })];
    await scheduleAll(meds);
    const shown = { id: 1, extra: { medId: 'med-1', date: '2026-10-02' } };
    LocalNotifications.getPending.mockResolvedValue({ notifications: pendingFromPlan() });
    LocalNotifications.getDeliveredNotifications.mockResolvedValue({ notifications: [shown] });
    LocalNotifications.schedule.mockClear();
    await scheduleAll(meds, { onlyIfChanged: true });
    expect(LocalNotifications.removeDeliveredNotifications).toHaveBeenCalledWith({ notifications: [shown] });
    expect(LocalNotifications.schedule).not.toHaveBeenCalled();
  });
});

describe('cancelForMedication', () => {
  it('annule les notifications en attente de ce médicament seulement', async () => {
    LocalNotifications.getPending.mockResolvedValue({
      notifications: [{ id: notificationId(7, 100, 0) }, { id: notificationId(8, 100, 0) }],
    });
    await cancelForMedication({ id: 'med-1', numId: 7 });
    expect(LocalNotifications.cancel).toHaveBeenCalledWith({ notifications: [{ id: notificationId(7, 100, 0) }] });
  });

  it('retire aussi les notifications déjà affichées pour ce médicament', async () => {
    const mine = { id: 1, extra: { medId: 'med-1' } };
    const other = { id: 2, extra: { medId: 'autre' } };
    LocalNotifications.getDeliveredNotifications.mockResolvedValue({ notifications: [mine, other] });
    await cancelForMedication({ id: 'med-1', numId: 7 });
    expect(LocalNotifications.removeDeliveredNotifications).toHaveBeenCalledWith({ notifications: [mine] });
  });
});

describe('actions de notification', () => {
  type Listener = (event: { actionId: string; notification?: { extra?: Record<string, unknown> } | null }) => void;

  async function init() {
    const onOpen = vi.fn();
    const onResume = vi.fn();
    const onTaken = vi.fn();
    await setupNotifications();
    await initNotifications(onOpen, onResume, onTaken);
    const call = LocalNotifications.addListener.mock.calls.find(
      ([name]) => name === 'localNotificationActionPerformed',
    );
    return { onOpen, onTaken, listener: call?.[1] as Listener };
  }

  it("enregistre un type d'action contenant l'action « taken »", async () => {
    await init();
    expect(LocalNotifications.registerActionTypes).toHaveBeenCalledTimes(1);
    const { types } = LocalNotifications.registerActionTypes.mock.calls[0][0];
    expect(types).toHaveLength(1);
    expect(types[0].actions.map((a: { id: string }) => a.id)).toContain('taken');
  });

  it("n'enregistre rien hors plateforme native", async () => {
    native.value = false;
    await setupNotifications();
    await initNotifications(vi.fn(), vi.fn(), vi.fn());
    expect(LocalNotifications.registerActionTypes).not.toHaveBeenCalled();
  });

  it("chaque notification planifiée porte l'actionTypeId enregistré", async () => {
    await init();
    const [{ types }] = LocalNotifications.registerActionTypes.mock.calls[0];
    await scheduleAll([makeMed({ maxRepeats: 1 })]);
    const list = scheduled();
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((n) => n.actionTypeId === types[0].id)).toBe(true);
  });

  it("l'action « taken » appelle onTaken(medId, date) sans appeler onOpen", async () => {
    const { listener, onOpen, onTaken } = await init();
    listener({ actionId: 'taken', notification: { extra: { medId: 'med-1', date: '2026-10-03' } } });
    expect(onTaken).toHaveBeenCalledWith('med-1', '2026-10-03');
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('un clic simple appelle onOpen(medId) sans appeler onTaken', async () => {
    const { listener, onOpen, onTaken } = await init();
    listener({ actionId: 'tap', notification: { extra: { medId: 'med-1', date: '2026-10-03' } } });
    expect(onOpen).toHaveBeenCalledWith('med-1');
    expect(onTaken).not.toHaveBeenCalled();
  });

  it("ne plante pas si la notification ou ses extras sont absents", async () => {
    const { listener, onOpen, onTaken } = await init();
    expect(() => listener({ actionId: 'tap', notification: null })).not.toThrow();
    expect(() => listener({ actionId: 'taken' })).not.toThrow();
    expect(() => listener({ actionId: 'tap', notification: {} })).not.toThrow();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onTaken).not.toHaveBeenCalled();
  });

  it("ignore un medId qui n'est pas une chaîne", async () => {
    const { listener, onOpen, onTaken } = await init();
    listener({ actionId: 'tap', notification: { extra: { medId: { x: 1 } } } });
    listener({ actionId: 'taken', notification: { extra: { medId: 42, date: '2026-10-03' } } });
    expect(onOpen).not.toHaveBeenCalled();
    expect(onTaken).not.toHaveBeenCalled();
  });

  it("une date invalide n'appelle pas onTaken", async () => {
    const { listener, onTaken } = await init();
    for (const date of ['2026-13-45', '__proto__', '', 20261003, undefined]) {
      listener({ actionId: 'taken', notification: { extra: { medId: 'med-1', date } } });
    }
    expect(onTaken).not.toHaveBeenCalled();
  });
});

describe('canal de notification', () => {
  it("crée un canal v2 à visibilité privée et supprime l'ancien canal", async () => {
    await setupNotifications();
    expect(LocalNotifications.deleteChannel).toHaveBeenCalledWith({ id: 'levo-reminders' });
    expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'levo-reminders-v2', visibility: 0 }),
    );
  });

  it("démarre même si la suppression de l'ancien canal échoue", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    LocalNotifications.deleteChannel.mockRejectedValue(new Error('absent'));
    await expect(setupNotifications()).resolves.toBeUndefined();
    expect(LocalNotifications.createChannel).toHaveBeenCalled();
    expect(LocalNotifications.registerActionTypes).toHaveBeenCalled();
  });

  it("un échec de createChannel n'empêche pas registerActionTypes", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    LocalNotifications.createChannel.mockRejectedValue(new Error('boom'));
    await expect(setupNotifications()).resolves.toBeUndefined();
    expect(LocalNotifications.registerActionTypes).toHaveBeenCalled();
  });
});

describe("ordre d'initialisation", () => {
  it('registerActionTypes et createChannel précèdent schedule', async () => {
    await setupNotifications();
    await scheduleAll([makeMed()]);
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0];
    expect(order(LocalNotifications.registerActionTypes)).toBeLessThan(order(LocalNotifications.schedule));
    expect(order(LocalNotifications.createChannel)).toBeLessThan(order(LocalNotifications.schedule));
  });
});

describe('écouteurs de retour au premier plan', () => {
  afterEach(() => vi.restoreAllMocks());

  it('resume, appStateChange (actif) et visibilitychange (visible) appellent onResume', async () => {
    const onResume = vi.fn();
    await initNotifications(vi.fn(), onResume, vi.fn());
    const handler = (name: string) => App.addListener.mock.calls.find(([n]) => n === name)?.[1];

    handler('resume')();
    handler('appStateChange')({ isActive: true });
    expect(onResume).toHaveBeenCalledTimes(2);
    handler('appStateChange')({ isActive: false });
    expect(onResume).toHaveBeenCalledTimes(2);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(onResume).toHaveBeenCalledTimes(3);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(onResume).toHaveBeenCalledTimes(3);
  });

  it("l'échec d'un écouteur n'empêche pas les suivants", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    LocalNotifications.addListener.mockRejectedValue(new Error('boom'));
    await initNotifications(vi.fn(), vi.fn(), vi.fn());
    expect(App.addListener).toHaveBeenCalledWith('resume', expect.any(Function));
    expect(App.addListener).toHaveBeenCalledWith('appStateChange', expect.any(Function));
  });
});

describe('ensurePermissions', () => {
  it('renvoie false hors plateforme native', async () => {
    native.value = false;
    expect(await ensurePermissions()).toBe(false);
  });

  it("demande la permission puis l'alarme exacte si nécessaire", async () => {
    LocalNotifications.checkPermissions.mockResolvedValue({ display: 'prompt' });
    LocalNotifications.requestPermissions.mockResolvedValue({ display: 'granted' });
    LocalNotifications.checkExactNotificationSetting.mockResolvedValue({ exact_alarm: 'denied' });
    expect(await ensurePermissions()).toBe(true);
    expect(LocalNotifications.changeExactNotificationSetting).toHaveBeenCalled();
  });

  it("s'arrête si la permission est refusée", async () => {
    LocalNotifications.checkPermissions.mockResolvedValue({ display: 'denied' });
    LocalNotifications.requestPermissions.mockResolvedValue({ display: 'denied' });
    expect(await ensurePermissions()).toBe(false);
    expect(LocalNotifications.checkExactNotificationSetting).not.toHaveBeenCalled();
  });
});
