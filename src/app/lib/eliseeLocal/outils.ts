/**
 * Élisée local — réservoir d'outils.
 *
 * Reprend tels quels les outils des agents existants (elisee.ts + eliseeMac.ts), les verse dans un
 * seul réservoir, et choisit à chaque phrase les quelques outils utiles grâce aux empreintes de sens.
 * Un petit modèle local se perd s'il voit 400 outils : il n'en voit que 4 à 6.
 */

export interface OutilLocal {
  nom: string;
  description: string;
  schema: any;
  signature: string; // version compacte montrée au modèle
  invoke: (runContext: any, input: string) => Promise<unknown>;
}

const MAX_DESCRIPTION = 220;

function court(t: string, n: number) {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function typeDe(p: any): string {
  if (!p) return "texte";
  if (Array.isArray(p.enum)) return p.enum.slice(0, 8).map((v: unknown) => JSON.stringify(v)).join("|");
  const t = Array.isArray(p.type) ? p.type.filter((x: string) => x !== "null")[0] : p.type;
  if (!t && Array.isArray(p.anyOf)) return typeDe(p.anyOf.find((x: any) => x?.type !== "null"));
  if (t === "array") return `liste de ${typeDe(p.items)}`;
  if (t === "integer" || t === "number") return "nombre";
  if (t === "boolean") return "vrai/faux";
  if (t === "object") return "objet";
  return "texte";
}

function signatureDe(nom: string, description: string, schema: any) {
  const props = schema?.properties ?? {};
  const params = Object.entries(props).map(([cle, p]: [string, any]) => {
    const desc = p?.description ? ` — ${court(p.description, 70)}` : "";
    return `${cle}: ${typeDe(p)}${desc}`;
  });
  const lignes = [`- ${nom} : ${court(description, MAX_DESCRIPTION)}`];
  if (params.length) lignes.push(`  paramètres : ${params.join(" ; ")}`);
  return lignes.join("\n");
}

/** Rassemble les outils de tous les agents, sans doublon et sans les passages de main. */
export function reservoirOutils(agents: any[]): OutilLocal[] {
  const vus = new Map<string, OutilLocal>();
  for (const agent of agents) {
    for (const t of agent?.tools ?? []) {
      if (t?.type !== "function" || typeof t.invoke !== "function") continue;
      if (String(t.name).startsWith("transfer_to_")) continue;
      if (vus.has(t.name)) continue;
      vus.set(t.name, {
        nom: t.name,
        description: String(t.description ?? ""),
        schema: t.parameters,
        signature: signatureDe(t.name, String(t.description ?? ""), t.parameters),
        invoke: t.invoke.bind(t),
      });
    }
  }
  return [...vus.values()];
}

/** Consignes de l'agent principal, sans la partie « équipe » (inutile en local). */
export function personaDe(agents: any[]): string {
  const principal = agents[0];
  const brut = typeof principal?.instructions === "string" ? principal.instructions : "";
  const coupe = brut.indexOf("L'ÉQUIPE ÉLISÉE");
  return (coupe > 0 ? brut.slice(0, coupe) : brut).trim();
}

// ─── Choix des outils par le sens ──────────────────────────────────────────

function cosinus(a: number[], b: number[]) {
  let s = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return s / (Math.sqrt(na * nb) || 1);
}

async function empreintes(textes: string[], garder: boolean): Promise<number[][]> {
  const res = await fetch("/api/local/embed", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ textes, garder }),
  });
  if (!res.ok) throw new Error(`empreintes : ${res.status}`);
  return (await res.json()).vecteurs;
}

const sansAccents = (t: string) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

export class SelecteurOutils {
  private vecteurs: number[][] | null = null;
  private preparation: Promise<void> | null = null;

  constructor(public outils: OutilLocal[]) {}

  /** Calcule (ou relit depuis le cache du serveur) les empreintes des outils. */
  preparer() {
    if (!this.preparation) {
      const textes = this.outils.map((o) => `${o.nom.replace(/_/g, " ")} : ${court(o.description, 400)}`);
      this.preparation = empreintes(textes, true)
        .then((v) => {
          this.vecteurs = v;
        })
        .catch((e) => {
          console.warn("[Élisée local] Empreintes des outils indisponibles, repli sur les mots-clés.", e);
          this.preparation = null;
        });
    }
    return this.preparation;
  }

  get pret() {
    return this.vecteurs !== null;
  }

  /**
   * Garde les `combien` outils les plus proches de la phrase.
   * `seuil` écarte les outils trop éloignés : une simple discussion ne montre aucun outil (réponse plus rapide).
   */
  async choisir(phrase: string, combien = 5, seuil = 0.42): Promise<OutilLocal[]> {
    if (this.vecteurs) {
      try {
        const [v] = await empreintes([phrase], false);
        return this.vecteurs
          .map((vec, i) => ({ i, s: cosinus(v, vec) }))
          .filter((x) => x.s >= seuil)
          .sort((a, b) => b.s - a.s)
          .slice(0, combien)
          .map((x) => this.outils[x.i]);
      } catch {
        /* repli ci-dessous */
      }
    }
    // Repli : mots communs entre la phrase et le nom/la description de l'outil.
    const mots = sansAccents(phrase).split(/[^a-z0-9]+/).filter((m) => m.length > 3);
    if (!mots.length) return [];
    return this.outils
      .map((o) => {
        const t = sansAccents(`${o.nom} ${o.description}`);
        return { o, s: mots.reduce((n, m) => n + (t.includes(m) ? 1 : 0), 0) };
      })
      .filter((x) => x.s >= 2)
      .sort((a, b) => b.s - a.s)
      .slice(0, combien)
      .map((x) => x.o);
  }
}
