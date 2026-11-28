/**
 * Élisée local — micro (détection de parole Silero, dans le navigateur) et haut-parleur (file de phrases).
 */

// ─── Micro ─────────────────────────────────────────────────────────────────

function chargerScript(src: string) {
  return new Promise<void>((ok, ko) => {
    if (document.querySelector(`script[data-elisee="${src}"]`)) return ok();
    const s = document.createElement("script");
    s.src = src;
    s.async = false;
    s.dataset.elisee = src;
    s.onload = () => ok();
    s.onerror = () => ko(new Error(`Impossible de charger ${src}`));
    document.head.appendChild(s);
  });
}

export interface OptionsMicro {
  onDebutParole: () => void; // parole confirmée (pas un simple bruit)
  onFinParole: (audio: Float32Array) => void; // 16 kHz, valeurs entre -1 et 1
}

export async function demarrerMicro(o: OptionsMicro): Promise<{ pause: () => Promise<void>; reprendre: () => Promise<void>; detruire: () => Promise<void>; regler: (exigeant: boolean) => void }> {
  // Fichiers servis depuis public/vad/ : rien ne sort du Mac.
  await chargerScript("/vad/ort.wasm.min.js");
  await chargerScript("/vad/bundle.min.js");
  const vad = (window as any).vad;
  if (!vad?.MicVAD) throw new Error("Détecteur de parole introuvable (public/vad).");

  const reglageNormal = { positiveSpeechThreshold: 0.5, negativeSpeechThreshold: 0.35, minSpeechMs: 250 };
  // Pendant qu'Élisée parle, on est plus exigeant pour ne pas se couper soi-même avec l'écho des haut-parleurs.
  const reglageExigeant = { positiveSpeechThreshold: 0.85, negativeSpeechThreshold: 0.6, minSpeechMs: 450 };

  const micVad = await vad.MicVAD.new({
    model: "v5",
    baseAssetPath: "/vad/",
    onnxWASMBasePath: "/vad/",
    redemptionMs: 600, // silence qui marque la fin d'une phrase
    preSpeechPadMs: 300,
    submitUserSpeechOnPause: true,
    ...reglageNormal,
    getStream: () =>
      navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      }),
    onSpeechRealStart: () => o.onDebutParole(),
    onSpeechEnd: (audio: Float32Array) => o.onFinParole(audio),
  });
  await micVad.start();
  return {
    pause: () => micVad.pause(),
    reprendre: () => micVad.start(),
    detruire: () => micVad.destroy(),
    regler: (exigeant: boolean) => micVad.setOptions(exigeant ? reglageExigeant : reglageNormal),
  };
}

/** Float32 16 kHz → WAV 16 bits mono, le format attendu par whisper.cpp. */
export function versWav(audio: Float32Array, frequence = 16000): ArrayBuffer {
  const buf = new ArrayBuffer(44 + audio.length * 2);
  const v = new DataView(buf);
  const ecrire = (pos: number, s: string) => [...s].forEach((c, i) => v.setUint8(pos + i, c.charCodeAt(0)));
  ecrire(0, "RIFF");
  v.setUint32(4, 36 + audio.length * 2, true);
  ecrire(8, "WAVE");
  ecrire(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, frequence, true);
  v.setUint32(28, frequence * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ecrire(36, "data");
  v.setUint32(40, audio.length * 2, true);
  for (let i = 0; i < audio.length; i++) {
    const s = Math.max(-1, Math.min(1, audio[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}

// ─── Haut-parleur ──────────────────────────────────────────────────────────

/** Nettoie une phrase avant de la dire : pas de markdown, d'émojis ni de liens. */
export function pourLaVoix(t: string) {
  return t
    .replace(/^(Élisée|Elisee)[.,!?]?\s*/i, "")
    .replace(/^(Élisée|Elisee)[.,!?]?\s*/i, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_#`>|~]+/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Joue les phrases dans l'ordre. Chaque phrase est envoyée à la synthèse dès qu'elle est écrite,
 * pendant que la précédente est encore dite : Élisée commence à parler avant d'avoir fini de réfléchir.
 */
export class HautParleur {
  private ctx: AudioContext;
  private volume: GainNode;
  private file: Promise<AudioBuffer | null>[] = [];
  private source: AudioBufferSourceNode | null = null;
  private generation = 0;
  private enLecture = false;
  onParle: (parle: boolean) => void = () => {};

  constructor() {
    this.ctx = new AudioContext();
    this.volume = this.ctx.createGain();
    this.volume.connect(this.ctx.destination);
  }

  async reveiller() {
    if (this.ctx.state !== "suspended") return;
    // Sans geste de l'utilisateur, resume() peut échouer ou rester en attente indéfiniment :
    // on n'attend pas plus d'une demi-seconde, le son se réveillera au premier clic.
    try {
      await Promise.race([this.ctx.resume(), new Promise((ok) => setTimeout(ok, 500))]);
    } catch {}
    if (this.ctx.state === "suspended") {
      const reveil = () => this.ctx.resume().catch(() => {});
      window.addEventListener("pointerdown", reveil, { once: true });
      window.addEventListener("keydown", reveil, { once: true });
    }
  }

  couper(muet: boolean) {
    this.volume.gain.value = muet ? 0 : 1;
  }

  get parle() {
    return this.enLecture || this.file.length > 0;
  }

  dire(phrase: string) {
    const texte = pourLaVoix(phrase);
    if (!texte || !/[\p{L}\p{N}]/u.test(texte)) return;
    const gen = this.generation;
    const audio = fetch("/api/local/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: texte }),
    })
      .then(async (r) => (r.ok && r.status !== 204 ? this.ctx.decodeAudioData(await r.arrayBuffer()) : null))
      .catch(() => null);
    this.file.push(audio);
    if (!this.enLecture) this.lire(gen);
  }

  private async lire(gen: number) {
    this.enLecture = true;
    this.onParle(true);
    while (this.file.length && gen === this.generation) {
      const buffer = await this.file.shift()!;
      if (!buffer || gen !== this.generation) continue;
      await new Promise<void>((fin) => {
        const s = this.ctx.createBufferSource();
        s.buffer = buffer;
        s.connect(this.volume);
        s.onended = () => fin();
        this.source = s;
        s.start();
      });
      this.source = null;
    }
    if (gen === this.generation) {
      this.enLecture = false;
      this.onParle(false);
    }
  }

  /** Coupe net : Jaf a repris la parole. */
  interrompre() {
    this.generation++;
    this.file = [];
    try {
      this.source?.stop();
    } catch {}
    this.source = null;
    if (this.enLecture) {
      this.enLecture = false;
      this.onParle(false);
    }
  }

  async fermer() {
    this.interrompre();
    await this.ctx.close().catch(() => {});
  }
}
