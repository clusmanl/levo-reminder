# Historique du projet

Résumé des sessions de travail, du plus ancien au plus récent.

## Session 1 : création et mise en forme (septembre – octobre 2026)

### Création
- Projet Ionic 8 + Vue 3 + Capacitor 8 (Android), créé dans « Levo Reminder ».
- Fonctionnalités : ajout/suppression de rappels, page générique par médicament, fréquence (tous les jours, certains jours, tous les N jours), notification locale avec relances de plus en plus insistantes (nombre et délai réglables), coche (pris) / croix (ignoré), calendrier de suivi.
- Stockage local derrière l'interface `MedicationRepository` (point d'extension pour un futur cloud).
- Notifications : fenêtre glissante de 14 jours, replanifiée à chaque ouverture de l'app ; clic sur la notification → page du médicament.

### Apparence
- Thème beige partout ; cartes plus claires (`--levo-card`) ; couleur principale brune ; rouge de la croix partagé avec le bouton de suppression (bordure 3 px) ; couleurs de la coche et de la croix réglables dans `variables.css`.
- Champs (`ion-input`, `ion-select`) en contour arrondi, alignés ; slider, toggle et bouton + accordés au thème.
- Titre du header de la page médicament aligné à gauche ; barre de navigation Android masquée (`SystemBars`).
- Logo : gélule bicolore et étincelles dorées. Sources dans `resources/`, génération des icônes Android (classique, adaptative, notification monochrome) par `npm run icons`.
- Styles rangés : `variables.css` (jetons) et `overrides.css` (surcharges Ionic), rendu vérifié identique avant/après.

### Fonctionnalités ajoutées en cours de route
- Messages de notification extraits dans `notificationMessages.ts` : 7 niveaux × 30 messages, tirés au hasard ; niveaux 1 à 6 de plus en plus insultants (choix assumé de l'utilisateur).
- Renommage d'un médicament en touchant son titre (validé quand le champ perd le focus, Échap annule).

### Qualité et workflow
- Nettoyage (dépendances inutiles, tests du starter) et 57 tests unitaires Vitest (modèle, stockage, notifications, store, calendrier, formulaire, barres système).
- Travail d'abord par pull requests (trois fusionnées par l'utilisateur), puis, à sa demande, commits directs sur `master` ; l'utilisateur pousse lui-même (l'authentification GitHub n'est pas disponible dans l'environnement de l'assistant).

### Points d'attention techniques
- `structuredClone` échoue sur les proxys réactifs de Vue : on utilise `clone()` (JSON).
- (Session 1) Le dossier `android/` n'était pas versionné ; il l'est depuis la session 2.
- (Session 1) Aucun Android SDK sur la machine ; installé depuis.

## Sous-agents (fin de session 1)
- Les quatre agents du projet Blog (`coder`, `proof-reader`, `security-reviewer`, `tester`) ont été recopiés dans `.claude/agents/`, adaptés à la stack du projet (commités en session 2).
- Difficulté : la session en cours ne les chargeait pas (liste des agents fixée au démarrage). Ils seront disponibles dans une nouvelle session ouverte dans ce dossier.

## Session 2 : publication, traductions et notifications en arrière-plan (octobre – novembre 2026)

### Fonctionnalités
- Confirmation avant de désactiver un rappel (la suppression avait déjà la sienne).
- Interface et notifications en français et en anglais selon la langue de l'appareil (`src/i18n/`, 7 × 30 messages anglais originaux).
- Rappels planifiés sur 365 jours, raisonnés en prises : rappel principal pour toutes les prises, relances pour les 7 prochaines, budget global de 400 alarmes (limite Android d'environ 500), priorité aux plus proches. Identifiants fondés sur la date absolue.
- Bouton « Pris » traité en natif sans ouvrir l'application : `TakenActionReceiver.java` écrit la prise dans le stockage, annule les relances du jour (alarmes et copie persistée du plugin) et retire la notification. Le plugin `@capacitor/local-notifications` est modifié par `patch-package` (version épinglée 8.3.1, `--error-on-fail`).
- Le store sérialise ses opérations et relit le stockage avant chaque mutation, pour ne pas écraser une prise écrite par le code natif.

### Sécurité et confidentialité
- Audit par `security-reviewer`, corrections appliquées : canal de notification privé avec version publique sans nom de médicament, validation des données chargées, démarrage robuste, contrôle des extras de notification, CSP, `allowBackup="false"` et exclusion des données de la sauvegarde et du transfert d'appareil, plus de permission `INTERNET`.
- Messages de relance relus : retrait des insultes visant un handicap ou une maladie (surdité, santé mentale, « crétin des Alpes »).
- Aucune vulnérabilité dans les dépendances embarquées ; restent des alertes dans l'outillage (`@capacitor/assets` 3, eslint 8) qui demandent des montées de version majeures.

### Publication
- Play Console : fiche FR/EN, visuels, politique de confidentialité (`docs/`, GitHub Pages) et guide des réponses (`store/`). Le test fermé (12 testeurs pendant 14 jours) bloque la mise en production : pas de testeurs pour l'instant.
- Alternative retenue : APK signé sur GitHub Releases (et Obtainium pour les mises à jour). Version 1.1.0 taguée, puis 1.1.1.

### Points d'attention techniques
- Le dossier `android/` est versionné (code natif, manifeste durci). Clés de signature (`*.jks`, `*.keystore`) exclues de git ; le keystore reste à la racine du projet, à déplacer et sauvegarder.
- Gradle refuse le JDK 25 du `PATH` : compiler avec `JAVA_HOME=C:\Users\clusm\.jdks\ms-21.0.12.1` (Android Studio utilise son propre JDK).
- `npx patch-package` échoue dans le dépôt si le dossier `node_modules/@capacitor/local-notifications/android/build` existe (chemins trop longs sous Windows) ; le patch se régénère par `git diff --no-index`.
- Le plugin construit les notifications au moment de la planification : le canal et les types d'action doivent être créés avant toute planification (`setupNotifications()` avant `store.init()`).
- Tests sur l'émulateur `Pixel_10a` (Android 17) via `adb` : `dumpsys alarm` pour les alarmes, `run-as` (build debug) pour lire le stockage, `uiautomator` pour le volet de notifications (la WebView n'est pas visible par `uiautomator`).
- Les sous-agents `coder`, `proof-reader`, `tester` et `security-reviewer` sont utilisés pour chaque développement ; l'utilisateur veut un commit avant chaque relecture.

## À faire
1. Rafraîchir l'écran quand « Pris » est appuyé pendant que l'application est affichée (le code natif devrait prévenir l'application).
2. Tester sur un vrai téléphone : déverrouillage exigé pour « Pris », comportement après redémarrage, 400 alarmes.
3. Montées de version majeures de l'outillage (`@capacitor/assets` 4, eslint 9).
4. Captures d'écran pour la fiche Play Store ; trouver des testeurs pour le test fermé.

## État du dépôt
- Branche `master`, version 1.1.1 (versionCode 3), tag `v1.1.1`.
