// Élisée local — cerveau : relaie la conversation vers Ollama (API native, en flux NDJSON).
// L'API native permet de couper la « réflexion » de Qwen3 (think: false), de régler la taille
// du contexte et de garder le modèle chargé entre deux phrases (keep_alive).

const OLLAMA_URL = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const MODELE = process.env.OLLAMA_MODEL || "qwen3:8b";
const CONTEXTE = Number(process.env.OLLAMA_NUM_CTX || 16384);

export async function POST(req: Request) {
  let corps: any;
  try {
    corps = await req.json();
  } catch {
    return Response.json({ error: "JSON invalide" }, { status: 400 });
  }
  const messages = Array.isArray(corps?.messages) ? corps.messages : null;
  if (!messages) return Response.json({ error: "messages manquants" }, { status: 400 });

  const options: Record<string, number> = {
    num_ctx: CONTEXTE,
    temperature: 0.7,
    top_p: 0.8,
    top_k: 20,
  };
  // Préchauffage : on ne génère qu'un mot, juste pour charger le modèle et mémoriser le début des consignes.
  if (typeof corps.num_predict === "number") options.num_predict = Math.max(1, Math.min(2048, corps.num_predict));

  let res: Response;
  try {
    res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODELE,
        messages: messages.map((m: any) => ({ role: String(m.role), content: String(m.content ?? "") })),
        stream: true,
        think: false,
        keep_alive: "30m",
        options,
      }),
      signal: req.signal,
    });
  } catch (e: any) {
    return Response.json(
      { error: "Ollama ne répond pas. Lance : brew services restart ollama", detail: String(e?.message ?? e) },
      { status: 503 },
    );
  }
  if (!res.ok || !res.body) {
    const texte = await res.text().catch(() => "");
    return Response.json({ error: `Ollama a répondu ${res.status}`, detail: texte.slice(0, 500) }, { status: 502 });
  }
  return new Response(res.body, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}
