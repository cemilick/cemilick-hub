import { config } from './config.js';

const ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

/** messages: [{ role: 'system' | 'user' | 'assistant', content }] */
export async function chatCompletion(messages) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.groq.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: config.groq.model,
      messages,
      temperature: 0.7,
      max_tokens: 2048,
      // Model reasoning (gpt-oss): batasi "berpikir" agar cepat dan token tidak habis sebelum jawaban.
      ...(config.groq.model.includes('gpt-oss') && { reasoning_effort: 'low' }),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.error?.message || `Groq HTTP ${res.status}`);
  }
  const content = json.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error('Groq mengembalikan jawaban kosong');
  return content;
}
