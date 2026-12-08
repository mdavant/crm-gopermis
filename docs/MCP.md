# Connecter le CRM à ChatGPT et Claude Code (MCP)

Le CRM expose un serveur **MCP** (Model Context Protocol) : ChatGPT, Claude Code — ou tout autre
outil compatible MCP — peut consulter et gérer le planning, les élèves et leurs séances
en langage naturel.

- Adresse : `https://<domaine-du-crm>/api/mcp` (transport HTTP « Streamable HTTP »)
- Authentification Claude : jeton personnel `gpk_…` dans l'en-tête `Authorization: Bearer …`.
- Authentification ChatGPT : OAuth avec connexion au CRM et consentement explicite.
- Droits : le jeton agit **avec les droits de son propriétaire** (permissions du panel
  admin). Un jeton « lecture seule » ne voit et n'utilise que les outils de consultation.

## ChatGPT : connexion distante par URL

Cette connexion s'ajoute à Claude Code : l'URL MCP, la commande Claude et les jetons
personnels existants restent valides. Chaque accès est révocable séparément.
Les outils et les deux modes d'authentification MCP nécessitent MySQL.

### Configuration par l'administrateur

1. Déployer cette version du CRM sur son hébergement HTTPS. Définir `APP_ORIGIN` avec
   l'origine publique exacte (sans chemin). Appliquer la migration MySQL
   `009_mcp_oauth.sql` via `npm run db:migrate:mysql` ; elle est aussi appliquée au
   premier accès si `MYSQL_AUTO_MIGRATE` n'est pas désactivé.
2. Dans la configuration **privée** de l'hébergeur, définir :
   - `MCP_OAUTH_CLIENT_ID` : identifiant choisi pour l'app, par exemple `gopermis-chatgpt` ;
   - `MCP_OAUTH_CLIENT_SECRET` : secret aléatoire d'au moins 32 caractères ;
   - `MCP_OAUTH_REDIRECT_URIS` : URI de retour HTTPS **exacte** indiquée par ChatGPT
     (plusieurs URI possibles, séparées par une virgule, sans joker).
3. Redémarrer l'application. Les métadonnées publiques doivent répondre en HTTP 200 :
   `/.well-known/oauth-authorization-server` et
   `/.well-known/oauth-protected-resource/api/mcp`.

Le client OAuth est enregistré manuellement : il n'y a pas d'inscription dynamique
de clients arbitraires. Aucun secret n'est affiché par le CRM. Si ces variables
manquent, la connexion ChatGPT reste indisponible et Claude fonctionne normalement.

### Ajouter l'app dans ChatGPT

Dans les paramètres ChatGPT, activer le mode développeur si l'offre et les règles de
l'espace de travail l'autorisent, puis créer une app/connecteur MCP :

| Champ | Valeur |
| --- | --- |
| Nom | GoPermis CRM |
| URL du serveur MCP | `https://<domaine-du-crm>/api/mcp` |
| Authentification | OAuth |
| Client ID / Client Secret | Valeurs configurées par l'administrateur |
| Scopes, si demandés | `crm.read crm.write` (ou `crm.read` uniquement) |

Les intitulés des menus dépendent de la version et de l'offre ChatGPT. Utiliser les
champs sécurisés de configuration pour les identifiants, jamais une conversation.
Ouvrir la connexion, se connecter au CRM, puis autoriser la lecture seule ou cocher
les modifications. Les droits restent limités à ceux du compte CRM. Refuser ne crée
aucun accès. L'app pourra ensuite être sélectionnée dans un chat compatible.

Dans **Profil → Connexions IA (MCP)**, l'accès `ChatGPT (OAuth)` peut être révoqué à
tout moment, sans toucher aux jetons Claude. L'autorisation dure 30 jours ; le jeton
d'accès dure au plus une heure et se renouvelle automatiquement avec rotation du
jeton de renouvellement. Après 30 jours, reconnecter l'app.

Le serveur exige PKCE S256, vérifie l'URI de retour exacte et lie les jetons à la
ressource `/api/mcp`. Les codes sont à usage unique et expirent après cinq minutes.
Une réutilisation d'un ancien jeton de renouvellement révoque toute cette connexion
ChatGPT. Les permissions, l'état actif et le changement de mot de passe obligatoire
sont revérifiés lors des appels. Les jetons sont stockés hachés.

### Vérifications locales

`npm run build && npm run test:mcp` démarre une base MariaDB 11.4 jetable dans Docker
(dialecte MySQL utilisé par les migrations existantes),
un serveur Next de production local et Chromium en mode headless. Le test couvre
le consentement, PKCE, les permissions, la rotation, l'expiration, la révocation
indépendante et la connexion Claude même sans configuration OAuth. Il ne lit pas
la base configurée du CRM. Chromium doit être installé (`/usr/bin/chromium` par
défaut, configurable avec `CHROMIUM_EXECUTABLE_PATH`). Aucun appel réel à ChatGPT
n'est effectué : le retour OAuth est intercepté dans le test navigateur.

Pour une connexion durable, utiliser le domaine HTTPS du CRM déployé : une URL de
prévisualisation Cloud protégée par la connexion Codex ne suffit pas pour ChatGPT.

## Claude Code : connexion existante

## 1. Créer un jeton

Dans le CRM : **Profil → Connexions IA (MCP) → Claude Code**.

1. Donnez un nom au jeton (ex. « Claude Code – PC bureau »).
2. Choisissez **Lecture seule** ou **Lecture et écriture**.
3. Choisissez la validité (30 jours, 90 jours, 1 an ou sans expiration).
4. Copiez la commande affichée : **le jeton n'est montré qu'une seule fois.**

Les jetons actifs, leur date de dernière utilisation et le bouton **Révoquer** sont
listés dans la même section. La révocation est immédiate.

## 2. L'ajouter à Claude Code

Collez la commande copiée dans un terminal :

```bash
claude mcp add --transport http --scope user gopermis https://<domaine-du-crm>/api/mcp --header "Authorization: Bearer gpk_…"
```

Puis dans Claude Code, tapez `/mcp` : **gopermis** doit apparaître comme connecté.
`--scope user` rend le CRM disponible dans tous vos projets ; retirez-le pour ne
l'activer que dans le dossier courant.

## 3. Outils disponibles

| Outil | Rôle | Droit nécessaire |
| --- | --- | --- |
| `rechercher_eleves` | Recherche par nom, téléphone, e-mail ; filtres statut / catégorie | Consulter les élèves |
| `fiche_eleve` | Dossier complet : coordonnées, heures, séances, prestations, notes, pièces | Consulter les élèves |
| `planning` | Séances d'une période (filtre moniteur, véhicule, élève) | Voir le planning |
| `occupation_journee` | Créneaux pris par véhicule et moniteur sur un jour | Voir le planning |
| `ressources` | Véhicules, moniteurs, types d'heure, catégories | Voir le planning |
| `statistiques` | Élèves par statut / catégorie, heures du jour, de la semaine, du mois | Consulter les élèves |
| `creer_eleve` | Nouveau dossier élève | Modifier les élèves · jeton écriture |
| `modifier_eleve` | Coordonnées, catégorie, notes de fiche | Modifier les élèves · jeton écriture |
| `changer_statut_eleves` | En cours / terminé / archivé (en lot) | Modifier (+ archiver) · jeton écriture |
| `ajouter_note` | Note datée au dossier | Modifier les élèves · jeton écriture |
| `planifier_seance` | Réserve une séance (moniteur ou accompagnateur, type d'heure) | Planifier · jeton écriture |
| `annuler_seance` | Annule une séance prévue | Planifier · jeton écriture |
| `valider_seance` | Marque une séance réalisée | Valider les séances · jeton écriture |
| `changer_type_heure` | Change le type d'heure d'une séance | Planifier · jeton écriture |

Les dates sont en **heure de Paris** (`AAAA-MM-JJTHH:MM`). Un compte « limité à ses
propres séances » (moniteur) ne peut planifier, annuler ou valider que ses séances.

## Exemples de demandes

- « Qui a cours demain et avec quel véhicule ? »
- « Trouve un créneau libre jeudi après-midi pour Hayet avec Karim sur la Clio manuelle et réserve 1 h 30. »
- « Combien d'heures Leith a-t-il faites ? Quelle est sa prochaine séance ? »
- « Passe en terminés tous les élèves candidats libres qui n'ont plus de séance prévue. »

Les instructions MCP demandent aux assistants de faire confirmer les modifications ;
les annotations distinguent les outils de lecture et d'écriture. Le serveur impose
les permissions et l'accès en lecture seule indépendamment du comportement du client.

## Sécurité

- Le jeton est stocké **haché** (SHA-256) ; seule sa fin (`gpk_…abcd`) est conservée en clair.
- Ne collez jamais un jeton dans une conversation ou un dépôt Git. En cas de doute, révoquez-le.
- Chaque création, révocation et action d'écriture est inscrite dans le journal d'audit.
- 20 jetons actifs maximum par compte.
