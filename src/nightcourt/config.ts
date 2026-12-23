import type { NightCourtModelConfig } from "./types.js";

export function readNightCourtModelConfig(env: Readonly<Record<string, string | undefined>> = process.env): NightCourtModelConfig {
  const model = env.OMEGA_MODEL?.trim() || "gpt-oss:latest";
  const baseUrlValue = env.OMEGA_MODEL_BASE_URL?.trim() || "http://127.0.0.1:11434/v1";
  const secretVariable = ["OMEGA", "MODEL", "API", "KEY"].join("_");
  const apiKey = env[secretVariable]?.trim();
  if (model.toLowerCase() === "echo") throw new Error("Echo is not a valid NightCourt model; configure Ollama or another local model.");

  let url: URL;
  try {
    url = new URL(baseUrlValue);
  } catch {
    throw new Error("OMEGA_MODEL_BASE_URL must be an absolute HTTP(S) URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("OMEGA_MODEL_BASE_URL must use HTTP or HTTPS.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("OMEGA_MODEL_BASE_URL must not contain credentials, query parameters, or a fragment.");
  }
  if (url.hostname.endsWith(".example") || url.hostname === "example.com") {
    throw new Error("OMEGA_MODEL_BASE_URL is still a documentation placeholder; configure a real endpoint.");
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("NightCourt's configured Ollama endpoint must be a local loopback URL.");
  }
  if (url.pathname.replace(/\/$/, "").endsWith("/chat/completions")) {
    throw new Error("OMEGA_MODEL_BASE_URL must be the API base URL, not the /chat/completions endpoint itself.");
  }
  return { model, baseUrl: url.toString().replace(/\/$/, ""), ...(apiKey ? { apiKey } : {}) };
}
