import { computed, ref } from 'vue';
import {
  clone,
  isDateKey,
  type IntakeStatus,
  type Medication,
  type MedicationDraft,
} from '@/models/medication';
import { LocalRepository, type MedicationRepository } from '@/services/repository';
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

async function persist() {
  await repository.save({ version: 1, nextNumId, medications: medications.value });
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function load() {
  const data = await repository.load();
  medications.value = data.medications;
  nextNumId = data.nextNumId;
  ready = true;
}

export function useMedications() {
  async function init() {
    if (ready) return;
    await load();
    await scheduleAll(medications.value);
  }

  /** Relit le stockage (TakenActionReceiver a pu y écrire en arrière-plan) puis replanifie. */
  async function reload() {
    await load();
    await scheduleAll(medications.value);
  }

  function get(id: string): Medication | undefined {
    return medications.value.find((m) => m.id === id);
  }

  // Toute modification replanifie l'ensemble : le budget de notifications est partagé entre médicaments.
  async function add(draft: MedicationDraft): Promise<Medication> {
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
  }

  async function update(id: string, draft: MedicationDraft) {
    const med = get(id);
    if (!med) return;
    Object.assign(med, clone(draft));
    await persist();
    await scheduleAll(medications.value, { clearShownFor: med.id });
  }

  async function remove(id: string) {
    const med = get(id);
    if (!med) return;
    await cancelForMedication(med);
    medications.value = medications.value.filter((m) => m.id !== id);
    await persist();
    await scheduleAll(medications.value); // le budget libéré profite aux autres médicaments
  }

  /** status = null efface l'enregistrement du jour. Une clé de date invalide est ignorée. */
  async function setIntake(id: string, day: string, status: IntakeStatus | null) {
    const med = get(id);
    if (!med || !isDateKey(day)) return;
    if (status) med.log[day] = { status, at: new Date().toISOString() };
    else delete med.log[day];
    await persist();
    await scheduleAll(medications.value);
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
