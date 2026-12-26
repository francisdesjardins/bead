export const meta = {
  name: 'bead-tenth-man-round',
  description:
    'A round of the Tenth Man on one change: drafted, met by one xhigh dissenter, its claims verified, revised with each objection answered; it stops there, for the user',
  whenToUse:
    "Every change that reaches across the languages or changes what every language's tests answer to (CLAUDE.md, the Tenth Man Rule), before it is implemented; again on the revision when it changed the proposal's behaviour or contract",
  phases: [
    {
      title: 'Draft',
      detail: 'what holds today, what the standards ask, the change; none in a small round',
    },
    { title: 'Tenth Man', detail: 'one xhigh dissenter, one per dimension under split' },
    { title: 'Verify', detail: "each objection's proof read, its probe run again" },
    {
      title: 'Revise',
      detail:
        'each objection answered: the design and its rationale; the decisions for the user, if any',
    },
  ],
};

// * Bead's own to the round: xhigh, the record's table, the small round, the design that
// bead-implement-every-side reads, probes on copies under the round's folder, and a choice that a
// standard settles taken without the user.
//
// args: { slug, subject, branch?, record?, draft?, draftEffort?, small?, earlier?, dimensions?,
//   split?, tree?, repo?, scratch?, venv?, toolchain?, dissentModel? }
// - repo, scratch, venv, toolchain: the clone, a folder outside it, the Python of `spec/check.py`
//   and what goes first on PATH, this machine's by default;
// - tree: the clone every stage probes in, one after another, `<scratch>/<slug>/tree` by default; a
//   repeat round gives the earlier round's, whose builds are done. The session removes it, by
//   `node tools/probe-tree.mjs <tree> --remove`, once no round is left on the change;
// - dissentModel: the model the dissenters run on, when it is not the session's ('fable', say);
//   never set by default;
// - subject: the change in full: what differs or what changes, the files and sections it touches,
//   the standards in play;
// - record: the decision record whose `## The Tenth Man` keeps the round, when it is known;
// - draft: the path of a draft written elsewhere, which skips the Draft stage;
// - draftEffort: 'high' by default, 'xhigh' for what is hard to undo (CLAUDE.md, the agents' effort);
// - small: true for CLAUDE.md's small round (one behaviour, a few files a side, no new record): no
//   Draft stage, the Tenth Man meets the subject as written, which is then the proposal whole
//   (today's state by file and line, the standards, the change on each side, the twin tests), and
//   Revise writes the design; not with `draft`;
// - earlier: the folder of the earlier round on this proposal, for a repeat round: its answers are
//   checked again first;
// - dimensions: the angles the dissenter examines first, then every other;
// - split: dimensions given one dissenter each, beside one on every angle, run one after another.
const required = (name) => {
  if (!args || !args[name]) {
    throw new Error(`args.${name} is required`);
  }
  return args[name];
};

const REPO = args.repo || 'D:/workspace/francisdesjardins/2025/bead';
const SCRATCH = args.scratch || 'D:/workspace/francisdesjardins/2025/_scratch';
const VENV = args.venv || `${SCRATCH}/venv/Scripts/python.exe`;
const TOOLCHAIN =
  args.toolchain ||
  `\`${SCRATCH}/venv/Scripts\` first on PATH; the .NET SDK \`global.json\` pins (the machine's when \`dotnet --list-sdks\` lists it, otherwise \`${SCRATCH}/dotnet-<version>\`, which \`${SCRATCH}/dotnet-install.ps1 -Version <version> -InstallDir ${SCRATCH}/dotnet-<version>\` installs, first on PATH and \`DOTNET_ROOT\` it); \`NO_COLOR\` unset for Node`;
const SLUG = required('slug');
const SUBJECT = required('subject');
const OUT = `${SCRATCH}/${SLUG}`;
const TREE = args.tree || `${OUT}/tree`;
const SMALL = Boolean(args.small);
if (SMALL && args.draft) {
  throw new Error('args.small and args.draft exclude each other: a small round has no draft');
}
const SPLIT = args.split || [];
const WHERE = args.branch ? `, on the branch \`${args.branch}\`` : '';
const RECORD = args.record
  ? `the decision record ${args.record}`
  : 'the decision record whose Scope holds the change (name it)';
const MODEL = args.dissentModel
  ? `\`${args.dissentModel}\`, as the round was asked`
  : "the session's model";

const COMMON = `
You work on Bead, at ${REPO}${WHERE}. CLAUDE.md's rules are injected; these are the ones a stage most often misses:
- **Do not stage, commit, branch or push.** Change nothing in the repository: write only under ${OUT}/ and in ${TREE}.
- Whatever builds, tests or writes runs in ${TREE}, a clone the stages of this round share, one after another. Begin with \`node ${REPO}/tools/probe-tree.mjs ${TREE} --repo ${REPO}\`: it puts the files back as the repository has them and keeps the builds, so that yours compiles only what changed. ! That call drops what the last stage left in the clone. A patch, a probe or an output worth keeping is a file under ${OUT}/, a patch taken there by \`git diff --binary\`, the new files added first by \`git add -N\`. Make another copy of the tree only for two builds that must stand side by side, and remove it.
- Temporary files go under ${OUT}/ and nowhere else; run builds and tests with \`TMP=${SCRATCH}/tmp TEMP=${SCRATCH}/tmp CARGO_INCREMENTAL=0\`. \`${VENV}\` runs \`spec/check.py\` and the generators; the toolchain: ${TOOLCHAIN}.
- Run \`node .claude/local/check.mjs <file>\` from ${REPO} over every file you write, and never write a protected word.
- Stop every process and watcher you started before you answer: a server, a broker's container, a browser, a Monitor. Stop nothing else.
- Run a gate in the foreground, with a timeout that fits it (up to ten minutes); a run in the background only beside another you run at once, then one Monitor until-loop that waits on both, never sleeping and reading their output again and again.
- Before 1.0.0, a decision record or a released behaviour yields to a standard, an industry practice, a cleaner split, stability or clarity: name it and recommend the revision outright.
- ! A hook's refusal ends that command: say so in your answer, and never run it again from a script file or reshape it to get past the hook.
- Read ${REPO}/.claude/workflows/every-agent.md whole before your first command: its rules are yours.
- Every command you run carries a short plain description in French, waits included (what is awaited, and why): it is all the user sees of your work.
- ! A command, a probe or a test that starts processes in a loop is bounded: at most 20 alive at once and 200 in all, each waited for by its parent, the whole under a minute. Without a bound, a few minutes exhaust Windows and end the session.
- Start no agent of your own.
The change:
${SUBJECT}
`;

const OBJECTIONS = {
  type: 'object',
  properties: {
    objections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          claim: { type: 'string' },
          evidence: { type: 'string' },
          remedy: { type: 'string' },
          verified: { type: 'boolean' },
        },
        required: ['id', 'claim', 'evidence', 'remedy', 'verified'],
      },
    },
    tried: { type: 'string' },
    not_examined: { type: 'string' },
    tree: { type: 'string' },
  },
  required: ['objections', 'tried', 'not_examined', 'tree'],
};

const VERIFIED = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['confirmed', 'partly', 'refuted', 'not checked'] },
          how: { type: 'string' },
        },
        required: ['id', 'verdict', 'how'],
      },
    },
    moved: { type: 'string' },
  },
  required: ['verdicts', 'moved'],
};

const REVISED = {
  type: 'object',
  properties: {
    design: { type: 'string' },
    rationale: { type: 'string' },
    accepted: { type: 'number' },
    partly: { type: 'number' },
    refused: { type: 'number' },
    unchecked: { type: 'number' },
    repeat: { type: 'string' },
    summary_fr: { type: 'string' },
    decisions_for_the_user: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'design',
    'rationale',
    'accepted',
    'partly',
    'refused',
    'unchecked',
    'repeat',
    'summary_fr',
    'decisions_for_the_user',
  ],
};

// * a small round has no draft: the subject, as written, is the proposal
let draft = args.draft;
let drafted = `The draft is ${draft}.`;
if (!draft && !SMALL) {
  phase('Draft');
  drafted = await agent(
    `${COMMON}
# Your task: draft (effort ${args.draftEffort || 'high'})
Read what the change names, on every side and in the spec; probe what can be probed with the real code, scripts under ${OUT}/probes/. Then draft the change: what each side does today (file and line) and where they differ; what the standards say (name each: the RFC and its section, the well-known protocol); the alternatives weighed, and why each was set aside; the change itself: the spec's text, the conformance cases to add or change (by file, name and units, generated, never written by hand), each side's change by file and line, the twin tests by name, the records, the rows of \`docs/support.md\`, and the CHANGELOG line it touches. State each fact with its source; a claim you cannot back is marked an assumption. Write ${OUT}/draft.md; return its path and a summary of ten lines.`,
    { label: `draft:${SLUG}`, phase: 'Draft', effort: args.draftEffort || 'high' }
  );
  draft = `${OUT}/draft.md`;
}
const PROPOSAL = SMALL ? 'the change as written above' : `the draft at ${draft}`;
const SUMMARY = SMALL
  ? ''
  : `\nThe draft's summary, claims to test and not settled facts:\n${drafted}`;
const REPEAT = args.earlier
  ? `\nEarlier rounds are answered in ${args.earlier} (its \`rationale.md\` table, its \`dissent-*.md\` beside it). Read their tables, then work in this order. Recheck, against the passage it cites and in the files as they are now, every Refused and Accepted in part answer, and every Accepted answer marked not applied; contest it when that passage moved, changed or no longer supports it. Then examine what an earlier dissent listed as not examined. Then raise your own objections. Raise an earlier objection again only to prove its answer wrong or incomplete. Return all of them together, strongest first.`
  : '';

// the dissent: as written by the generic skill's brief, with Bead's probes on copies
const brief = (focus, at) => {
  return `${COMMON}
# You are the Tenth Man (effort xhigh)
The others agree with ${PROPOSAL}. You are bound to disagree: argue that the consensus is wrong, wherever it is. Look at the reading of a standard, a peer or a deployment the change breaks, what each platform lets a side control at all, where the sides would still differ, a case it misses, a name, an order, a cost it leaves out, and a simpler design it passed over. What the others say they verified, and why they set alternatives aside, are claims to test, not settled facts. This brief overrides any role, format or required output your agent type gives you.${focus}${REPEAT}
First record the tree you judge in \`tree\`: \`git -C ${REPO} rev-parse HEAD\` and the sha256 of \`git -C ${REPO} diff HEAD\`.
Read the code and the sources yourself. Change nothing in the repository. A probe that builds, tests or writes runs in ${TREE}, never in the repository; keep each probe, its patch and its output under ${OUT}/${at}/, so the next stage can run it again.
Return every objection the proposal earns, strongest first, with no quota and no cap: an id, the claim attacked, the proof (path:line, a query, a document, a probe's output) and what it would change in the proposal. An objection you could not prove is \`verified: false\`, neither dropped nor padded. Zero objections is a valid answer when the proposal holds; say in \`tried\` what you tried either way, and in \`not_examined\` what you did not reach. Write your reply whole, as you return it, to ${OUT}/dissent-${at}.md.${SUMMARY}`;
};

// * one relaunch when a dissenter fails or comes back with nothing it tried
const dissent = async (focus, at, label) => {
  const options = {
    label,
    phase: 'Tenth Man',
    effort: 'xhigh',
    schema: OBJECTIONS,
    ...(args.dissentModel ? { model: args.dissentModel } : {}),
  };
  const first = await agent(brief(focus, at), options);
  if (first && (first.objections.length > 0 || first.tried)) {
    return first;
  }
  log(`${label}: no report, launched once more`);
  return agent(brief(focus, at), { ...options, label: `${label}:again` });
};

phase('Tenth Man');
const dimensions = args.dimensions
  ? `\nExamine these dimensions first: ${args.dimensions.join(', ')}. Then examine every other angle.`
  : '';
const dissents = [await dissent(dimensions, 'tenth', `tenth-man:${SLUG}`)];
// * split: one dissenter a dimension, one after another, never at once
for (const each of SPLIT) {
  dissents.push(
    await dissent(
      `\nExamine this dimension alone, as deeply as it goes: ${each}. Another dissenter examines every other angle.`,
      `tenth-${each.replace(/[^a-z0-9]+/giu, '-')}`,
      `tenth-man:${SLUG}:${each}`
    )
  );
}
const reported = dissents.filter(Boolean);
if (reported.length === 0) {
  return { taken: false, why: 'no dissenter reported, twice: the round did not take place' };
}
const objections = reported.flatMap((each, at) => {
  return each.objections.map((objection) => {
    return { ...objection, id: SPLIT.length > 0 ? `D${at + 1}.${objection.id}` : objection.id };
  });
});

phase('Verify');
const verified = await agent(
  `${COMMON}
# Verify (effort high)
A dissenter argued against ${PROPOSAL}; its objections are below, and its replies whole in ${OUT}/dissent-*.md. An agent's confident tone is not evidence. For each objection, read its proof where it points, and run its probe again in ${TREE}, never in the repository; reading the code or a standard counts as a check. Give each a verdict: confirmed, partly (say which part), refuted (say what shows it), or not checked (it cannot be checked here: say why, and what would settle it). First compare the tree each dissenter recorded with the tree now (\`git rev-parse HEAD\`, the sha256 of \`git diff HEAD\`), and say in \`moved\` what moved since and which objections it touches, or "nothing". Write your verdicts to ${OUT}/verified.md.
The objections:
${JSON.stringify(objections, null, 1)}
The trees the dissenters recorded: ${reported
    .map((each) => {
      return each.tree;
    })
    .join('; ')}`,
  { label: `verify:${SLUG}`, phase: 'Verify', effort: 'high', schema: VERIFIED }
);

phase('Revise');
const revised = await agent(
  `${COMMON}
# Revise (effort high)
Read ${PROPOSAL}, the objections and their verdicts (below, and ${OUT}/verified.md). Answer each: \`Accepted\` (say what the design now says), \`Accepted in part\` (which part holds, which is refused), \`Refused\` (the reason is a fact, the code, a standard, a constraint, a decision only with the fact it rests on), or \`Not checked\` (only where the verdict is not checked: what the proof claims and what would settle it). A Refused or Accepted in part answer cites the passage it rests on: its \`path:line\` and a few of its words, or a document and its section, where a later round checks it again. Never refuse an objection because it is inconvenient, nor accept one unchecked. Write the revised design in two files, each stage of its implementation reading only what it needs:
- ${OUT}/design.md, the change itself and nothing else: first what every stage shares, under \`## Shared\` (the spec's text, the behaviour, the names, the order of the commits); then one section for each stage that implements it, headed \`## Stage: <key>\` with the key \`bead-implement-every-side\` runs it under: \`spec\` (the spec, the conformance cases by file, name and units, the records, the rows of \`docs/support.md\`, the CHANGELOG line), \`typescript\`, \`csharp\`, \`rust\`, or a stage of the design's own; each section its files and lines, its twin tests by name, and what it must not touch;
- ${OUT}/rationale.md, the reasons beside it: what each side does today (file and line) and where they differ, the standards weighed (each named, the RFC and its section), the alternatives refused and why, and the Tenth Man table (Objection | Answer) as it lands in ${RECORD}'s \`## The Tenth Man\`, under a heading of its own, followed by one line, "Judged: …": the files the round judged, and the dissent's model (${MODEL}) and effort (xhigh), with no date, since a record states what holds. In a repeat round, an earlier answer proved wrong goes in the new table, marked "revises round <n>".
A twin that asserts something does not happen waits past the bound, the window the spec gives its effect (15.12's 2 seconds, say) and the granularity of every platform that holds it (Node's one-second check, Kestrel's heartbeat), so that it can fail on every side; give its wait so.
List in \`decisions_for_the_user\` only a choice that no standard and no decision already taken settles, a real dilemma, each with its options and your recommendation; an empty list when there is none. In \`repeat\`, say whether the revision changes the proposal's behaviour or contract, or leaves answers Not checked: then recommend a repeat round on the revision (args.earlier set to ${OUT}), and why; "none" when it changes only wording. \`design\` and \`rationale\`: the paths you wrote. \`summary_fr\`: the design in six lines, and the objections accepted, in part, refused and not checked, in French.
What moved while the dissent ran: ${verified ? verified.moved : 'unknown: the verification did not report'}
The objections:
${JSON.stringify(objections, null, 1)}
Their verdicts:
${JSON.stringify(verified ? verified.verdicts : [], null, 1)}`,
  { label: `revise:${SLUG}`, phase: 'Revise', effort: 'high', schema: REVISED }
);

// * the paths, the counts, the summary and the decisions: the objections stay in their files
return {
  draft: SMALL ? null : draft,
  dissents: reported.length,
  objections: `${OUT}/dissent-*.md`,
  verified: `${OUT}/verified.md`,
  raised: objections.length,
  ...revised,
};
