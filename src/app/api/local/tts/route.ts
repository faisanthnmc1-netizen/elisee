import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Élisée local — voix : Piper (serveur local) d'abord, voix intégrée de macOS en secours.
const PIPER_URL = process.env.PIPER_URL || "http://127.0.0.1:5005/synthesize";
const MOTEUR = (process.env.ELISEE_TTS || "piper").toLowerCase(); // piper | mac
const VOIX_MAC = process.env.ELISEE_VOIX_MAC || "Rocko (Français (France))";
// < 1 = plus rapide, > 1 = plus lent.
const LENTEUR = Number(process.env.PIPER_LENGTH_SCALE || 0.9);

const executer = promisify(execFile);

async function voixPiper(texte: string): Promise<ArrayBuffer> {
  const res = await fetch(PIPER_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: texte, length_scale: LENTEUR }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Piper a répondu ${res.status}`);
  return res.arrayBuffer();
}

async function voixMac(texte: string): Promise<ArrayBuffer> {
  if (process.platform !== "darwin") throw new Error("La voix macOS n'existe que sur Mac.");
  const fichier = join(tmpdir(), `elisee-${randomUUID()}.wav`);
  try {
    // execFile : le texte est un argument, jamais interprété par un shell.
    await executer("/usr/bin/say", ["-v", VOIX_MAC, "--file-format=WAVE", "--data-format=LEI16@22050", "-o", fichier, texte], {
      timeout: 20000,
    });
    const buf = await readFile(fichier);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  } finally {
    unlink(fichier).catch(() => {});
  }
}

export async function POST(req: Request) {
  let texte = "";
  try {
    texte = String((await req.json())?.text ?? "");
  } catch {
    return Response.json({ error: "JSON invalide" }, { status: 400 });
  }
  texte = texte.replace(/^[\s-]+/, "").slice(0, 1200).trim();
  if (!texte) return new Response(null, { status: 204 });

  const ordre = MOTEUR === "mac" ? [voixMac, voixPiper] : [voixPiper, voixMac];
  let derniereErreur: unknown = null;
  for (const moteur of ordre) {
    try {
      const audio = await moteur(texte);
      return new Response(audio, {
        headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store", "X-Elisee-Voix": moteur === voixMac ? "mac" : "piper" },
      });
    } catch (e) {
      derniereErreur = e;
    }
  }
  return Response.json(
    { error: "Aucune voix disponible (Piper et macOS ont échoué).", detail: String((derniereErreur as any)?.message ?? derniereErreur) },
    { status: 503 },
  );
}
