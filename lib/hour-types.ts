/** Types d'heure d'une séance, choisis à la planification (pré-remplis avec le dernier choix de l'élève). */
export const HOUR_TYPES = [
  { id: "complementaire", label: "Heure complémentaire", short: "Complémentaire" },
  { id: "candidat-libre", label: "Candidat libre", short: "Candidat libre" },
  { id: "examen-permis", label: "Examen permis", short: "Examen permis" },
  { id: "vtc", label: "Heures VTC", short: "VTC" },
  { id: "examen-vtc", label: "Examen VTC", short: "Examen VTC" },
] as const;

export type HourTypeId = (typeof HOUR_TYPES)[number]["id"];
export const HOUR_TYPE_IDS = HOUR_TYPES.map((h) => h.id) as [HourTypeId, ...HourTypeId[]];
export const hourTypeOf = (id?: string | null) => HOUR_TYPES.find((h) => h.id === id) ?? null;
export const isExamHourType = (id?: string | null) => id === "examen-permis" || id === "examen-vtc";

/** Type proposé par défaut pour un élève qui n'a encore aucune séance, d'après sa catégorie. */
export function defaultHourType(category?: string | null): HourTypeId {
  switch (category) {
    case "candidat-libre":
      return "candidat-libre";
    case "examen-pratique":
      return "examen-permis";
    case "vtc":
      return "vtc";
    default:
      return "complementaire";
  }
}
