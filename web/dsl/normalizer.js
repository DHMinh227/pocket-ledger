/**
 * Stage 0: Macro Preprocessor (TextNormalizer).
 *
 * Masks quoted strings BEFORE applying phrase/synonym expansions so user
 * descriptions and goal titles are preserved verbatim (fixing the regex
 * collision flaw where keywords inside notes could be rewritten).
 */

const PHRASE_REPLACEMENTS = [
  [/\bwhat's\b/g, 'what is'],
  [/\bdon't\b/g, 'do not'],
  [/\bcan't\b/g, 'cannot'],
  [/\bi'm\b/g, 'i am'],
  [/\ball[- ]?time\b/g, 'all time'],
  [/\bcash\s+flow\b/g, 'cashflow'],
  [/\bincome\s+(?:and|&)\s+(?:expenses?|spending)\b/g, 'cashflow'],
  [/\b(?:expenses?|spending)\s+(?:and|&)\s+income\b/g, 'cashflow'],
  [/\bfood\s+(?:and|&)\s+drink\b/g, 'food'],
  [/\bother\s+income\b/g, 'other_income'],
  [/\bcan\s+i\s+(?:afford|buy|spend)\b/g, 'feasible'],
  [/\bis\s+it\s+feasible\s+(?:to\s+(?:buy|spend)\s+)?/g, 'feasible '],
  [/\bcheck\s+(?:my\s+)?(?:overspending|budget|alerts?)\b/g, 'alert'],
  [/\boverspending\s+alert\b/g, 'alert'],
  [/\boverspend(?:ing)?\b/g, 'alert'],
  [/\bset\s+(?:my\s+)?(?:alert\s+)?threshold(?:\s+to)?\b/g, 'set alert'],
  [/\bset\s+(?:my\s+)?alert(?:\s+to)?\b/g, 'set alert'],
  [/\balert\s+threshold(?:\s+to)?\b/g, 'set alert'],
  [/\b(?:set|add|create|new)\s+(?:a\s+)?(?:savings?\s+)?goal\b/g, 'goal'],
  [/\bsavings?\s+goal\b/g, 'goal'],
  [/\b(?:list|show|view)\s+(?:my\s+|all\s+)?(?:savings?\s+)?goals\b/g, 'goals'],
  [/\bmy\s+(?:savings?\s+)?goals\b/g, 'goals'],
  [/\b(?:remove|cancel)\s+(?:savings?\s+)?goal\b/g, 'delete goal'],
  [/\bdelete\s+(?:savings?\s+)?goal\b/g, 'delete goal'],
  [/\badd\s+income\b/g, 'income'],
  [/\brecord\s+income\b/g, 'income'],
  [/\badd\s+(?:an?\s+)?expense\b/g, 'expense'],
  [/\brecord\s+(?:an?\s+)?expense\b/g, 'expense'],
  [/\blog\s+(?:an?\s+)?expense\b/g, 'expense'],
  [/\blog\s+income\b/g, 'income'],
  [/\bhow\s+much\s+(?:money\s+)?(?:did|do|have)\s+i\s+(?:earn|earned|make|made)\b/g, 'total income'],
  [/^(?:show\s+(?:me\s+)?)?(?:my\s+)?total\s+(?:earnings?|revenue)\b/, 'total income'],
  [/^(?:show\s+(?:me\s+)?)?(?:my\s+)?total\s+cashflow\b/, 'total cashflow'],
  [/^(?:show\s+(?:me\s+)?)?(?:my\s+)?cashflow\b/, 'total cashflow'],
  [/^(?:show\s+(?:me\s+)?)?(?:my\s+)?total\s+income\b/, 'total income'],
  [/^(?:show\s+(?:me\s+)?)?(?:my\s+)?total\s+(?:expenses?|spending)\b/, 'total expense'],
];

/**
 * Normalizes raw user chat text into canonical DSL text while keeping quoted
 * literals completely intact.
 */
export function normalizeInput(raw) {
  const input = String(raw ?? '')
    .trim()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"');

  const quotes = [];
  let masked = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] === '"') {
      const start = i;
      i += 1;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < input.length) i += 2;
        else i += 1;
      }
      if (i < input.length && input[i] === '"') {
        const literal = input.slice(start, i + 1);
        const slot = `__Q${quotes.length}__`;
        quotes.push(literal);
        masked += ` ${slot} `;
        i += 1;
      } else {
        // Leave unterminated quote intact so the Lexer raises LexicalError.
        masked += input.slice(start);
        break;
      }
    } else {
      masked += input[i];
      i += 1;
    }
  }

  let normalized = masked.toLowerCase().replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of PHRASE_REPLACEMENTS) {
    normalized = normalized.replace(pattern, replacement);
  }
  normalized = normalized.replace(/\s+/g, ' ').trim();

  return normalized.replace(/__q(\d+)__/g, (_, index) => quotes[Number(index)] ?? '');
}
