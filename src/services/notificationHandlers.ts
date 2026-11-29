import { isDateKey, type IntakeStatus, type Medication } from '@/models/medication';

interface HandlerStore {
  get(id: string): Medication | undefined;
  setIntake(id: string, day: string, status: IntakeStatus | null): Promise<void>;
}

/**
 * Réactions aux actions sur une notification. Les extras d'une notification peuvent être falsifiés
 * (intent) : on ne navigue ni n'écrit que pour un médicament connu et une date valide.
 */
export function createNotificationHandlers(store: HandlerStore, navigate: (path: string) => unknown) {
  return {
    // Clic sur une notification → page du médicament concerné.
    onOpen(medId: string) {
      if (!store.get(medId)) return;
      navigate(`/medication/${encodeURIComponent(medId)}`);
    },
    // Bouton « Pris » : normalement traité par TakenActionReceiver (patch du plugin), qui n'envoie plus
    // l'événement au JS. Filet de sécurité si le patch n'est pas appliqué (le plugin ouvre alors l'appli et
    // émet l'action). Rien à faire si le jour est déjà enregistré.
    onTaken(medId: string, date: string) {
      const med = store.get(medId);
      if (!med || !isDateKey(date) || Object.hasOwn(med.log, date)) return;
      store.setIntake(medId, date, 'taken').catch(console.error);
    },
  };
}
