# Vérifications du 8 décembre 2026 — ChatGPT MCP en complément de Claude

Base : `2f1dbe6`, connexion Claude conservée ; ajout OAuth pour ChatGPT.

- `npm run typecheck` : réussi.
- `npm run lint` : réussi ; avertissement préexistant sur la police dans `app/layout.tsx`.
- `npm test` : 19 tests réussis, suite MySQL historique ignorée faute de configuration externe.
- `npm run build` : réussi, routes MCP/OAuth et métadonnées incluses.
- `npm run test:mcp` : 11 contrôles réussis, MariaDB 11.4 jetable, serveur Next de production local et Chromium headless. Migrations réexécutées, découverte OAuth, secret client, PKCE, URI de retour, audience, code à usage unique (dont échange concurrent), refus du consentement, outils en lecture/écriture, permissions actualisées, compte désactivé, mot de passe à changer, rotation/expiration/réutilisation du renouvellement et révocations indépendantes. Parcours navigateur : connexion CRM → lecture seule par défaut → consentement → retour simulé vers ChatGPT ; sections ChatGPT et Claude présentes. Claude reste utilisable quand OAuth est désactivé.
- `git diff --check` : réussi.

Limites : le retour ChatGPT est simulé, aucun compte ChatGPT ni CRM de production n'a été connecté ou modifié. Déploiement et variables OAuth requis, voir [MCP](MCP.md). Les migrations existantes `006_client_files.sql` utilisent `ADD COLUMN IF NOT EXISTS`, rejeté par MySQL 8.4 lors du premier essai ; la suite utilise donc MariaDB, dont cette syntaxe est compatible. Ce lot ne corrige pas cette incompatibilité antérieure des migrations. Les données et le conteneur de test ont été supprimés.

---

# Vérifications du 28 octobre 2026 — stabilisation de 1a1c39e

Exécuté sur le code corrigé, sans changement du CSS :

- `npm run typecheck` : réussi.
- `npm run lint` : réussi, sans avertissement.
- `npm test` : 14 tests réussis.
- `npm run build` : réussi avec Next.js 15.5.28, sans contournement mémoire.
- `npm run test:integration` : scénario HTTP PGlite réussi, dont audit des offres, profil, archivage sans suppression et ressource absente ajoutés au scénario existant.
- `npm run test:native` : réussi sur PostgreSQL 17.11 jetable, migrations réexécutées, conflits concurrents et réalisation unique ; pg_dump/pg_restore et protections de l'historique sur une base contenant les mouvements de test.
- `PREVIEW_BROWSER=1 CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npm run test:preview` : réussi, création initiale, cookies supprimés des requêtes, transport de session d'aperçu, rechargement, erreur HTML 502 puis connexion réelle, persistance après redémarrage et refus de fallback PostgreSQL.
- `CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npm run test:browser` : réussi. Nouveau scénario `tests/browser.current.mjs` adapté à l'interface Google : connexion, absence de double barre, création/modification client, navigation des vues, notifications vides, renommage du profil visible à l'accueil, captures desktop/mobile. Le lanceur utilise ce scénario ; l'ancien browser.smoke reste une référence historique non exécutée par cette commande.
- `npm audit --audit-level=high --json` : zéro vulnérabilité, y compris dépendances de développement.

Les bases, comptes et clients de test sont jetables. Aucune validation de production. Les captures sont dans artifacts/browser (hors Git). Voir [les corrections et limites](CORRECTIONS_2026-10-28.md).

---

# Annuaire et planning — lot suivant la refonte

Migrations 004 (recherche générée + index pg_trgm + versions clients) et 005 (lecture planning) ajoutées. Typage/lint/build réussis, 14 tests unitaires réussis. Scénario HTTP étendu réussi sur PGlite et PostgreSQL natif : plus de 2 000 fiches, pagination/count, accentuation et téléphone, doublons, correction et conservation des prestations/journaux, contrôle de version, créations et modifications concurrentes, filtrage de journée du planning. Migrations réexécutées et restauration native réussies.

Le navigateur a effectué une modification de coordonnées, vérifié la réussite puis les données affichées, navigué dans deux pages de résultats sur mobile, sélectionné une journée de planning et contrôlé les débordements. Deux défauts détectés pendant ces contrôles ont été corrigés : numéro de page affiché avant le chargement de ses lignes et disposition mobile de la liste clients. Le test d'aperçu avec cookies supprimés reste réussi après ces migrations. Voir [ANNUAIRE_CLIENTS](ANNUAIRE_CLIENTS.md).

Ce lot ne modifie pas les règles financières ni les attributions de rôles. La recherche clients n'a plus la fenêtre de 2 000/100 du lot précédent ; le planning garde sa limite de 500 entrées. Les anciennes vérifications ci-dessous sont conservées comme historique.

---

# Refonte des sessions et de l’aperçu intégré — 25 octobre 2026

Refonte du service d’authentification et de l’écran de connexion. Base PGlite directe sans serveur TCP, isolation transactionnelle en aperçu, commande dédiée `npm run preview`, session limitée à l’onglet pour les iframes bloquant les cookies, contrôle de session avant ouverture du CRM, codes d’erreur structurés, changement de mot de passe et récupération opérateur.

Résultats exécutés : typage et lint sans erreur/alerte, 14 tests unitaires réussis, build normal réussi ; scénario d’aperçu avec cookies supprimés à chaque requête et rechargement réussi ; scénario également exécuté avec le vrai lanceur `npm run preview` en développement, avec création/connexion, redémarrage et récupération. Parcours métier complet PGlite/direct et PostgreSQL natif, concurrence et restauration réussis. Le mode production ne retourne aucun jeton dans le JSON et rejette le Bearer d’aperçu. Audit npm : aucune vulnérabilité signalée. Le changement de mot de passe, la révocation des sessions et le script de récupération ont été exercés sur des comptes de test aléatoires.

Les résultats de la refonte sont détaillés dans [CONNEXION](CONNEXION.md). Les tests antérieurs ci-dessous concernent les lots précédents ; ils ne prouvaient pas le fonctionnement avec cookies bloqués.

---

# Correctif connexion — 25 octobre 2026

Reprise du commit GitHub `49fc411` (identifiant + PGlite). Connexion par identifiant conservée. Suppression des mots de passe embarqués, du formulaire prérempli, de la réinitialisation des comptes et des données fictives automatiques ; base d'aperçu persistante, initialisation par formulaire en aperçu privé, verrouillage transactionnel du premier compte, erreurs HTML/JSON distinguées, vérification d'origine stricte et lockfile restauré.

Contrôles du correctif : typecheck et lint réussis ; 13 tests unitaires réussis (dont gestion HTML, JSON et hash invalide) ; build normal réussi ; scénario HTTP d'aperçu réussi avec redémarrage, compte/session conservés et base PostgreSQL indisponible sans repli ; suites HTTP PGlite et PostgreSQL natif avec concurrence/restauration réussies ; navigateur métier desktop/mobile réussi ; audit complet 0 vulnérabilité. Les détails et la commande de test navigateur du premier compte sont dans [CONNEXION](CONNEXION.md).

Ces vérifications concernent le code exécuté ici. La synchronisation et l'exécution dans la session AI Studio du responsable métier ne sont pas directement accessibles à cet environnement.

---

## Vérifications du lot V3 précédent

# Vérifications de la reprise 0.3 — 25 octobre 2026

Ces résultats ont été obtenus dans l'environnement cloud actuel, à partir de l'archive V2. Ils remplacent le compte rendu de l'ancien environnement Work. Aucun client ni secret de production utilisé.

| Commande / vérification                                           | Résultat observé                                                                                              |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `npm ci --cache /workspace/.npm`                                  | Réussi, lockfile réinstallé après ajout de Playwright                                                         |
| `npm run typecheck`                                               | Réussi                                                                                                        |
| `npm run lint`                                                    | Réussi, aucune erreur/alerte ESLint                                                                           |
| `npm test`                                                        | 10 tests réussis : 8 V2 + 2 groupes de cas limites calendrier/durée/permis                                    |
| `npm run build`                                                   | Réussi, Next 15.5.28 ; commandes normales, sans adaptateur RSS                                                |
| `npm run test:integration`                                        | 1 scénario HTTP étendu réussi sur PGlite, avec btree_gist, pool 1                                             |
| `npm run test:native`                                             | Même scénario sur PostgreSQL 17.11 natif, pool 10 ; concurrence et restauration réussies                      |
| `CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npm run test:browser` | Parcours navigateur réussi sur base native jetable, desktop 1440×1000 et contrôle mobile 390×844              |
| `npm audit --omit=dev --audit-level=high`                         | 0 vulnérabilité signalée                                                                                      |
| `npm audit --audit-level=high`                                    | 0 vulnérabilité signalée, dépendances de développement incluses                                               |
| `npm run dev:db`                                                  | Base créée puis commande réexécutée sans écrasement ; migrations appliquées puis réexécutées                  |
| Docker / Compose                                                  | Image construite, DB saine, migrations exécutées deux fois, serveur démarré, parcours HTTP fonctionnel réussi |

## Vérification fonctionnelle et native

Le scénario HTTP conserve les assertions V2 : authentification, refus anonyme, révocation des droits, Origin, validation, doublons simples, recherche sans accents, restrictions RS3/VTC, plusieurs prestations, paiements/bonus/retries, snapshots, notes et journaux immuables.

Il ajoute : ressources fictives explicitement étiquetées TEST, intervalles invalides, compatibilité modèle/accompagnement, cinq ans de permis, indisponibilités véhicule/moniteur/client, levée répétée, conflits sur chacune des trois ressources, réservation répétée avec la même clé, rejet d'une clé réutilisée différemment, créneaux adjacents, réservation sans crédit, refus de réalisation sans crédit avec rollback (statut conservé et journal vide), paiement, réalisation et retry, crédit résultant exact, audit unique, séance future non réalisable, refus d'archivage d'une ressource occupée, prestation terminée, protection des réservations historiques et révocation immédiate des nouveaux droits.

Sur PostgreSQL natif uniquement :

- Deux confirmations concurrentes de prestations/clients différents sur le même véhicule/moniteur : une seule création, l'autre 409.
- Trois validations concurrentes d'une même séance : un débit et un événement d'audit.
- Deux séances différentes réalisées en concurrence avec seulement une heure de crédit : une réussite, un refus 422, solde final nul.
- Paiement simultané avec la même clé : un paiement.
- Contraintes d'exclusion testées directement avec deux connexions et transactions SQL distinctes, sans les verrous applicatifs : pour véhicule, moniteur et client, la seconde écriture chevauchante est rejetée avec `23P01` et la contrainte attendue.

Le runner crée puis supprime son propre conteneur jetable ; il ne réinitialise jamais la base de développement ou une URL de production. Les migrations sont appliquées deux fois dans chaque scénario. Il effectue un vrai `pg_dump -Fc`, restaure dans une autre base avec `pg_restore --exit-on-error`, compare les nombres d'enregistrements de migrations/séances/journal/paiements/audit/occupations et vérifie les protections historiques après restauration. Cela prouve le mécanisme sur des données de test, pas une procédure opérationnelle de sauvegarde de production.

## Navigateur et inspection visuelle

Playwright + Chromium système, fuseau Europe/Paris. Le scénario remplit réellement les formulaires : connexion → véhicule → moniteur → client → prestation → réservation sans crédit → erreur de réalisation → paiement → réalisation → journal et audit. Navigation et modale mobile contrôlées, absence de débordement horizontal, tabulations contenues dans la modale, fermeture Échap, aucune erreur JavaScript navigateur.

Captures générées dans `artifacts/browser/` (ignorées), puis inspectées : fiche desktop, fiche mobile, ressources mobile, modale réservation mobile. L'inspection a conduit à corriger les espacements des cartes, les boutons secondaires et les boutons principaux comprimés/cachés par les anciennes règles mobiles. Les captures sont prises en haut de page pour éviter les artefacts de capture pleine page des éléments fixes.

Limites : parcours de saisie complet effectué en desktop ; mobile vérifié à une largeur représentative, navigation, présentation et modale, pas sur tous les appareils ni lecteurs d'écran. Pas de validation sur iOS/Safari, pas d'audit d'accessibilité exhaustif, pas de test de charge.

## Docker et réseau

Dockerfile multi-stage construit ; Compose lancé sous un projet de test isolé, port loopback distinct, secrets aléatoires temporaires hors dépôt, base `postgres:17-alpine`. Migrations réexécutées, compte de test créé par le script fourni. Smoke HTTP : page, refus anonyme, connexion, client, prestation, ressources, réservation sans crédit, refus de réalisation, paiement, réalisation puis retry, journal unique et solde nul. Les services et le volume de ce projet de validation sont supprimés après contrôle ; la base locale de développement est distincte.

L'essai initial de build Compose n'accédait pas au registre npm depuis le conteneur. Diagnostic puis correction : transmettre le proxy standard et son certificat approuvé par un secret BuildKit `npm_ca`, avec résolution du proxy adaptée à cette infrastructure. Build Compose ensuite réussi. Aucune désactivation de TLS ou d'intégrité des paquets. L'autorité n'est pas intégrée à l'image. npm signale la fin de maintenance d'ESLint 9.39.5 ; pas de mise à jour majeure du lint dans ce lot.

Le téléchargement de Chromium Playwright a été refusé par la politique réseau sur `cdn.playwright.dev`. Aucun élargissement réseau nécessaire : Chromium système disponible utilisé avec succès. Sur une machine sans navigateur système, installer le navigateur via une destination autorisée avant `test:browser`.

## Portée

Serveur de développement et PostgreSQL local démarrés et interrogés dans cette instance. Aucun déploiement public ni communication externe. Aucun compte par défaut livré ; le compte technique doit être créé avec un secret fourni de manière sécurisée. Les sauvegardes, HTTPS de staging/production, rôle SQL de moindre privilège et matrice de droits restent des travaux opérationnels distincts.

La recherche clients V2 reste limitée à 2 000 clients / 100 résultats ; le planning à 500 dernières séances (filtrable par client). Les limites fonctionnelles sont détaillées dans [RESERVATIONS](RESERVATIONS.md). Les conteneurs et processus vivants ne doivent pas être supposés restaurés dans une nouvelle tâche cloud ; les instructions réutilisables relancent la base et le serveur.
