# Connecter le CRM à Claude Code (MCP)

Le CRM expose un serveur **MCP** (Model Context Protocol) : Claude Code — ou tout autre
outil compatible MCP — peut consulter et gérer le planning, les élèves et leurs séances
en langage naturel.

- Adresse : `https://<domaine-du-crm>/api/mcp` (transport HTTP « Streamable HTTP »)
- Authentification : jeton personnel `gpk_…` dans l'en-tête `Authorization: Bearer …`
- Droits : le jeton agit **avec les droits de son propriétaire** (permissions du panel
  admin). Un jeton « lecture seule » ne voit et n'utilise que les outils de consultation.

## 1. Créer un jeton

Dans le CRM : **Profil → Connexion Claude Code (MCP)**.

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

Claude demande confirmation avant toute modification.

## Sécurité

- Le jeton est stocké **haché** (SHA-256) ; seule sa fin (`gpk_…abcd`) est conservée en clair.
- Ne collez jamais un jeton dans une conversation ou un dépôt Git. En cas de doute, révoquez-le.
- Chaque création, révocation et action d'écriture est inscrite dans le journal d'audit.
- 20 jetons actifs maximum par compte.
