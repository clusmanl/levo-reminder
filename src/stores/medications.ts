import { computed, ref } from 'vue';
import {
  clone,
  isDateKey,
  type IntakeStatus,
  type Medication,
  type MedicationDraft,
} from '@/models/medication';
import { LocalRepository, MAX_NUM_ID, type MedicationRepository } from '@/services/repository';
import {
  cancelForMedication,
  ensurePermissions,
  scheduleAll,
} from '@/services/notifications';

// Seule implémentation du stockage ; une synchronisation cloud ajoutera la sienne ici.
const repository: MedicationRepository = new LocalRepository();

const medications = ref<Medication[]>([]);
let nextNumId = 1;
let ready = false;

/*
 * Le stockage a un second écrivain : TakenActionReceiver (bouton « Pris », appli au premier plan ou non).
 * Toutes les opérations passent donc par une file unique, et chaque mutation relit le stockage avant de
 * l’appliquer : sinon le persist() suivant réécrirait un état périmé et effacerait la prise native.
 */
let queue: Promise<unknown> = Promise.resolve();
let pendingReload: Promise<void> | null = null;

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

async function persist() {
  await repository.save({ version: 1, nextNumId, medications: medications.value });
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function load() {
  const data = await repository.load();
  // Le dépôt renvoie des données vides s’il ne peut pas lire : ne pas écraser l’état connu (le prochain
  // persist() effacerait tout). Supprimer le dernier médicament passe par persist(), donc le stockage n’est
  // jamais légitimement vide alors que la mémoire ne l’est pas.
  if (!data.medications.length && medications.value.length) return;
  medications.value = data.medications;
  nextNumId = data.nextNumId;
  ready = true;
}

export function useMedications() {
  async function init() {
    if (ready) return;
    await enqueue(async () => {
      await load();
      await scheduleAll(medications.value, { onlyIfChanged: true });
    });
  }

  /**
   * Relit le stockage (TakenActionReceiver a pu y écrire) puis replanifie si le plan a changé.
   * Plusieurs événements de retour au premier plan arrivent d’affilée : ceux qui attendent en file partagent un seul rechargement.
   */
  function reload(): Promise<void> {
    if (pendingReload) return pendingReload;
    const run = enqueue(async () => {
      pendingReload = null;
      await load();
      await scheduleAll(medications.value, { onlyIfChanged: true });
    });
    pendingReload = run;
    return run;
  }

  function get(id: string): Medication | undefined {
    return medications.value.find((m) => m.id === id);
  }

  // Toute modification replanifie l’ensemble : le budget de notifications est partagé entre médicaments.
  function add(draft: MedicationDraft): Promise<Medication> {
    return enqueue(async () => {
      await load();
      if (nextNumId > MAX_NUM_ID) {
        throw new Error(`Nombre maximal de médicaments atteint (${MAX_NUM_ID}).`);
      }
      const med: Medication = {
        ...clone(draft),
        id: newId(),
        numId: nextNumId++,
        createdAt: new Date().toISOString(),
        log: {},
      };
      medications.value.push(med);
      await persist();
      await ensurePermissions();
      await scheduleAll(medications.value);
      return med;
    });
  }

  // N’applique que les champs du brouillon : le journal (log) vient du stockage et n’est jamais écrasé.
  function update(id: string, draft: MedicationDraft): Promise<void> {
    return enqueue(async () => {
      await load();
      const med = get(id);
      if (!med) return;
      Object.assign(med, clone(draft));
      await persist();
      await scheduleAll(medications.value, { clearShownFor: med.id });
    });
  }

  function remove(id: string): Promise<void> {
    return enqueue(async () => {
      await load();
      const med = get(id);
      if (!med) return;
      await cancelForMedication(med);
      medications.value = medications.value.filter((m) => m.id !== id);
      await persist();
      await scheduleAll(medications.value); // le budget libéré profite aux autres médicaments
    });
  }

  /** status = null efface l’enregistrement du jour. Une clé de date invalide est ignorée. */
  function setIntake(id: string, day: string, status: IntakeStatus | null): Promise<void> {
    return enqueue(async () => {
      if (!isDateKey(day)) return;
      await load();
      const med = get(id);
      if (!med) return;
      if (status) med.log[day] = { status, at: new Date().toISOString() };
      else delete med.log[day];
      await persist();
      await scheduleAll(medications.value);
    });
  }

  return {
    medications: computed(() => medications.value),
    init,
    reload,
    rescheduleAll: () => scheduleAll(medications.value),
    get,
    add,
    update,
    remove,
    setIntake,
  };
}
