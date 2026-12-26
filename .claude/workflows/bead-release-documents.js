export const meta = {
  name: 'bead-release-documents',
  description:
    'Bring every document that states what holds and where Bead goes to a release: the records, the spec and its companion, the READMEs, the matrix, CLAUDE.md; what landed in the present, the past out, what is ahead kept ahead; records regrouped or renamed where clearer, a number never given again, every citation moved',
  whenToUse:
    'On a release/* branch, after `tools/release.mjs prepare` and before the finish, which prepare lists among what it owes by hand',
  phases: [
    {
      title: 'Plan',
      detail: 'the documents against what the release carries: the plan and the numbers',
    },
    { title: 'Rewrite', detail: 'each batch of documents, rewritten as of the release' },
    { title: 'Verify', detail: 'each batch held to the code and to what it states' },
    { title: 'Integrate', detail: 'the files moved, the citations, the indexes, every gate' },
    { title: 'Page', detail: 'bead-page-audit, applied: the page held to the release' },
  ],
};

// args: { version, since?, regroup?, notes?, serial?, page?, planOnly?, model?, slug?, repo?,
//   scratch?, venv?, toolchain? }
// - version: the release the documents are brought to, `0.4.0`;
// - since: the last release's tag (`v0.3.0`), the newest `v*` by default;
// - regroup: true has the plan regroup the records, merged, split out or renamed where clearer,
//   what is hard to undo, at xhigh; without it the plan runs at high, every record keeps its
//   file, and a regrouping it would recommend is named in the plan, for a run with `regroup`;
// - notes: what the stages need beyond this, in a few lines;
// - serial: one agent at a time, each batch rewritten then verified before the next, where the
//   quota asks it; the batches run side by side otherwise;
// - page: false leaves the page of beadproto.dev out; held to the release by
//   bead-page-audit, its fixes applied, by default;
// - planOnly: true stops once the plan is written, its batches returned: what a release's run
//   would rewrite, read before it is spent;
// - model: the model of the stages at xhigh, when it is not the session's ('fable', say), none by
//   default: the user asks for it, or a session proposes it with its reason;
// - slug: the folder under `scratch`, `release-docs-<version>` by default;
// - repo, scratch, venv, toolchain: the clone, a folder outside it, the Python of `spec/check.py`
//   and what goes first on PATH, this machine's by default.
if (!args || !args.version) {
  throw new Error('args.version is required');
}
const VERSION = args.version;
const REPO = args.repo || 'D:/workspace/francisdesjardins/2025/bead';
const SCRATCH = args.scratch || 'D:/workspace/francisdesjardins/2025/_scratch';
const VENV = args.venv || `${SCRATCH}/venv/Scripts/python.exe`;
const TOOLCHAIN =
  args.toolchain ||
  `\`${SCRATCH}/venv/Scripts\` first on PATH; the .NET SDK \`global.json\` pins (the machine's when \`dotnet --list-sdks\` lists it, otherwise \`${SCRATCH}/dotnet-<version>\`, which \`${SCRATCH}/dotnet-install.ps1 -Version <version> -InstallDir ${SCRATCH}/dotnet-<version>\` installs, first on PATH and \`DOTNET_ROOT\` it); \`NO_COLOR\` unset for Node`;
const SLUG = args.slug || `release-docs-${VERSION}`;
const SINCE = args.since || 'the newest `v*` tag (`git tag --list "v*" --sort=-v:refname`)';
const OUT = `${SCRATCH}/${SLUG}`;
const TMP = `TMP=${SCRATCH}/tmp TEMP=${SCRATCH}/tmp CARGO_INCREMENTAL=0`;
// * the session's model but where `model` names another, and then only at xhigh
const modelOf = (effort) => {
  return args.model && effort === 'xhigh' ? { model: args.model } : {};
};
const PLAN_EFFORT = args.regroup ? 'xhigh' : 'high';
const REGROUP = args.regroup
  ? 'a record to merge, split, move in the index or rename, and why it is clearer so. No record changes its number, and no number is given twice.'
  : 'a record to move in the index, and why it is clearer so. No record is merged, split or renamed in this run: every record keeps its file, `moves` is empty, and a regrouping you would recommend is named in the plan, with why, for a run with `regroup`.';

const COMMON = `
You work on Bead, at ${REPO}, on its release branch for ${VERSION}, checked out. **The documents** are every tracked file that states what holds and where Bead goes: the decision records (\`docs/decisions/*.md\`) and their index, \`spec/spec.md\` and \`spec/debugging.md\`, \`docs/support.md\`, the READMEs (the root's, \`builder/\`'s, each implementation's, each example's), \`CLAUDE.md\` and \`.claude/workflows/README.md\`. Not the CHANGELOG's released sections, nor what a generator writes, nor the page of beadproto.dev under \`site/\`, which bead-page-audit holds once the documents are written. CLAUDE.md's rules are injected; these are the ones this work turns on:
- **A document is in the present, with its view on what is ahead.** At each release the present moves: what a document said was coming, and that ${VERSION} carries, is stated as what holds; what it said of how things were before, and what only the history of its making explains, leaves it — the CHANGELOG and the commits keep that; what is still ahead stays ahead, said as where Bead goes. A record says why, so that a reason outlives the person who held it: a reason, a cost, a constraint and a refused alternative stay.
- **The spec and its companion move in form alone.** Their tense, their cross-references, an open point or a "to hold" that ${VERSION} closed, a sentence that narrates. A requirement whose meaning would change — a MUST, a SHOULD, a value, an order, a unit's scope — is never changed here: it is a finding for the user, since it needs its own round of the Tenth Man and touches the conformance. A clause's number moves only where the ledgers follow it, by a bare \`--write-units\`, and every conformance file's \`cites\` move with it, by their generators. No unit's text is acknowledged here: a unit whose text moved, even in form, is a finding for the user, with what plays it.
- **Between two releases, records may be regrouped, moved in the index, normalized and renamed** where that makes them clearer: two records of one decision merged, a part that became a decision of its own split out under the next number never given (the index's "The next decision is" line), one theme's records brought together in the index, a name that misleads renamed. **A number, once given, names its decision for good and is never given again** (\`docs/decisions/README.md\`): no record is renumbered, and a record merged into another keeps its file, a short one whose Status says \`merged into\` its successor and links it. Gaps in the numbering stay. A record's round of the Tenth Man stays with its decision: every objection and its answer, its wording compacted where it narrates.
- **Plain prose** (CLAUDE.md, Style): each sentence you write or keep says one thing a reader needs, plainly; a sentence that chains appositives and asides, gives a reason no reader needs, or names another project only as an aside (\`as X does\`) where it is neither the standard followed nor the reader's reference, is a finding: rewrite it in two plain sentences, or cut what it does not need.
- **Do not stage, commit, branch or push.** Temporary files go under ${OUT}/ alone; builds and tests run with \`${TMP}\`; \`${VENV}\` runs \`spec/check.py\` and the generators; the toolchain: ${TOOLCHAIN}.
- ! A hook's refusal ends that command: say so in your answer, and never run it again from a script file or reshape it to get past the hook.
- Run \`node .claude/local/check.mjs <file>\` over every file you write, and never write a protected word.
- Run a gate in the foreground, with a timeout that fits it (up to ten minutes); a run in the background only beside another you run at once, then one Monitor until-loop that waits on both, never sleeping and reading their output again and again.
- Read ${REPO}/.claude/workflows/every-agent.md whole before your first command: its rules are yours.
- Every command you run carries a short plain description in French, waits included (what is awaited, and why): it is all the user sees of your work.
- ! A command, a probe or a test that starts processes in a loop is bounded: at most 20 alive at once and 200 in all, each waited for by its parent, the whole under a minute. Without a bound, a few minutes exhaust Windows and end the session.
- Stop every process and watcher you started before you answer: a server, a broker's container, a browser, a Monitor. Stop nothing else.
- The released sections of \`CHANGELOG.md\` stay as they shipped (\`tools/check-versions.mjs\` holds them): an old number there is never changed.
${args.notes ? `${args.notes}\n` : ''}`;

const PLAN = {
  type: 'object',
  properties: {
    plan: { type: 'string' },
    moves: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
          file: { type: 'string' },
          why: { type: 'string' },
        },
        required: ['from', 'to', 'file', 'why'],
      },
    },
    batches: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          documents: { type: 'array', items: { type: 'string' } },
          task: { type: 'string' },
        },
        required: ['key', 'documents', 'task'],
      },
    },
  },
  required: ['plan', 'moves', 'batches'],
};

const VERDICT = {
  type: 'object',
  properties: {
    batch: { type: 'string' },
    holds: { type: 'boolean' },
    fixed: { type: 'number' },
    left: { type: 'number' },
    forTheUser: { type: 'array', items: { type: 'string' } },
  },
  required: ['batch', 'holds', 'fixed', 'left', 'forTheUser'],
};

phase('Plan');
const planned = await agent(
  `${COMMON}
# Your task: the plan (effort ${PLAN_EFFORT})
Start from what changed since ${SINCE}: the CHANGELOG's section for ${VERSION}, \`git log\` and \`git diff --stat\`, and the diff of each document. **The documents in scope** are those whose files changed since ${SINCE}; those that cite a record, a section of the spec or a file that changed; and those a grep finds stating as ahead what the CHANGELOG's section lists (\`ahead\`, \`yet\`, \`until\`, \`will\`, \`planned\`, \`to come\`, the names of what landed). Read those whole; leave the others, naming them in the plan as out of scope and why. **A batch is for a document with at least one sentence that moves**, each named in the plan by its line: a document in scope that holds as it is goes to no batch, and the plan names it as read and holding, so that no rewriter copies a file unchanged. For each document in scope, say what moves: the sentences that state as coming what ${VERSION} carries; what is past and leaves; what stays ahead; in the spec, what moves in form and what is a finding for the user; ${REGROUP}
Write ${OUT}/plan.md: the plan, document by document, and the records' \`Where Bead goes\` as it is to read. Return \`moves\`, every record whose file changes, \`from\` and \`to\` as four digits and \`file\` a file name: a merged record, \`to\` its successor and \`file\` the successor's file; a renamed one, \`to\` its own number and \`file\` its new name; a part split out, \`from\` the record it leaves, \`to\` the next number never given and \`file\` its file; and \`batches\`: the documents with a sentence that moves, in as many batches as their weight needs, one to six, of about equal weight, the spec and its companion a batch of their own when either is in scope, its key \`spec\`, each a list of the file paths as they are now, with the task for its rewriter: the moves this plan asks of those documents, a record's merges and splits whole within one batch.`,
  // * xhigh where the records regroup, what is hard to undo; high for the documents' tense alone
  { label: 'plan', phase: 'Plan', effort: PLAN_EFFORT, schema: PLAN, ...modelOf(PLAN_EFFORT) }
);

if (args.planOnly) {
  return { plan: `${OUT}/plan.md`, planned };
}

const MOVES = JSON.stringify(planned ? planned.moves : [], null, 1);

// * a stage's report on disk, its return a few lines: the next stage reads the file
const REPORTS = `${OUT}/reports`;
const rewritten = (batch) => {
  return `${REPORTS}/rewrite-${batch.key}.md`;
};
const verified = (batch) => {
  return `${REPORTS}/verify-${batch.key}.md`;
};

const rewrite = (batch) => {
  return agent(
    `${COMMON}
# Your task: rewrite batch ${batch.key} (effort high)
The plan is ${OUT}/plan.md; the records' moves (merged, renamed, split out):
${MOVES}
Your documents: ${batch.documents.join(', ')}. ${batch.task}
Write each as it is to read at ${VERSION} under ${OUT}/documents/, at its path from the repository's root (a renamed record at its new file name, a merged one as its short file naming its successor, a part split out at its new file), and leave the repository as it is: the integration moves the files. A citation of a merged record, in yours, names its successor; of a renamed one, its new file name. Hold each sentence you state in the present to the code and the spec at the release branch's HEAD, reading the code; a claim that does not hold is fixed, never kept. Run \`node .claude/local/check.mjs\` over each file. Write your report whole to ${rewritten(batch)}: document by document, what moved, what you took out and why, every claim you checked, and, for the spec, each requirement you left for the user. Return at most ten lines: what you did, the checks' verdicts, and that path.`,
    { label: `rewrite:${batch.key}`, phase: 'Rewrite', effort: 'high' }
  );
};
const verify = (report, batch) => {
  return agent(
    `${COMMON}
# Your task: verify batch ${batch.key} (effort ${batch.key === 'spec' ? 'xhigh' : 'high'})
The plan is ${OUT}/plan.md; the records' moves (merged, renamed, split out):
${MOVES}
The batch's documents as they are in the repository (${batch.documents.join(', ')}), and as rewritten, under ${OUT}/documents/. Its rewriter's report is ${rewritten(batch)}, in short:
${report}
Your scope is the batch's diff against HEAD, each document's \`git diff --no-index --word-diff <its path> ${OUT}/documents/<its path>\` (a renamed record's against its old path): a sentence the rewrite left as it was is not yours to hold again. Hold the rewrite to this, and fix under ${OUT}/documents/ what fails:
- nothing lost: each decision, consequence, reason, cost, refused alternative and Tenth Man answer the diff takes out of the old records is in the new ones, or its leaving is a past the plan names;
- in the spec and its companion, no requirement changed its meaning: each changed MUST, SHOULD, MAY, value, order or scope put back and named in \`forTheUser\`;
- each sentence the diff adds or changes in the present holds at HEAD, read in the code and the spec, not in the report;
- nothing that ${VERSION} carries is still said as coming, and nothing still ahead is said as done: a grep of the new documents for what the CHANGELOG's section lists;
- no sentence the diff adds narrates how things were, or how the document came to be;
- every citation of a merged record names its successor, of a renamed one its new file name, and every link resolves once the files move; no number is given twice.
Write your verdict whole to ${verified(batch)}: whether the batch holds, what you fixed, and what you left for the integration, each with its file and line, and what is for the user. Return \`holds\`, the counts \`fixed\` and \`left\`, and \`forTheUser\`, a line each.`,
    // * xhigh where a requirement's meaning could move unseen, the spec and its companion; high
    // for the records and the READMEs, whose changed claims the verifier holds to the code
    {
      label: `verify:${batch.key}`,
      phase: 'Verify',
      effort: batch.key === 'spec' ? 'xhigh' : 'high',
      schema: VERDICT,
      ...modelOf(batch.key === 'spec' ? 'xhigh' : 'high'),
    }
  );
};

const serially = async (batches) => {
  const verdicts = [];
  for (const batch of batches) {
    verdicts.push(await verify(await rewrite(batch), batch));
  }
  return verdicts;
};

const batches = planned ? planned.batches : [];
const results = args.serial ? await serially(batches) : await pipeline(batches, rewrite, verify);

phase('Integrate');
const integration = await agent(
  `${COMMON}
# Your task: integrate (effort medium)
The plan is ${OUT}/plan.md; the records' moves (merged, renamed, split out):
${MOVES}
The verified documents are under ${OUT}/documents/. The verdicts, with what each verifier left for you, read first: ${batches
    .map((batch) => {
      return verified(batch);
    })
    .join(', ')}.
1. Move the documents into the repository: \`git mv\` a renamed record, so its history follows, then write its content; write a merged record's file as its short note naming its successor, never removing it; write each other document over its path.
2. Move every citation of a moved record across the repository, outside the released sections of the CHANGELOG: a link's target and text, a bare number (\`0017\`, \`[0017]\`, \`decision 0017\`, \`decisions 0017 and 0022\`) in prose, code comments, tests, the spec, the workflows, the READMEs, \`CLAUDE.md\` and \`docs/support.md\`. A merged record's citation names its successor where it means the decision as it holds; a renamed one's link takes its new file. Then grep every merged number and read each hit left: a released CHANGELOG section's, the merged record's own short file, or a citation that rightly names the decision as it was.
3. The records' index, \`docs/decisions/README.md\`: its tables and their themes, \`Where Bead goes\` as the plan writes it, and "The next decision is …".
4. The CHANGELOG's section for ${VERSION}, under Changed: one line that the documents are brought to ${VERSION}, and, where records merged, each merged number and its successor, so that a reader of an earlier release finds each one.
5. The gates: every generator of \`spec/generators/\` that \`spec/README.md\` lists and \`${VENV} spec/check.py --write-units\`, which follows a renumbered key and acknowledges no text, then \`${VENV} spec/check.py\`, nothing moving but what a clause's move asks, each unit whose text moved a finding for the user; then every command \`node tools/ci-scope.mjs --local --gates\` prints for what the release changes, in its order and from the folders it names, \`${VENV}\` for its \`python\` (\`node tools/check-versions.mjs\` among them: a spec or companion that changed and whose version prepare did not move is a finding for the user: \`node tools/release.mjs prepare\` is run again with its move, never here); the names check over every file \`git status --porcelain\` lists.
6. What the verifiers left that the code, a standard or the plain reading settles — a wording that misstates the code, a pointer, a punctuation outside the spec's units, the order the plan gives what is ahead in, a CHANGELOG line of ${VERSION}'s section that misstates what it tells — you fix here and say so. Only a real choice goes to the user: a requirement's meaning, a unit's text, a behaviour, or two sound outcomes between which the code and the standards do not choose.
Propose one commit, \`docs: the documents as of ${VERSION}\`, its body one or two lines and no attribution, in ${OUT}/commit.txt; run \`node tools/check-commits.mjs --message\` and the names check over it. Write your report whole to ${REPORTS}/integrate.md: what moved, the map, each gate's result, what you settled under 6, and every finding left for the user. Return at most ten lines: what moved, in counts, each gate's verdict and that path, what you settled in one line, then each finding for the user, a line each.`,
  // * medium: the documents are verified, what is left is moving files, citations and gates
  { label: 'integrate', phase: 'Integrate', effort: 'medium' }
);

// * the page states where Bead goes too: held to the release once the documents are, its fixes in
// the working tree beside theirs
let page = null;
if (args.page !== false) {
  phase('Page');
  page = await workflow(
    { scriptPath: `${REPO}/.claude/workflows/bead-page-audit.js` },
    {
      repo: REPO,
      scratch: SCRATCH,
      slug: `${SLUG}/page`,
      apply: true,
      serial: Boolean(args.serial),
      notes: `The release branch for ${VERSION} is checked out; the documents as of ${VERSION} are in its working tree, unstaged, and are the truth the page is held to.`,
    }
  );
}

// * the paths, the counts and what is for the user: the plan and the reports stay in their files
return {
  page,
  plan: `${OUT}/plan.md`,
  moves: planned ? planned.moves.length : null,
  verdicts: results.filter(Boolean),
  reports: REPORTS,
  integration: `${REPORTS}/integrate.md`,
  summary: integration,
};
