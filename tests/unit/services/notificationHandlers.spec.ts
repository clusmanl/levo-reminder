import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newDraft, type Medication } from '@/models/medication';
import { createNotificationHandlers } from '@/services/notificationHandlers';

const med = (log: Medication['log'] = {}): Medication => ({
  ...newDraft(),
  id: 'med-1',
  numId: 1,
  name: 'Lévo',
  createdAt: '',
  log,
});

const store = { get: vi.fn(), setIntake: vi.fn() };
const navigate = vi.fn();
const { onOpen, onTaken } = createNotificationHandlers(store, navigate);

beforeEach(() => {
  store.get.mockReset().mockImplementation((id: string) => (id === 'med-1' ? med() : undefined));
  store.setIntake.mockReset().mockResolvedValue(undefined);
  navigate.mockReset();
});

describe('onOpen', () => {
  it('navigue vers la page du médicament connu', () => {
    onOpen('med-1');
    expect(navigate).toHaveBeenCalledWith('/medication/med-1');
  });

  it('ne navigue pas pour un médicament inconnu', () => {
    onOpen('inconnu');
    onOpen('../../admin');
    expect(navigate).not.toHaveBeenCalled();
  });

  it("encode l'id dans l'URL", () => {
    store.get.mockReturnValue({ ...med(), id: 'a/b?c#d' });
    onOpen('a/b?c#d');
    expect(navigate).toHaveBeenCalledWith('/medication/a%2Fb%3Fc%23d');
  });
});

describe('onTaken', () => {
  it('enregistre la prise', () => {
    onTaken('med-1', '2026-10-03');
    expect(store.setIntake).toHaveBeenCalledWith('med-1', '2026-10-03', 'taken');
  });

  it("n'écrit rien pour une date invalide", () => {
    for (const date of ['2026-13-45', '__proto__', '', 'x']) onTaken('med-1', date);
    expect(store.setIntake).not.toHaveBeenCalled();
  });

  it("n'écrit rien pour un médicament inconnu", () => {
    onTaken('inconnu', '2026-10-03');
    expect(store.setIntake).not.toHaveBeenCalled();
  });

  it('ne réécrit pas une prise déjà enregistrée (par le receiver natif)', () => {
    store.get.mockReturnValue(med({ '2026-10-03': { status: 'taken', at: '2026-10-03T07:00:00.000Z' } }));
    onTaken('med-1', '2026-10-03');
    expect(store.setIntake).not.toHaveBeenCalled();
  });

  it("journalise une erreur d'écriture sans lever d'exception", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.setIntake.mockRejectedValue(new Error('disque plein'));
    expect(() => onTaken('med-1', '2026-10-03')).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
