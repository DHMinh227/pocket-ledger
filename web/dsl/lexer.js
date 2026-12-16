import { LexicalError } from './errors.js';

/**
 * Stage 1: Formal Lexer (Tokenizer).
 *
 * Converts normalized DSL input into a typed token stream without executing any
 * calendar or semantic logic. Raises `LexicalError` on unterminated strings or
 * unrecognized characters.
 */

const MONTHS = new Set([
  'jan', 'january', 'feb', 'february', 'mar', 'march', 'apr', 'april', 'may',
  'jun', 'june', 'jul', 'july', 'aug', 'august', 'sep', 'sept', 'september',
  'oct', 'october', 'nov', 'november', 'dec', 'december',
]);

const TOKEN_SPEC = [
  ['WS', /^[ \t\r\n]+/],
  ['ISO_DATE', /^\d{4}-\d{1,2}-\d{1,2}\b/],
  ['ISO_MONTH', /^\d{4}-\d{1,2}\b/],
  ['SLASH_MONTH', /^\d{1,2}\/\d{4}\b/],
  ['PERCENT', /^\d+(?:\.\d+)?%/],
  ['MONEY', /^\$\d{1,3}(?:,\d{3})*(?:\.\d+)?[km]?\b/i],
  ['MONEY', /^\$\d+(?:\.\d+)?[km]?\b/i],
  ['MONEY', /^\d{1,3}(?:,\d{3})+(?:\.\d+)?[km]?\b/i],
  ['MONEY', /^\d+(?:\.\d+)?[km]\b/i],
  ['MONEY', /^\d+\.\d+\b/],
  ['ORDINAL_DAY', /^(\d{1,2})(?:st|nd|rd|th)\b/i],
  ['INT', /^\d+\b/],
  ['WORD', /^[a-z_]+/i],
  ['QUESTION', /^\?/],
  ['DOT', /^\./],
  ['COMMA', /^,/],
];

export function tokenize(input) {
  const tokens = [];
  let pos = 0;

  while (pos < input.length) {
    if (input[pos] === '"') {
      let end = pos + 1;
      let value = '';
      let closed = false;
      while (end < input.length) {
        if (input[end] === '\\' && end + 1 < input.length) {
          value += input[end + 1];
          end += 2;
          continue;
        }
        if (input[end] === '"') {
          closed = true;
          end += 1;
          break;
        }
        value += input[end];
        end += 1;
      }
      if (!closed) {
        throw new LexicalError('I couldn’t read that: unterminated quotation mark. Close text notes with `"`.');
      }
      tokens.push({ type: 'STRING', value, raw: input.slice(pos, end), pos });
      pos = end;
      continue;
    }

    const slice = input.slice(pos);
    let matched = false;
    for (const [type, regex] of TOKEN_SPEC) {
      const m = regex.exec(slice);
      if (!m) continue;
      matched = true;
      const raw = m[0];
      if (type !== 'WS') {
        if (type === 'WORD' && MONTHS.has(raw.toLowerCase())) {
          tokens.push({ type: 'MONTH', value: raw.toLowerCase(), raw, pos });
        } else if (type === 'ORDINAL_DAY') {
          tokens.push({ type: 'ORDINAL_DAY', value: m[1], raw, pos });
        } else {
          tokens.push({ type, value: type === 'WORD' ? raw.toLowerCase() : raw, raw, pos });
        }
      }
      pos += raw.length;
      break;
    }

    if (!matched) {
      const bad = input[pos];
      throw new LexicalError(`I couldn’t read that: unexpected character "${bad}" at position ${pos + 1}.`);
    }
  }

  tokens.push({ type: 'EOF', value: '', raw: '', pos });
  return tokens;
}
