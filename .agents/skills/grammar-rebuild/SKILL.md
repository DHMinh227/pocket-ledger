---
name: grammar-rebuild
description: >-
  Use this skill when modifying MoneyChatLexer.g4 or MoneyChatParser.g4 or adding
  new natural-language chat question patterns in Pocket Ledger.
---

# ANTLR Grammar Rebuild Workflow

## Steps

1. Edit `grammar/MoneyChatLexer.g4` and/or `grammar/MoneyChatParser.g4` (never hand-edit `web/generated/*`).
2. Ensure Java 11+ and `.tools/antlr-4.13.2-complete.jar` (or `MONEY_CHAT_ANTLR_JAR`) are present, then regenerate lexer and parser:
   `npm.cmd run grammar`
3. Update `web/ast.js`, `web/semantic.js`, `web/evaluator.js`, and `web/chat.js` as needed while keeping calendar resolution out of `ast.js` and formatting out of `evaluator.js`.
4. Run unit and chat regression tests:
   `npm.cmd test`
5. Rebuild `dist/` and verify browser chat behavior if UI changed:
   `npm.cmd run build`
   `npm.cmd run test:browser -- --project=chromium`
