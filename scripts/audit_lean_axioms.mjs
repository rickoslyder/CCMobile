#!/usr/bin/env node
/**
 * Programmatic Lean 4 axiom audit:
 *   1. Lexes every .lean file under formal/lean (excluding .lake), stripping
 *      nested `/- ... -/` block comments, `--` line comments, strings, and char literals.
 *   2. Bans `sorry`, `axiom`, and `native_decide` in code.
 *   3. Extracts EVERY `theorem` and `lemma` (with full namespace qualification) across ALL .lean files.
 *   4. Runs `lake env lean --stdin` executing `#print axioms <name>` for every single theorem/lemma
 *      and verifies 0 non-standard axioms (only propext, Classical.choice, Quot.sound allowed).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const LEAN_DIR = resolve(ROOT, 'formal/lean');
const STANDARD_AXIOMS = new Set(['propext', 'Classical.choice', 'Quot.sound']);
const FORBIDDEN_KEYWORDS = new Set(['sorry', 'axiom', 'native_decide']);

function collectLeanFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.lake' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectLeanFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.lean')) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Comment-, string-, and char-literal-aware Lean 4 lexer returning code-only text
 * (comments and literals replaced with spaces preserving newlines for accurate diagnostics).
 */
export function stripLeanCommentsAndLiterals(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let blockDepth = 0;

  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : '';

    if (blockDepth > 0) {
      if (ch === '/' && next === '-') {
        blockDepth += 1;
        out += '  ';
        i += 2;
      } else if (ch === '-' && next === '/') {
        blockDepth -= 1;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    // Start of nested block comment
    if (ch === '/' && next === '-') {
      blockDepth = 1;
      out += '  ';
      i += 2;
      continue;
    }

    // Line comment
    if (ch === '-' && next === '-') {
      while (i < n && src[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    // String literal
    if (ch === '"') {
      out += ' ';
      i += 1;
      while (i < n) {
        if (src[i] === '\\' && i + 1 < n) {
          out += src[i + 1] === '\n' ? '\n' : '  ';
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          out += ' ';
          i += 1;
          break;
        }
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    // Char literal ('a' or '\n', NOT identifier prime like s')
    if (ch === "'") {
      const prev = i > 0 ? src[i - 1] : ' ';
      const isIdentPrime = /[A-Za-z0-9_']/.test(prev);
      if (!isIdentPrime) {
        if (i + 2 < n && src[i + 1] !== '\\' && src[i + 2] === "'") {
          out += '   ';
          i += 3;
          continue;
        }
        if (i + 3 < n && src[i + 1] === '\\' && src[i + 3] === "'") {
          out += '    ';
          i += 4;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function scanLeanFile(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const code = stripLeanCommentsAndLiterals(raw);
  const rel = relative(ROOT, filePath);

  // Check forbidden keywords token-by-token
  const lines = code.split('\n');
  const violations = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const tokens = lines[lineIdx].match(/[A-Za-z_][A-Za-z0-9_']*/g) || [];
    for (const tok of tokens) {
      if (FORBIDDEN_KEYWORDS.has(tok)) {
        violations.push(`${rel}:${lineIdx + 1}: forbidden Lean keyword "${tok}"`);
      }
    }
  }

  // Extract all theorem/lemma declarations with namespace stack
  const nsStack = [];
  const declarations = [];
  for (const line of lines) {
    const nsMatch = /^\s*namespace\s+([A-Za-z_][A-Za-z0-9_'.]*)/.exec(line);
    if (nsMatch) {
      nsStack.push(nsMatch[1]);
      continue;
    }
    const endMatch = /^\s*end(?:\s+([A-Za-z_][A-Za-z0-9_'.]*))?\s*$/.exec(line);
    if (endMatch && nsStack.length > 0) {
      nsStack.pop();
      continue;
    }
    const declMatch = /^\s*(?:(?:private|protected|noncomputable)\s+)*(theorem|lemma)\s+([A-Za-z_][A-Za-z0-9_'.]*)/.exec(line);
    if (declMatch) {
      const name = declMatch[2];
      const fullName = nsStack.length > 0 ? `${nsStack.join('.')}.${name}` : name;
      declarations.push({ kind: declMatch[1], fullName, file: rel });
    }
  }

  return { violations, declarations };
}

function main() {
  const files = collectLeanFiles(LEAN_DIR);
  if (files.length === 0) {
    console.error('[lean-audit] No .lean files found under formal/lean');
    process.exit(1);
  }

  const allViolations = [];
  const allDecls = [];

  for (const file of files) {
    const { violations, declarations } = scanLeanFile(file);
    allViolations.push(...violations);
    allDecls.push(...declarations);
  }

  if (allViolations.length > 0) {
    console.error('[lean-audit] Forbidden Lean constructs detected:');
    for (const v of allViolations) console.error(`  - ${v}`);
    process.exit(1);
  }

  if (allDecls.length === 0) {
    console.error('[lean-audit] No theorems or lemmas found to audit!');
    process.exit(1);
  }

  const auditScript = [
    'import CcmobileTables',
    ...allDecls.map((d) => `#print axioms ${d.fullName}`),
    '',
  ].join('\n');

  const res = spawnSync('lake', ['env', 'lean', '--stdin'], {
    cwd: LEAN_DIR,
    input: auditScript,
    encoding: 'utf8',
  });

  if (res.error) {
    console.error('[lean-audit] Failed to run lake env lean:', res.error);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error('[lean-audit] Lean axiom check failed:\n' + res.stdout + '\n' + res.stderr);
    process.exit(1);
  }

  const stdoutLines = res.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const audited = new Map();
  for (const line of stdoutLines) {
    const noAxioms = /^'([^']+)' does not depend on any axioms$/.exec(line);
    if (noAxioms) {
      audited.set(noAxioms[1], []);
      continue;
    }
    const depends = /^'([^']+)' depends on axioms: \[([^\]]*)\]$/.exec(line);
    if (depends) {
      const axioms = depends[2]
        .split(',')
        .map((a) => a.trim())
        .filter((a) => a.length > 0);
      audited.set(depends[1], axioms);
    }
  }

  let nonStandardCount = 0;
  for (const decl of allDecls) {
    if (!audited.has(decl.fullName)) {
      console.error(`[lean-audit] Missing axiom report for ${decl.fullName} (${decl.file})`);
      process.exit(1);
    }
    const axioms = audited.get(decl.fullName);
    const bad = axioms.filter((a) => !STANDARD_AXIOMS.has(a));
    if (bad.length > 0) {
      console.error(`[lean-audit] Non-standard axioms in ${decl.fullName}: ${bad.join(', ')}`);
      nonStandardCount += bad.length;
    }
  }

  if (nonStandardCount > 0) {
    process.exit(1);
  }

  console.log(
    `[lean-audit] OK — Audited ${allDecls.length} theorems/lemmas across ${files.length} .lean files: 0 forbidden keywords, 0 non-standard axioms.`
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
