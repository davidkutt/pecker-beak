// `bowerbird review [draft]` and `bowerbird status` (plan.md §5, §9). Reports only; they never change a file.
// Their output follows the writer-view rules: holdout inputs show pass or fail, nothing more.
import fs from 'node:fs';
import path from 'node:path';
import { findRoot, loadConfig } from './config.mjs';
import { approvedPrompts } from './approve.mjs';
import { unifiedDiff } from './diff.mjs';
import { draftChecks, draftRun, editedAfterLoop, findDraft, listDrafts } from './drafts.mjs';
import { loadLibrary } from './library.mjs';
import { FINAL_FILE, formatRounds, loopStatus } from './loop.mjs';
import { RUN_FILES, RUN_ID_RE, loadRun, outputPath } from './run.mjs';
import { BowerbirdError, command, fenced, plural, readDoc, readJson, relPath } from './util.mjs';

const RECENT_RUNS = 10;

function draftLine(d) {
  const s = d.data;
  const edited = editedAfterLoop(d) ? ', edited after the loop' : '';
  return `${d.rel}  score ${s.score ?? '?'} ${s.pass ? 'PASS' : 'FAIL'}, stop ${s.stop ?? '?'}, run ${s.run}${edited}`;
}

/** Newer versions of the blocks a draft was made from: [{ ref, used, now }]. */
export function staleSources(library, sources = []) {
  const out = [];
  for (const s of sources) {
    const m = /^(.+)@(\d+)$/.exec(s);
    if (!m) continue;
    const block = library.blocks.find((b) => b.id === m[1]);
    const now = block?.frontmatter?.version;
    if (Number.isInteger(now) && now !== Number(m[2])) out.push({ ref: m[1], used: Number(m[2]), now });
  }
  return out;
}

/** The review report for one draft, as lines. */
export function reviewReport({ config, draft }) {
  const d = draft.data;
  const run = draftRun(config, draft);
  const library = loadLibrary(config.dirs.library, { root: config.root });
  const out = [`# Review: ${d.task} / ${d.variant}`, ''];
  out.push(`- draft: ${draft.rel} (status: ${d.status})`);
  out.push(`- consumer: ${d.consumer}; language: ${d.language ?? 'not set'}; runtime variables: ${(d.runtime_vars ?? []).map((v) => `{{${v}}}`).join(', ') || 'none'}`);
  out.push(`- run ${d.run}, round ${d.round}: score ${d.score}, ${d.pass ? 'PASS' : 'FAIL'}, stop: ${d.stop}`);
  out.push(`- sources: ${(d.sources ?? []).join(', ')}`);

  const edited = editedAfterLoop(draft);
  const checks = draftChecks(draft, run);
  const failed = checks.filter((r) => !r.pass);
  out.push(`- edited after the loop: ${edited ? 'yes' : 'no'}${edited || failed.length ? `; prompt hard checks now: ${failed.length ? `${failed.length} FAIL` : `all ${checks.length} pass`}` : ''}`);
  for (const r of failed) out.push(`  - FAIL ${r.check}${r.value !== null ? ` "${r.value}"` : ''}: ${r.detail}`);
  if (d.library_changed) out.push('- warning: the library changed during the run');
  const stale = staleSources(library, d.sources);
  if (stale.length) out.push(`- newer blocks since the run: ${stale.map((s) => `${s.ref} v${s.used} → v${s.now}`).join(', ')} (compose again to use them)`);

  if (!run) {
    out.push('', `The run folder runs/${d.run}/ is not here (runs/ is not committed), so there is no scorecard to show.`);
  } else {
    const status = loopStatus(run);
    out.push('', '## Rounds', '', ...formatRounds(status.states).map((l) => `    ${l}`));
    const sc = status.states.find((s) => s.round === d.round)?.scorecard;
    if (sc) {
      out.push('', `## Still failing in round ${d.round}`, '');
      if (!sc.failing_criteria.length && !sc.failing_checks.length) out.push('Nothing: every check and criterion passed.');
      for (const c of sc.failing_criteria) {
        const where = [...c.failed_inputs, ...(c.holdout_failures ? [plural(c.holdout_failures, 'holdout input')] : [])].join(', ');
        out.push(`- ${c.id}${c.must ? ' [must]' : ''} ${c.hidden ? '(a criterion for a holdout input)' : c.text} (${c.sources.join(', ')}): failed on ${where}`);
        for (const f of c.fixes) out.push(`  - judge's fix for ${f.input}: ${f.fix}`);
      }
      for (const r of sc.failing_checks.filter((x) => !x.holdout)) out.push(`- hard check on ${r.where}: ${r.check}${r.value !== null ? ` ${r.value}` : ''} (${r.detail})`);
      const hidden = sc.failing_checks.filter((x) => x.holdout).length;
      if (hidden) out.push(`- ${plural(hidden, 'hard check')} failed on holdout inputs`);
      if (sc.judge_top_issues?.length) {
        out.push('', "## Judge's top issues", '');
        for (const t of sc.judge_top_issues) out.push(`- ${t}`);
      }
    }
    const visible = run.inputs.find((i) => !i.holdout);
    const sample = visible ? outputPath(run.dir, d.round, visible) : null;
    if (sample && fs.existsSync(sample)) {
      out.push('', `## Sample output (${visible.id}, round ${d.round})`, '', fenced(fs.readFileSync(sample, 'utf8')));
    }
  }

  const task = library.byType.task.get(d.task);
  const goldenRel = task?.frontmatter?.golden;
  out.push('', '## Diff against the golden prompt', '');
  if (!goldenRel) out.push(`No golden prompt for task ${d.task} yet (approve with --golden to set one).`);
  else if (!fs.existsSync(path.resolve(config.root, goldenRel))) out.push(`The golden prompt ${goldenRel} is missing.`);
  else {
    const goldenText = fs.readFileSync(path.resolve(config.root, goldenRel), 'utf8');
    const golden = readDoc(goldenText)?.body ?? goldenText.trim();
    const diff = unifiedDiff(golden, draft.body, { from: goldenRel, to: draft.rel });
    out.push(diff ? fenced(diff, 'diff') : 'Identical to the golden prompt.');
  }
  return out;
}

export const reviewCommand = command('review', 'Usage: bowerbird review [draft]', async (args, io, { cwd = process.cwd(), env = process.env } = {}) => {
  if (args.length > 1 || args.some((a) => a.startsWith('-'))) throw new BowerbirdError('give at most one draft', 2);
  const { config } = loadConfig({ root: findRoot(cwd), env });
  let draft;
  if (args.length) draft = findDraft(config, args[0], cwd);
  else {
    const drafts = listDrafts(config);
    if (!drafts.length) {
      io.out.write('no drafts waiting for review\n');
      return 0;
    }
    if (drafts.length > 1) {
      io.out.write('drafts waiting for review (name one: bowerbird review <draft>):\n');
      for (const d of drafts) io.out.write(`  ${draftLine(d)}\n`);
      return 0;
    }
    draft = findDraft(config, drafts[0].file, cwd);
  }
  for (const line of reviewReport({ config, draft })) io.out.write(`${line}\n`);
  return 0;
});

// ---------------------------------------------------------------------------------------------------------
// status

/** Recent runs, newest first: [{ id, rounds, best, verdict, final }]. */
export function recentRuns(config, limit = RECENT_RUNS) {
  if (!fs.existsSync(config.dirs.runs)) return [];
  const ids = fs
    .readdirSync(config.dirs.runs, { withFileTypes: true })
    .filter((e) => e.isDirectory() && RUN_ID_RE.test(e.name) && fs.existsSync(path.join(config.dirs.runs, e.name, RUN_FILES.meta)))
    .map((e) => e.name)
    .sort()
    .reverse()
    .slice(0, limit);
  return ids.map((id) => {
    try {
      const run = loadRun(config, id);
      const status = loopStatus(run);
      const scored = status.states.filter((s) => s.scorecard);
      const best = scored.reduce((b, s) => (!b || s.scorecard.score > b.scorecard.score ? s : b), null);
      const finalFile = path.join(run.dir, FINAL_FILE);
      return { id, rounds: status.states.length, best, status, final: fs.existsSync(finalFile) ? readJson(finalFile) : null };
    } catch (err) {
      return { id, error: err.message };
    }
  });
}

export const statusCommand = command('status', 'Usage: bowerbird status', async (args, io, { cwd = process.cwd(), env = process.env } = {}) => {
  if (args.length) throw new BowerbirdError('takes no arguments', 2);
  const { config } = loadConfig({ root: findRoot(cwd), env });
  const drafts = listDrafts(config);
  io.out.write(`Drafts waiting for review (${drafts.length}):\n`);
  for (const d of drafts) io.out.write(`  ${draftLine(d)}\n`);
  if (!drafts.length) io.out.write('  none\n');

  const runs = recentRuns(config);
  io.out.write(`\nRecent runs (${runs.length}):\n`);
  for (const r of runs) {
    if (r.error) {
      io.out.write(`  ${r.id}  broken: ${r.error}\n`);
      continue;
    }
    const best = r.best ? `best ${r.best.scorecard.score} ${r.best.scorecard.pass ? 'PASS' : 'FAIL'} (round ${r.best.round})` : 'no scored round';
    const state = r.status.verdict === 'STOP' ? `STOP ${r.status.reason}` : 'in progress';
    const final = r.final ? `, finalized as ${r.final.draft} (round ${r.final.round})` : r.status.verdict === 'STOP' ? ', not finalized' : '';
    io.out.write(`  ${r.id}  ${plural(r.rounds, 'round')}, ${best}, ${state}${final}\n`);
  }
  if (!runs.length) io.out.write('  none\n');

  io.out.write('\nApproved prompts:\n');
  let any = false;
  for (const consumer of config.consumers) {
    const prompts = approvedPrompts(config, consumer);
    if (!prompts.length) continue;
    any = true;
    io.out.write(`  ${consumer}: ${plural(prompts.length, 'prompt')} (${relPath(config.root, path.join(config.dirs.out, consumer, 'index.json'))})\n`);
    for (const p of prompts) io.out.write(`    ${p.path} v${p.data.version}\n`);
  }
  if (!any) io.out.write('  none\n');
  return 0;
});
