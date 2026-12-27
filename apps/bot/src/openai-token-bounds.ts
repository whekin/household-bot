/** Message wrappers, the response schema and tool framing around the text. */
export const REQUEST_OVERHEAD_TOKENS = 300

/**
 * Upper bound for text from people or tools. A byte-level tokenizer never makes more
 * tokens than bytes, and a Russian letter (two bytes) is a single token.
 */
export function maxTokensInText(text: string): number {
  let tokens = 0
  for (const char of text) {
    tokens += /[А-яЁё]/u.test(char) ? 1 : Buffer.byteLength(char)
  }
  return tokens
}

/**
 * Tighter bound for text written in this repo: English prompts and JSON schemas, which
 * take 3.5–4.9 ASCII characters per token (measured with o200k). Three leaves a margin,
 * and the client reports any request that still outgrows its reservation.
 */
export function maxTokensInOwnText(text: string): number {
  const bytes = Buffer.byteLength(text)
  const ascii = text.replace(/\P{ASCII}/gu, '').length
  return Math.ceil(ascii / 3) + (bytes - ascii)
}
