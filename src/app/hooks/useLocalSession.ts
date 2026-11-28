/**
 * Élisée local — même interface que useRealtimeSession, mais tout tourne sur le Mac :
 * Silero (navigateur) → Whisper → Ollama/Qwen → Piper. Aucun appel à OpenAI.
 */
import { useCallback, useRef, useState } from "react";
import { useEvent } from "../contexts/EventContext";
import { useTranscript } from "../contexts/TranscriptContext";
import { SessionStatus } from "../types";
import type { ConnectOptions, RealtimeSessionCallbacks } from "./useRealtimeSession";
import { demarrerMicro, versWav, HautParleur } from "../lib/eliseeLocal/audio";
import { reservoirOutils, personaDe, SelecteurOutils } from "../lib/eliseeLocal/outils";
import { ConversationLocale } from "../lib/eliseeLocal/conversation";

type Micro = Awaited<ReturnType<typeof demarrerMicro>>;

export function useLocalSession(callbacks: RealtimeSessionCallbacks = {}) {
  const [status, setStatus] = useState<SessionStatus>("DISCONNECTED");
  const { logClientEvent, logServerEvent } = useEvent();
  const { addTranscriptMessage, updateTranscriptMessage, updateTranscriptItem, addTranscriptBreadcrumb } = useTranscript();

  const micro = useRef<Micro | null>(null);
  const hp = useRef<HautParleur | null>(null);
  const conv = useRef<ConversationLocale | null>(null);
  const selecteur = useRef<SelecteurOutils | null>(null);
  const modePTT = useRef(false); // « appuyer pour parler » actif
  const boutonEnfonce = useRef(false);
  const finBouton = useRef(0);
  const texteEnAttente = useRef<string | null>(null);

  const updateStatus = useCallback(
    (s: SessionStatus) => {
      setStatus(s);
      callbacks.onConnectionChange?.(s);
      logClientEvent({}, s);
    },
    [callbacks],
  );

  const interrupt = useCallback(() => {
    conv.current?.interrompre();
    hp.current?.interrompre();
  }, []);

  const ecouter = useCallback(async (audio: Float32Array) => {
    if (modePTT.current && !boutonEnfonce.current && Date.now() - finBouton.current > 1500) return;
    const debut = performance.now();
    try {
      const r = await fetch("/api/local/stt", { method: "POST", headers: { "Content-Type": "audio/wav" }, body: versWav(audio) });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `Whisper ${r.status}`);
      logServerEvent({ type: "local.stt", texte: data.text, ms: Math.round(performance.now() - debut) });
      if (data.text) conv.current?.repondre(data.text);
    } catch (e: any) {
      logClientEvent({ message: String(e?.message ?? e) }, "error.local_stt");
      addTranscriptBreadcrumb("Élisée local : oreilles indisponibles", { erreur: String(e?.message ?? e) });
    }
  }, []);

  const connect = useCallback(
    async ({ initialAgents, extraContext }: ConnectOptions) => {
      if (micro.current || conv.current) disconnect();
      updateStatus("CONNECTING");
      try {
        const etat = await fetch("/api/local/etat").then((r) => r.json());
        logServerEvent({ type: "local.etat", ...etat });
        if (!etat.ollama || !etat.modele) {
          throw new Error(
            !etat.ollama
              ? "Ollama ne tourne pas. Lance : brew services restart ollama"
              : `Le modèle ${etat.nomModele} n'est pas installé. Lance : ollama pull ${etat.nomModele}`,
          );
        }
        if (!etat.whisper) addTranscriptBreadcrumb("Whisper ne répond pas : tu peux écrire, mais pas parler.", etat);
        if (!etat.piper) addTranscriptBreadcrumb("Piper ne répond pas : voix macOS utilisée en secours.", etat);

        const haut = new HautParleur();
        await haut.reveiller();
        haut.onParle = (parle) => micro.current?.regler(parle);
        hp.current = haut;

        if (!selecteur.current) selecteur.current = new SelecteurOutils(reservoirOutils(initialAgents));
        const sel = selecteur.current;
        sel.preparer(); // en arrière-plan : la première fois, ~1 minute ; ensuite instantané (cache)
        logClientEvent({ outils: sel.outils.length }, "local.outils");

        const c = new ConversationLocale(personaDe(initialAgents), sel, {
          onPhraseJaf: (id, t) => addTranscriptMessage(id, "user", t),
          onDebutReponse: (id) => addTranscriptMessage(id, "assistant", ""),
          onMorceauReponse: (id, m) => updateTranscriptMessage(id, m, true),
          onFinReponse: (id) => updateTranscriptItem(id, { status: "DONE" }),
          onOutil: (nom, args, resultat) =>
            resultat === undefined
              ? addTranscriptBreadcrumb(`function call: ${nom}`, args as any)
              : addTranscriptBreadcrumb(`function call result: ${nom}`, resultat as any),
          onErreur: (m) => {
            logClientEvent({ message: m }, "error.local");
            addTranscriptBreadcrumb("Élisée local : erreur", { erreur: m });
          },
          dire: (p) => haut.dire(p),
        }, { ...(extraContext ?? {}), addTranscriptBreadcrumb });
        conv.current = c;
        c.prechauffer();

        try {
          micro.current = await demarrerMicro({
            onDebutParole: () => {
              // Jaf reprend la parole : Élisée se tait.
              if (hp.current?.parle || conv.current?.occupe) interrupt();
            },
            onFinParole: (audio) => ecouter(audio),
          });
        } catch (e: any) {
          // Sans micro, Élisée reste joignable par écrit (et continue de parler).
          const m = String(e?.message ?? e);
          console.warn("[Élisée local] Micro indisponible :", e);
          logClientEvent({ message: m, nom: e?.name }, "error.local_micro");
          addTranscriptBreadcrumb(
            e?.name === "NotAllowedError"
              ? "Micro refusé : autorise le micro pour localhost dans le navigateur. En attendant, écris-moi."
              : "Micro indisponible : écris-moi en attendant.",
            { erreur: m },
          );
        }
        updateStatus("CONNECTED");
      } catch (err: any) {
        console.error("[Élisée local] Échec de connexion :", err);
        logClientEvent({ message: String(err?.message ?? err) }, "error.connect_failed");
        addTranscriptBreadcrumb("Élisée local : connexion impossible", { erreur: String(err?.message ?? err) });
        disconnect();
        throw err;
      }
    },
    [callbacks, updateStatus],
  );

  const disconnect = useCallback(() => {
    conv.current?.interrompre();
    conv.current = null;
    micro.current?.detruire().catch(() => {});
    micro.current = null;
    hp.current?.fermer();
    hp.current = null;
    updateStatus("DISCONNECTED");
  }, [updateStatus]);

  const sendUserText = useCallback((text: string) => {
    if (!conv.current) throw new Error("Élisée local n'est pas connecté");
    hp.current?.interrompre();
    conv.current.repondre(text);
  }, []);

  /** Traduit les quelques événements Realtime qu'App.tsx envoie. */
  const sendEvent = useCallback((ev: any) => {
    switch (ev?.type) {
      case "session.update": {
        const td = ev.session?.audio?.input?.turn_detection ?? ev.session?.turn_detection;
        modePTT.current = td === null;
        break;
      }
      case "conversation.item.create": {
        const t = ev.item?.content?.find((c: any) => c.type === "input_text")?.text;
        if (t) texteEnAttente.current = t;
        break;
      }
      case "response.create": {
        const t = texteEnAttente.current;
        texteEnAttente.current = null;
        if (t && conv.current) {
          // « hi » est le message caché qui déclenche la salutation au démarrage.
          conv.current.repondre(t === "hi" ? "(Jaf vient d'ouvrir Élisée. Salue-le en une phrase.)" : t, { afficherJaf: false });
        }
        break;
      }
      case "input_audio_buffer.clear":
        interrupt();
        boutonEnfonce.current = true;
        break;
      case "input_audio_buffer.commit":
        boutonEnfonce.current = false;
        finBouton.current = Date.now();
        // Force la fin de la phrase en cours, puis réécoute.
        micro.current?.pause().then(() => micro.current?.reprendre());
        break;
    }
  }, []);

  const mute = useCallback((m: boolean) => {
    hp.current?.couper(m);
  }, []);

  const pushToTalkStart = useCallback(() => sendEvent({ type: "input_audio_buffer.clear" }), []);
  const pushToTalkStop = useCallback(() => sendEvent({ type: "input_audio_buffer.commit" }), []);

  return { status, connect, disconnect, sendUserText, sendEvent, mute, pushToTalkStart, pushToTalkStop, interrupt } as const;
}
