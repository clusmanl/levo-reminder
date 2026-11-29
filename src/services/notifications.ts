import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { LocalNotifications, type PendingLocalNotificationSchema } from '@capacitor/local-notifications';
import { addDays, dateKey, isDateKey, isDue, type Medication } from '@/models/medication';
import { locale, t } from '@/i18n';
import { MESSAGES } from './notificationMessages';

const CHANNEL_ID = 'levo-reminders-v2';
// Ancien canal (visibilité publique) : supprimé au démarrage, le nom ne doit pas s'afficher sur l'écran verrouillé.
const LEGACY_CHANNEL_ID = 'levo-reminders';
const ACTION_TYPE_ID = 'levo-intake';
const ACTION_TAKEN = 'taken';

/** Horizon de planification, en jours (re-planifié à chaque ouverture de l'app). */
export const HORIZON_DAYS = 365;
/**
 * Budget global de notifications en attente, tous médicaments confondus. Android limite
 * à ~500 alarmes par appli ; on garde de la marge. Les plus proches dans le temps sont servies d'abord.
 */
export const MAX_NOTIFICATIONS = 400;
/** Seules les N prochaines prises de chaque médicament reçoivent des relances ; les suivantes, le rappel seul. */
export const REPEAT_INTAKES = 7;

/*
 * Identifiant = numId * 100000 + (jourDepuisEpoch % 1000) * 100 + niveau.
 *  - jourDepuisEpoch : jours locaux depuis 1970-01-01 ; 1000 > 365 jours d'horizon, donc aucune collision
 *    pour un même médicament. Le code natif (TakenActionReceiver) retrouve les relances d'un jour
 *    avec id - id % 100.
 *  - niveau : 0 = rappel, 1..10 = relances (< 100).
 *  - Int32 : le plus grand id possible est numId * 100000 + 99910, donc numId <= 21473 (MAX_NUM_ID dans repository.ts).
 *  - Annuler un médicament : Math.floor(id / ID_MED) === numId.
 */
const ID_MED = 100_000;
const ID_DAY = 100;
const ID_DAY_MODULO = 1000;

const native = () => Capacitor.isNativePlatform();

/* ---------- messages de plus en plus insistants ---------- */

/** Tire au hasard un message du niveau d'insistance donné (borné au dernier niveau). */
export function messageFor(
  name: string,
  level: number,
  random: () => number = Math.random,
): { title: string; body: string } {
  const pool = MESSAGES[locale][Math.min(Math.max(level, 0), MESSAGES[locale].length - 1)];
  const [title, body] = pool[Math.floor(random() * pool.length)];
  const fill = (text: string) => text.replaceAll('{name}', name);
  return { title: fill(title), body: fill(body) };
}

/* ---------- plan de notifications (logique pure) ---------- */

/** Jours locaux écoulés depuis 1970-01-01 pour la date (locale) donnée. */
export function epochDay(d: Date): number {
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

export function notificationId(numId: number, day: number, level: number): number {
  return numId * ID_MED + (day % ID_DAY_MODULO) * ID_DAY + level;
}

export interface PlannedNotification {
  id: number;
  medId: string;
  name: string;
  /** Jour de la prise (YYYY-MM-DD). */
  date: string;
  level: number;
  at: Date;
}

/**
 * Notifications à planifier pour l'ensemble des médicaments.
 * - Rappel (niveau 0) pour toutes les prises de l'horizon (jour dû, sans entrée au journal).
 * - Relances seulement pour les REPEAT_INTAKES prochaines prises de chaque médicament.
 * - Au-delà de `budget`, on ne garde que les notifications les plus proches dans le temps.
 */
export function planNotifications(
  meds: Medication[],
  now: Date = new Date(),
  budget: number = MAX_NOTIFICATIONS,
): PlannedNotification[] {
  const candidates: PlannedNotification[] = [];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  for (const med of meds) {
    if (!med.enabled) continue;
    const [hh, mm] = med.time.split(':').map(Number);
    let intakes = 0; // prises à venir déjà rencontrées pour ce médicament

    for (let offset = 0; offset < HORIZON_DAYS; offset++) {
      const day = addDays(today, offset);
      const key = dateKey(day);
      if (!isDue(med, key) || med.log[key]) continue;

      const day0 = epochDay(day);
      let counted = false;
      for (let level = 0; level <= med.maxRepeats; level++) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm + level * med.repeatIntervalMin);
        if (at.getTime() <= now.getTime()) continue;
        if (!counted) {
          counted = true;
          intakes++;
        }
        if (level > 0 && intakes > REPEAT_INTAKES) break;
        candidates.push({ id: notificationId(med.numId, day0, level), medId: med.id, name: med.name, date: key, level, at });
      }
    }
  }

  candidates.sort((a, b) => a.at.getTime() - b.at.getTime() || a.id - b.id);
  return candidates.slice(0, Math.max(0, budget));
}

/* ---------- API ---------- */

export async function ensurePermissions(): Promise<boolean> {
  if (!native()) return false;
  let { display } = await LocalNotifications.checkPermissions();
  if (display !== 'granted') {
    ({ display } = await LocalNotifications.requestPermissions());
  }
  if (display !== 'granted') return false;

  // Android 12+ : les alarmes exactes demandent une autorisation à part.
  try {
    const { exact_alarm } = await LocalNotifications.checkExactNotificationSetting();
    if (exact_alarm !== 'granted') await LocalNotifications.changeExactNotificationSetting();
  } catch {
    /* non supporté sur cette version d'Android */
  }
  return true;
}

/** Exécute une étape d'initialisation : un échec est journalisé (sans donnée) et n'empêche pas les suivantes. */
async function attempt(step: string, fn: () => unknown) {
  try {
    await fn();
  } catch (e) {
    console.error(`Notifications : étape « ${step} » échouée`, e);
  }
}

/**
 * Canal et types d'action, À FAIRE AVANT TOUTE PLANIFICATION : le plugin lit les actions du type
 * (bouton « Pris ») au moment de schedule(), pas au moment où la notification s'affiche.
 */
export async function setupNotifications() {
  if (!native()) return;

  // Contenu masqué sur l'écran verrouillé (visibility 0 = PRIVATE) ; nouvel id car un canal existant ne se modifie pas.
  await attempt('deleteChannel', () => LocalNotifications.deleteChannel({ id: LEGACY_CHANNEL_ID }));
  await attempt('createChannel', () =>
    LocalNotifications.createChannel({
      id: CHANNEL_ID,
      name: t.notifications.channelName,
      description: t.notifications.channelDescription,
      importance: 5,
      visibility: 0,
      vibration: true,
    }),
  );

  // Bouton « Pris » directement dans la notification.
  await attempt('registerActionTypes', () =>
    LocalNotifications.registerActionTypes({
      types: [{ id: ACTION_TYPE_ID, actions: [{ id: ACTION_TAKEN, title: t.notifications.takenAction, foreground: false }] }],
    }),
  );
}

/**
 * Écouteurs : clic / bouton « Pris » et retours au premier plan (resume, appStateChange, visibilitychange :
 * ils arrivent souvent ensemble, `onResume` doit donc être peu coûteux et idempotent).
 */
export async function initNotifications(
  onOpen: (medId: string) => void,
  onResume: () => void,
  onTaken: (medId: string, date: string) => void = () => {},
) {
  if (!native()) return;

  await attempt('actionListener', () =>
    LocalNotifications.addListener('localNotificationActionPerformed', (event) => {
      // Les extras viennent d'un intent : on ne leur fait pas confiance.
      const extra = event.notification?.extra as Record<string, unknown> | undefined;
      const medId = extra?.medId;
      if (typeof medId !== 'string' || !medId) return;
      const date = extra?.date;
      if (event.actionId === ACTION_TAKEN && isDateKey(date)) onTaken(medId, date);
      else onOpen(medId);
    }),
  );

  await attempt('appResume', () => App.addListener('resume', onResume));
  await attempt('appStateChange', () =>
    App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) onResume();
    }),
  );
  await attempt('visibilitychange', () =>
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') onResume();
    }),
  );
}

async function pendingIdsFor(numId: number): Promise<number[]> {
  const { notifications } = await LocalNotifications.getPending();
  return notifications.map((n) => n.id).filter((id) => Math.floor(id / ID_MED) === numId);
}

/** Annule les notifications à venir ET retire celles déjà affichées. */
export async function cancelForMedication(med: Pick<Medication, 'id' | 'numId'>) {
  if (!native()) return;
  const ids = await pendingIdsFor(med.numId);
  if (ids.length) await LocalNotifications.cancel({ notifications: ids.map((id) => ({ id })) });

  const { notifications } = await LocalNotifications.getDeliveredNotifications();
  const shown = notifications.filter((n) => n.extra?.medId === med.id);
  if (shown.length) await LocalNotifications.removeDeliveredNotifications({ notifications: shown });
}

export interface ScheduleOptions {
  /** Ne touche aux notifications en attente que si le plan calculé diffère (mêmes id + date = rien à faire). */
  onlyIfChanged?: boolean;
  /** Médicament modifié : ses notifications déjà affichées sont retirées (celles des autres sont laissées en place). */
  clearShownFor?: string;
}

/**
 * Re-planifie les notifications de TOUS les médicaments (le budget est global).
 * Les replanifications s'enchaînent : sinon « Pris » et la reprise de l'app s'entremêlent.
 */
export function scheduleAll(meds: Medication[], options: ScheduleOptions = {}): Promise<void> {
  const run = queue.then(() => doScheduleAll(meds, options));
  queue = run.catch(() => {});
  return run;
}

let queue: Promise<void> = Promise.resolve();

/** Même ensemble d'(id, date) entre le plan et les notifications en attente (getPending renvoie schedule.at). */
function samePlan(plan: PlannedNotification[], pending: PendingLocalNotificationSchema[]): boolean {
  if (plan.length !== pending.length) return false;
  const wanted = new Set(plan.map((p) => `${p.id}@${p.at.getTime()}`));
  return pending.every((n) => {
    const at = n.schedule?.at ? new Date(n.schedule.at).getTime() : NaN;
    return wanted.has(`${n.id}@${at}`);
  });
}

async function doScheduleAll(meds: Medication[], { clearShownFor, onlyIfChanged }: ScheduleOptions) {
  if (!native()) return;

  const { notifications: pending } = await LocalNotifications.getPending();

  // Affichées : on ne retire que celles devenues sans objet (prise enregistrée, médicament supprimé,
  // désactivé ou modifié), pas celles des autres jours ou médicaments.
  const byId = new Map(meds.map((m) => [m.id, m]));
  const { notifications: delivered } = await LocalNotifications.getDeliveredNotifications();
  const stale = delivered.filter((n) => {
    const medId = n.extra?.medId;
    if (typeof medId !== 'string') return false;
    const med = byId.get(medId);
    if (!med || !med.enabled || medId === clearShownFor) return true;
    const date = n.extra?.date;
    return isDateKey(date) && Object.hasOwn(med.log, date);
  });
  if (stale.length) await LocalNotifications.removeDeliveredNotifications({ notifications: stale });

  const plan = planNotifications(meds);
  if (onlyIfChanged && samePlan(plan, pending)) return;

  if (pending.length) await LocalNotifications.cancel({ notifications: pending.map((n) => ({ id: n.id })) });
  if (!plan.length) return;
  await LocalNotifications.schedule({
    notifications: plan.map((p) => {
      const { title, body } = messageFor(p.name, p.level);
      return {
        id: p.id,
        title,
        body,
        channelId: CHANNEL_ID,
        actionTypeId: ACTION_TYPE_ID,
        schedule: { at: p.at, allowWhileIdle: true },
        extra: { medId: p.medId, date: p.date, level: p.level },
      };
    }),
  });
}
