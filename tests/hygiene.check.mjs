import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const SCAN_ROOTS = ["bin", "src", "docs", "ui/src", "README.md", "package.json"];
const FORBIDDEN_PATTERNS = [
  { name: "Windows user profile path", re: /C:\\Users\\[A-Za-z0-9._-]+/i },
  { name: "macOS user profile path", re: /\/Users\/[A-Za-z0-9._-]+\// },
  { name: "Private project name", re: /surreal-literature|armwrestling-news|personal-vlog|lean-bulk-tracker/i },
  { name: "Private OpenAI/Google key", re: /(sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})/ },
];

function walk(target, out = []) {
  if (!fs.existsSync(target)) return out;
  const st = fs.statSync(target);
  if (st.isFile()) {
    out.push(target);
    return out;
  }
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    walk(path.join(target, entry.name), out);
  }
  return out;
}

const files = SCAN_ROOTS.flatMap((rel) => walk(path.join(ROOT, rel)));
const violations = [];

for (const file of files) {
  const rel = path.relative(ROOT, file);
  const content = fs.readFileSync(file, "utf8");
  for (const rule of FORBIDDEN_PATTERNS) {
    const m = content.match(rule.re);
    if (m) {
      violations.push(`${rel}: matched ${rule.name} -> "${m[0]}"`);
    }
  }
}

if (violations.length > 0) {
  console.error("HYGIENE CHECK FAILED:");
  for (const v of violations) console.error("  -", v);
  process.exit(1);
}

console.log(`HYGIENE CHECK PASSED (${files.length} source files scanned, 0 leaks).`);
