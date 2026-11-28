/**
 * Élisée local — la conversation : Whisper → choix des outils → Qwen (Ollama, en flux) → Piper.
 *
 * Les outils sont décrits au modèle dans le message de Jaf (et pas dans les consignes de départ) :
 * le début de la conversation ne change jamais, Ollama le garde en mémoire et ne relit que la nouvelle phrase.
 */
import { SelecteurOutils, OutilLocal } from "./outils";

export interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Rappels {
  onPhraseJaf: (id: string, texte: string) => void;
  onDebutReponse: (id: string) => void;
  onMorceauReponse: (id: string, morceau: string) => void;
  onFinReponse: (id: string) => void;
  onOutil: (nom: string, args: unknown, resultat?: unknown) => void;
  onErreur: (message: string) => void;
  dire: (phrase: string) => void;
}

const MAX_OUTILS_PAR_TOUR = 4;
const MAX_CARACTERES_HISTORIQUE = 36000;

export function consignesLocales(persona: string) {
  const maintenant = new Date().toLocaleString("fr-FR", { dateStyle: "full", timeStyle: "short", timeZone: "Europe/Paris" });
  return `${persona}

EN LOCAL
- Tu tournes entièrement sur le Mac de Jaf, sans Internet obligatoire. Nous sommes le ${maintenant} (heure de Paris).
- Ce que tu écris est lu à voix haute : phrases courtes, pas de listes, pas de markdown, pas d'émojis.

TES OUTILS EN LOCAL
- Certains messages de Jaf commencent par une liste « OUTILS DISPONIBLES ». Seuls ces outils existent pour ce message.
- Pour appeler un outil, réponds UNIQUEMENT par ce bloc, sans rien avant ni après :
<tool_call>
{"name": "nom_de_l_outil", "arguments": {"parametre": "valeur"}}
</tool_call>
- Tu reçois ensuite le résultat dans <tool_response>. Réponds alors à Jaf à l'oral en t'appuyant dessus. Si le résultat contient une « phraseVocale », tu peux la reprendre.
- N'invente jamais un outil absent de la liste. Si aucun outil ne convient, réponds directement.`;
}

function blocOutils(outils: OutilLocal[]) {
  if (!outils.length) return "";
  return `OUTILS DISPONIBLES (pour ce message seulement)\n${outils.map((o) => o.signature).join("\n")}\n\n`;
}

/** Sépare le texte à dire des appels d'outils, au fil du flux. */
class Decoupeur {
  private tampon = "";
  private phrase = "";
  appels: string[] = [];

  constructor(private dire: (t: string) => void, private afficher: (t: string) => void) {}

  ajouter(morceau: string) {
    this.tampon += morceau;
    for (;;) {
      const debut = this.tampon.indexOf("<tool_call>");
      if (debut >= 0) {
        this.texte(this.tampon.slice(0, debut));
        const fin = this.tampon.indexOf("</tool_call>", debut);
        if (fin < 0) {
          this.tampon = this.tampon.slice(debut);
          return;
        }
        this.appels.push(this.tampon.slice(debut + 11, fin).trim());
        this.tampon = this.tampon.slice(fin + 12);
        continue;
      }
      // Garde de côté un éventuel début de balise coupé en deux (« <tool_c »).
      const chevron = this.tampon.lastIndexOf("<");
      if (chevron >= 0 && "<tool_call>".startsWith(this.tampon.slice(chevron))) {
        this.texte(this.tampon.slice(0, chevron));
        this.tampon = this.tampon.slice(chevron);
      } else {
        this.texte(this.tampon);
        this.tampon = "";
      }
      return;
    }
  }

  private premierMorceau = true;
  private texte(t: string) {
    t = t.replace(/<\/?think>/g, "");
    if (!t) return;
    if (this.premierMorceau) {
      this.premierMorceau = false;
      t = t.replace(/^(Élisée|Elisee)[.,!?]?\s*/i, "");
      if (!t) return;
    }
    this.afficher(t);
    this.phrase += t;
    // Une phrase est envoyée à la voix dès qu'elle se termine.
    const re = /^([\s\S]*?[.!?…;:])(\s+)/;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.phrase)) && m[1].trim().length >= 12) {
      this.dire(m[1]);
      this.phrase = this.phrase.slice(m[0].length);
    }
    if (this.phrase.includes("\n")) {
      const [avant, ...reste] = this.phrase.split("\n");
      if (avant.trim()) this.dire(avant);
      this.phrase = reste.join("\n");
    }
  }

  terminer() {
    if (this.tampon && !this.tampon.startsWith("<tool_call>")) this.texte(this.tampon);
    this.tampon = "";
    if (this.phrase.trim()) this.dire(this.phrase);
    this.phrase = "";
  }
}

function lireAppel(brut: string): { name: string; arguments: any } | null {
  try {
    const j = JSON.parse(brut);
    if (j && typeof j.name === "string") {
      let args = j.arguments ?? j.parameters ?? {};
      if (typeof args === "string") args = JSON.parse(args || "{}");
      return { name: j.name, arguments: args };
    }
  } catch {}
  return null;
}

export class ConversationLocale {
  historique: Message[];
  private controleur: AbortController | null = null;
  private derniersOutils: OutilLocal[] = [];
  private tour = 0;

  constructor(
    persona: string,
    private selecteur: SelecteurOutils,
    private rappels: Rappels,
    private contexte: Record<string, any>,
  ) {
    this.historique = [{ role: "system", content: consignesLocales(persona) }];
  }

  get occupe() {
    return this.controleur !== null;
  }

  /** Charge le modèle et mémorise les consignes de départ (première réponse plus rapide). */
  async prechauffer() {
    try {
      const r = await fetch("/api/local/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: this.historique, num_predict: 1 }),
      });
      await r.text();
    } catch {}
  }

  interrompre() {
    this.controleur?.abort();
    this.controleur = null;
    this.tour++;
  }

  private elaguer() {
    let total = this.historique.reduce((n, m) => n + m.content.length, 0);
    while (total > MAX_CARACTERES_HISTORIQUE && this.historique.length > 3) {
      const [retire] = this.historique.splice(1, 1);
      total -= retire.content.length;
    }
  }

  /** Un tour complet : la phrase de Jaf, les éventuels outils, la réponse dite à voix haute. */
  async repondre(texteJaf: string, opts: { afficherJaf?: boolean } = {}) {
    this.interrompre();
    const tour = this.tour;
    const controleur = new AbortController();
    this.controleur = controleur;

    const idJaf = `jaf-${Date.now()}`;
    if (opts.afficherJaf !== false) this.rappels.onPhraseJaf(idJaf, texteJaf);

    // Outils proches de la phrase + ceux du tour précédent (pour « et demain ? »).
    let outils = await this.selecteur.choisir(texteJaf);
    for (const o of this.derniersOutils) if (!outils.includes(o) && outils.length < 6) outils.push(o);
    if (tour !== this.tour) return;

    this.historique.push({ role: "user", content: `${blocOutils(outils)}Jaf : ${texteJaf}` });
    this.elaguer();
    const utilises: OutilLocal[] = [];

    try {
      for (let etape = 0; etape <= MAX_OUTILS_PAR_TOUR; etape++) {
        const idReponse = `elisee-${Date.now()}-${etape}`;
        let affiche = false;
        let brut = "";
        const decoupeur = new Decoupeur(
          (p) => tour === this.tour && this.rappels.dire(p.replace(/^(Élisée|Elisee)[.,!?]?\s*/i, "")),
          (t) => {
            if (tour !== this.tour) return;
            if (!affiche) {
              affiche = true;
              this.rappels.onDebutReponse(idReponse);
            }
            this.rappels.onMorceauReponse(idReponse, t);
          },
        );

        const res = await fetch("/api/local/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages: this.historique }),
          signal: controleur.signal,
        });
        if (!res.ok || !res.body) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `Le cerveau local a répondu ${res.status}`);
        }
        const lecteur = res.body.getReader();
        const dec = new TextDecoder();
        let reste = "";
        for (;;) {
          const { value, done } = await lecteur.read();
          if (done) break;
          reste += dec.decode(value, { stream: true });
          const lignes = reste.split("\n");
          reste = lignes.pop() ?? "";
          for (const l of lignes) {
            if (!l.trim()) continue;
            const j = JSON.parse(l);
            if (j.error) throw new Error(j.error);
            const morceau = j.message?.content ?? "";
            if (morceau) {
              brut += morceau;
              decoupeur.ajouter(morceau);
            }
          }
        }
        decoupeur.terminer();
        if (tour !== this.tour) return;
        if (affiche) this.rappels.onFinReponse(idReponse);
        this.historique.push({ role: "assistant", content: brut.replace(/<think>[\s\S]*?<\/think>/g, "").trim() });

        const appels = decoupeur.appels.map(lireAppel).filter(Boolean) as { name: string; arguments: any }[];
        if (!appels.length || etape === MAX_OUTILS_PAR_TOUR) break;

        const reponses: string[] = [];
        for (const appel of appels) {
          const outil = this.selecteur.outils.find((o) => o.nom === appel.name);
          let resultat: unknown;
          if (!outil) {
            resultat = { erreur: `L'outil ${appel.name} n'existe pas.` };
          } else {
            utilises.push(outil);
            this.rappels.onOutil(appel.name, appel.arguments);
            try {
              resultat = await outil.invoke({ context: this.contexte }, JSON.stringify(appel.arguments ?? {}));
            } catch (e: any) {
              resultat = { erreur: String(e?.message ?? e) };
            }
            this.rappels.onOutil(appel.name, appel.arguments, resultat);
          }
          if (tour !== this.tour) return;
          let texte = typeof resultat === "string" ? resultat : JSON.stringify(resultat);
          if (texte.length > 2500) texte = texte.slice(0, 2500) + "…(coupé)";
          reponses.push(`<tool_response>\n${texte}\n</tool_response>`);
        }
        this.historique.push({ role: "user", content: reponses.join("\n") });
      }
      this.derniersOutils = utilises.slice(0, 2);
    } catch (e: any) {
      if (e?.name === "AbortError" || tour !== this.tour) return;
      this.rappels.onErreur(String(e?.message ?? e));
      this.rappels.dire("Désolé, mon cerveau local ne répond pas pour l'instant.");
    } finally {
      if (this.controleur === controleur) this.controleur = null;
    }
  }
}
