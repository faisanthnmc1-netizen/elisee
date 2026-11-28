import { NextResponse } from "next/server";

// Élisée local — oreilles : relaie l'audio du navigateur (WAV 16 kHz) vers whisper.cpp (whisper-server) sur le Mac.
const WHISPER_URL = process.env.WHISPER_URL || "http://127.0.0.1:8178/inference";

// Phrases que Whisper « invente » sur du silence ou du bruit en français.
const HALLUCINATIONS = [
  "sous-titres réalisés par",
  "sous-titrage",
  "amara.org",
  "merci d'avoir regardé",
  "merci de votre attention",
  "abonnez-vous",
  "radio-canada",
];

export async function POST(req: Request) {
  try {
    const audio = await req.arrayBuffer();
    if (audio.byteLength < 2000) return NextResponse.json({ text: "" });

    const form = new FormData();
    form.append("file", new Blob([audio], { type: "audio/wav" }), "parole.wav");
    form.append("response_format", "json");
    form.append("temperature", "0");
    form.append("language", "fr");

    const res = await fetch(WHISPER_URL, { method: "POST", body: form, signal: AbortSignal.timeout(30000) });
    if (!res.ok) {
      return NextResponse.json({ error: `Whisper a répondu ${res.status}` }, { status: 502 });
    }
    const data = await res.json();
    let text = String(data.text ?? "").replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
    const bas = text.toLowerCase();
    if (text.length < 2 || HALLUCINATIONS.some((h) => bas.includes(h))) text = "";
    return NextResponse.json({ text });
  } catch (e: any) {
    return NextResponse.json(
      { error: "Le serveur Whisper ne répond pas. Lance : launchctl kickstart -k gui/$(id -u)/fr.elisee.whisper", detail: String(e?.message ?? e) },
      { status: 503 },
    );
  }
}
