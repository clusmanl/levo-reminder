# Levo Reminder

Application Android de rappels de prise de médicaments. Ionic 8, Vue 3, Capacitor.

## Fonctionnalités

- Ajout et suppression de rappels ; une page générique par médicament, renommable en touchant son titre
- Fréquence : tous les jours, certains jours de la semaine, ou tous les N jours
- Notification locale à l'heure choisie ; un clic ouvre la page du médicament
- Relances si la notification est ignorée (nombre et délai réglables par médicament), avec des messages de plus en plus insistants
- Coche : enregistre la prise ; croix : ignore le rappel. Les relances du jour s'arrêtent dans les deux cas
- Bouton « Pris » dans la notification : enregistre la prise sans ouvrir l'appli (voir « Bouton Pris en arrière-plan »)
- Calendrier de suivi (pris / ignoré / oublié), modifiable en touchant un jour
- Interface et notifications en français ou en anglais, selon la langue de l'appareil

Les données sont stockées localement sur l'appareil.

## Scripts

| Commande | Rôle |
| --- | --- |
| `npm run dev` | Serveur de développement (navigateur ; les notifications ne fonctionnent que sur Android) |
| `npm run build` | Vérification des types et build de production |
| `npm run test:unit` | Tests unitaires (Vitest) |
| `npm run lint` | ESLint |
| `npm run icons` | Régénère le logo (PNG, favicon, icônes Android et icône de notification) à partir de `resources/` |
| `npx cap sync android` | Copie le build web dans le projet Android |
| `npx cap open android` | Ouvre le projet dans Android Studio (JDK 17+ et Android SDK requis) |

## Architecture

- `src/models/medication.ts` : types, dates, fréquences
- `src/i18n/` : textes de l'interface en français (`fr.ts`, référence) et en anglais (`en.ts`), langue détectée au démarrage
- `src/services/repository.ts` : stockage derrière l'interface `MedicationRepository` (point d'extension pour une synchronisation cloud)
- `src/services/notifications.ts` : planification globale (voir ci-dessous), replanifiée à chaque ouverture et à chaque modification
- `src/services/notificationHandlers.ts` : réactions (validées) au clic et au bouton « Pris » d'une notification
- `src/services/notificationMessages.ts` : messages de notification (30 par niveau d'insistance et par langue, de plus en plus insultants, tirés au hasard ; jeu anglais dans `notificationMessages.en.ts`)
- `src/stores/medications.ts` : état et actions
- `src/theme/` : `variables.css` (jetons de couleur) et `overrides.css` (surcharges des composants Ionic)
- `src/views/`, `src/components/` : interface
- `resources/` : sources du logo (SVG) et icône de notification Android ; `scripts/generate-icons.mjs` produit les icônes
- `tests/unit/` : tests unitaires
- `android/` : projet Android, versionné (manifeste durci, `TakenActionReceiver`, règles de sauvegarde) ; `npx cap sync android` en régénère une partie
- `patches/` : correctifs appliqués aux dépendances par `patch-package`

## Planification des notifications

- Horizon de 365 jours : un rappel (niveau 0) pour chaque prise, c'est-à-dire chaque jour dû sans entrée au journal. Un médicament « tous les 30 jours » a donc ses rappels pour l'année.
- Les relances ne sont planifiées que pour les 7 prochaines prises de chaque médicament.
- Android limite à environ 500 alarmes en attente par appli : un budget global de 400 notifications (`MAX_NOTIFICATIONS`) est partagé entre tous les médicaments, les plus proches dans le temps étant servies d'abord. La planification est donc globale (`scheduleAll`) : toute modification replanifie l'ensemble, en file.
- Identifiant de notification : `numId * 100000 + (jourDepuisEpoch % 1000) * 100 + niveau`. Le code natif retrouve ainsi les relances d'un jour (`id - id % 100`). `numId` est limité à 21473 pour rester dans un Int32.
- Les notifications masquent leur contenu sur l'écran verrouillé (canal `levo-reminders-v2`, visibilité privée).

## Ordre d'initialisation (`src/main.ts`)

1. `setupNotifications()` : canal et types d'action (bouton « Pris »). À faire **avant** toute planification : le plugin lit les actions du type au moment de `schedule()`, sinon les notifications du premier lancement n'ont pas le bouton.
2. `store.init()` : lecture du stockage puis planification (seulement si le plan diffère des notifications en attente).
3. `initNotifications()` : écouteurs (clic, bouton « Pris », retours au premier plan : `resume`, `appStateChange`, `visibilitychange`).

Le stockage a deux écrivains (le store et `TakenActionReceiver`) : toutes les opérations du store passent par une file unique et chaque modification relit le stockage avant de s'appliquer, pour ne pas écraser une prise enregistrée en arrière-plan.

## Bouton « Pris » en arrière-plan

Le plugin `@capacitor/local-notifications` ouvre toujours l'appli depuis un bouton d'action. Le correctif `patches/@capacitor+local-notifications+8.3.1.patch` fait pointer l'action `taken` vers un `BroadcastReceiver` de l'appli (`TakenActionReceiver`, non exporté) au lieu d'une activité. Le receiver écrit la prise dans le stockage local (SharedPreferences `CapacitorStorage`, clé `levo-reminder-data`, même format que le store), annule les alarmes et les copies persistées par le plugin pour les relances du jour, puis retire les notifications affichées. Au retour au premier plan, le store relit le stockage (`reload`) et ne replanifie que si le plan a changé. Le même correctif demande le déverrouillage de l'appareil pour valider « Pris » (Android 12+) et ajoute une version publique de la notification, sans nom de médicament, pour l'écran verrouillé (texte : ressource Android `levo_public_reminder`, EN et FR dans `android/app/src/main/res/values*/strings.xml`).

## Correctifs de dépendances (patch-package)

`patch-package` s'exécute au `npm install` (script `postinstall`, avec `--error-on-fail` : un correctif qui ne s'applique plus fait échouer l'installation). La version de `@capacitor/local-notifications` est épinglée (sans `^`) car le correctif est lié à cette version exacte. Après une montée de version du plugin, vérifier que le correctif s'applique encore et régénérer le fichier (le nom contient la version) :

```
npx patch-package @capacitor/local-notifications
```

Si `node_modules/@capacitor/local-notifications/android/build` existe (build Gradle), `patch-package` échoue sur les chemins trop longs de Windows : supprimer ce dossier de build avant de régénérer.
