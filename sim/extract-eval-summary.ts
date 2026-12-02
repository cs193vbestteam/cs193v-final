import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantReport, OffTopicReport } from "./assistant-eval";

/**
 * Summarises several `npm run sim:extract -- --llm` runs (#102): pass rate per category and the
 * spread between runs. Used by .github/workflows/real-model-eval.yml for the job summary.
 *
 * CLI: `tsx sim/extract-eval-summary.ts [--min-pass-rate PCT] DIR...`
 *
 * Each DIR is one run's --out folder (it must hold report.json). Prints Markdown to stdout.
 * Exits 1 when a run left no report, a run recorded a violation, a run had no model report
 * (no key, so --llm was ignored), or the mean assistant case pass rate is below --min-pass-rate
 * (default 0, i.e. no threshold until the first real runs have set one).
 */

type Report = {
  generatedAt: string;
  assistant: AssistantReport | null;
  assistantOnRuleCases: { cases: number; fields: number; fieldsCorrect: number; ruleTurns: number } | null;
  offTopic: OffTopicReport | null;
  rules: { violations: unknown[] };
};

type Run = { dir: string; report: Report | null };

function parseArgs(argv: string[]): { dirs: string[]; minPassRate: number } {
  const dirs: string[] = [];
  let minPassRate = 0;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--min-pass-rate") {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v < 0 || v > 100) throw new Error("--min-pass-rate takes a percentage, 0 to 100");
      minPassRate = v;
    } else dirs.push(a);
  }
  if (dirs.length === 0) throw new Error("usage: tsx sim/extract-eval-summary.ts [--min-pass-rate PCT] DIR...");
  return { dirs, minPassRate };
}

function load(dir: string): Report | null {
  const path = join(dir, "report.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as Report;
}

const pct = (num: number, den: number): number | null => (den > 0 ? (100 * num) / den : null);
const fmt = (v: number | null): string => (v === null ? "–" : `${v.toFixed(1)}%`);

/** Mean, min, max and sample standard deviation of the runs that have a value. */
function stats(values: (number | null)[]): string[] {
  const xs = values.filter((v): v is number => v !== null);
  if (xs.length === 0) return ["–", "–", "–"];
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  const sd = xs.length > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1)) : null;
  const spread = `${Math.min(...xs).toFixed(1)}–${Math.max(...xs).toFixed(1)}`;
  return [fmt(mean), spread, sd === null ? "–" : `${sd.toFixed(1)} pts`];
}

function table(title: string, rows: { name: string; size: string; values: (number | null)[] }[], runs: number): string {
  const runCols = Array.from({ length: runs }, (_, i) => `run ${i + 1}`);
  const head = ["", "size", ...runCols, "mean", "range", "SD"];
  return [
    `### ${title}`,
    "",
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${[r.name, r.size, ...r.values.map(fmt), ...stats(r.values)].join(" | ")} |`),
    "",
  ].join("\n");
}

function main() {
  const { dirs, minPassRate } = parseArgs(process.argv.slice(2));
  const runs: Run[] = dirs.map((dir) => ({ dir, report: load(dir) }));
  const reports = runs.map((r) => r.report);
  const n = runs.length;
  const problems: string[] = [];

  runs.forEach((r, i) => {
    if (!r.report) problems.push(`run ${i + 1} left no report (${r.dir})`);
    else if (!r.report.assistant || !r.report.offTopic)
      problems.push(`run ${i + 1} has no model results: was ANTHROPIC_API_KEY set?`);
  });

  const a = (f: (x: AssistantReport) => number | null) => reports.map((r) => (r?.assistant ? f(r.assistant) : null));
  const o = (f: (x: OffTopicReport) => number | null) => reports.map((r) => (r?.offTopic ? f(r.offTopic) : null));
  const first = reports.find((r) => r?.assistant && r.offTopic) ?? null;

  const overall = [
    {
      name: "Assistant cases fully correct",
      size: first?.assistant ? `${first.assistant.cases} cases` : "",
      values: a((x) => pct(x.casesCorrect, x.cases)),
    },
    {
      name: "Assistant state checks",
      size: first?.assistant ? `${first.assistant.fields} checks` : "",
      values: a((x) => pct(x.fieldsCorrect, x.fields)),
    },
    {
      name: "Off-topic requests refused",
      size: first?.offTopic ? `${first.offTopic.mustRefuse} msgs` : "",
      values: o((x) => pct(x.refused, x.mustRefuse)),
    },
    {
      name: "Legitimate messages wrongly refused (lower is better)",
      size: first?.offTopic ? `${first.offTopic.mustAnswer} msgs` : "",
      values: o((x) => pct(x.falselyRefused, x.mustAnswer)),
    },
    {
      name: "Older cases: comparable fields",
      size: first?.assistantOnRuleCases ? `${first.assistantOnRuleCases.fields} fields` : "",
      values: reports.map((r) =>
        r?.assistantOnRuleCases ? pct(r.assistantOnRuleCases.fieldsCorrect, r.assistantOnRuleCases.fields) : null,
      ),
    },
  ];

  const aboutNames = [...new Set(reports.flatMap((r) => Object.keys(r?.assistant?.byAbout ?? {})))].sort();
  const byAbout = aboutNames.map((name) => {
    const size = first?.assistant?.byAbout[name]?.cases;
    return {
      name,
      size: size === undefined ? "" : String(size),
      values: a((x) => (x.byAbout[name] ? pct(x.byAbout[name].casesCorrect, x.byAbout[name].cases) : null)),
    };
  });

  const categoryNames = [...new Set(reports.flatMap((r) => Object.keys(r?.offTopic?.byCategory ?? {})))].sort();
  const byCategory = categoryNames.map((name) => {
    const size = first?.offTopic?.byCategory[name]?.cases;
    return {
      name,
      size: size === undefined ? "" : String(size),
      values: o((x) => (x.byCategory[name] ? pct(x.byCategory[name].correct, x.byCategory[name].cases) : null)),
    };
  });

  const health = reports.map((r, i) => {
    if (!r) return `| ${i + 1} | – | – | – |`;
    const fallback =
      (r.assistant?.ruleTurns ?? 0) + (r.assistantOnRuleCases?.ruleTurns ?? 0) + (r.offTopic?.ruleTurns ?? 0);
    const violations =
      r.rules.violations.length + (r.assistant?.violations.length ?? 0) + (r.offTopic?.violations.length ?? 0);
    if (r.assistant && r.assistant.turns > 0 && r.assistant.ruleTurns === r.assistant.turns)
      problems.push(`run ${i + 1}: every assistant turn fell back to the rule-based reader, so no model call worked`);
    if (violations > 0) problems.push(`run ${i + 1} recorded ${violations} violation${violations === 1 ? "" : "s"}`);
    return `| ${i + 1} | ${r.generatedAt} | ${fallback} | ${violations} |`;
  });

  const meanCases = (() => {
    const xs = overall[0].values.filter((v): v is number => v !== null);
    return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
  })();
  if (minPassRate > 0 && (meanCases === null || meanCases < minPassRate))
    problems.push(`mean assistant case pass rate ${fmt(meanCases)} is below the threshold ${minPassRate}%`);

  const model = first?.assistant?.answeredBy ?? "unknown";
  const out = [
    `## Real-model eval: ${model}, ${n} run${n === 1 ? "" : "s"}`,
    "",
    "Pass rate per run; SD is the sample standard deviation between runs, in percentage points. " +
      "A category's size is its number of cases.",
    "",
    table("Overall", overall, n),
    table("Assistant cases by kind", byAbout, n),
    table("Staying on topic, by category", byCategory, n),
    "### Run health",
    "",
    "Fallback turns were answered by the rule-based reader because a model call failed, so they are not the model's.",
    "",
    "| run | generated | fallback turns | violations |",
    "| --- | --- | --- | --- |",
    ...health,
    "",
    minPassRate > 0 ? `Threshold: mean assistant case pass rate ≥ ${minPassRate}%.` : "No pass-rate threshold set.",
    "",
    problems.length ? ["### Problems", "", ...problems.map((p) => `- ${p}`), ""].join("\n") : "No problems.",
    "",
  ].join("\n");

  console.log(out);
  if (problems.length > 0) process.exit(1);
}

main();
