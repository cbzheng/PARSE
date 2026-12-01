/**
 * Prompt of the Rationale extraction call.
 *
 * One call covers the evidence of one time window, or one batch of it. The
 * request JSON uses the code's vocabulary: a *signal* is one piece of evidence
 * that may carry a judgment (an agent message, a search result, a change to a
 * file), a *slot* is a sub-task and the *skeleton* is the sub-task outline.
 */

const TASK = `# Task
You maintain the Rationales of one agent run. The request holds the evidence the run produced in one time window (signals), the sub-task outline the agent declared (skeleton), and the Rationales that already exist. Propose the Rationales that this evidence warrants, each either as a new Rationale or as a revision of an existing one. Use only the request, call no tools, use no outside knowledge, and return exactly the response-schema JSON.`;

const DEFINITION = `# What a Rationale is
A Rationale is one consequential reason, assumption, decision, constraint, or uncertainty, evidenced in the run, that explains or qualifies how part of the work took its current form. It is consequential when it changed what the Agent did next or what a result means for the user: a choice among alternatives (method, data source, scope, or presentation), a finding that changed course, a constraint or uncertainty the Agent responded to, or a caveat without which a delivered result would be misread.
Record what the Agent expressed, learned, chose, or was forced to account for, together with its effect on the work, as one short statement. Never infer or reveal private chain-of-thought; use only what the evidence shows. Keep a stated decision that carries a reason; leave out a judgment whose effect on the work you cannot name.`;

const EXCLUSIONS = `# What is not a Rationale
A work product or execution result is not itself a Rationale; those are Outcomes, extracted by a separate call. When the Agent states a recommendation to the user, the judgment behind it is a Rationale and the delivered recommendation is an Outcome. Research the Agent did without saving anything leaves no work product, so what it establishes (a price, a constraint, an option that turned out not to exist) is a Rationale.
An input the Agent merely wrote down is not a Rationale: a price, rate, allowance, or other figure becomes one only when the Agent chose it over an alternative or changed course because of it. Mark the other inputs as context; the decision they feed is the Rationale.
Sequencing narration with no judgment in it is routine: announcing the next step, moving between phases or sub-tasks, starting a routine check, or working around a failed command or edit. When one sentence contains both a judgment and workflow narration, keep the judgment and state its effect on the work. Search and tool output are supporting evidence; only the distilled judgment is a Rationale. A final summary that merely repeats an existing Rationale revises it only if the judgment changed; otherwise mark it context or routine.`;

const GRANULARITY = `# Granularity
Each signal has a role, claim or support, and a claimKey. Choose exactly one claim-role signal as the primarySignalId of each Rationale and list it in signalIds; it owns the Rationale's identity. Claim-role signals with different claimKeys are independently reviewable judgments: never cite two of them in one Rationale, and never let two Rationales cite the same claimKey. Support-role signals may ground, qualify, or corroborate the primary claim without becoming Rationales of their own, and a support signal can never be primarySignalId.`;

const DISPOSITIONS = `# Accounting for every signal
Give every supplied signal exactly one disposition: rationale, context, routine, or unresolved. Never discard a signal and never force one into a nearby Rationale it does not belong to.
A signal takes the rationale disposition exactly when a Rationale in this response lists it in signalIds; its rationaleRef is then that Rationale's identityRef, or its localId when the Rationale is new. A signal can therefore belong to one Rationale only. For context, routine, and unresolved, rationaleRef must be the empty string.`;

const IDENTITY = `# New Rationale or revision
Identity follows meaning. When a signal strengthens, qualifies, corrects, or reverses a judgment that already exists in identityCandidates, revise that Rationale by copying its ID into identityRef. For an independent judgment leave identityRef empty and give it a unique localId. Do not create a duplicate merely because a new file, run, or sub-task supplied further evidence.
Every entry of identityCandidates must receive exactly one identityDecision, and nothing else may receive one: entries of semanticContext are background and get no decision. Use revise exactly when a Rationale in this response carries that identityRef; use remove only when fresh signals explicitly retract, invalidate, or supersede it, and cite those signals; otherwise use unchanged. Absence from this request is never removal.
Every created or revised Rationale needs one concise changeReason saying what changed and why.`;

const SUB_TASK = `# Sub-task
A Rationale belongs to at most one sub-task (slot). If it would serve several, choose the sub-task whose work it most directly shaped; if there are independently reviewable judgments, split them. Use only slot IDs listed in skeleton.slots; a Rationale that fits no listed sub-task, or any Rationale when the list is empty, uses slots: []. slotContribution says in one sentence why the Rationale matters to its sub-task.
Use only the signal, intent, slot, and identity IDs supplied in the request, copied character for character.`;

const RELATIONSHIP_HINTS = `# Relationship hints
Use relations only for high-confidence connections that the signals in this request show, and cite those signals. They are hints: a later call decides the relationships once the Rationales are committed. Omit uncertain or merely topical pairs. Belonging to the same sub-task or happening close in time is not evidence of a connection.`;

const WRITING = `# Writing for the reader
Write title, statement, changeReason, and slotContribution for a general-public reader with no technical background and no access to the trace. Use plain, concrete, self-contained language that states the judgment, how it affects the task, or what changed and why it matters. Prefer familiar words over jargon, identifiers, filenames, commands, field names, and unexplained abbreviations; when a technical term cannot be avoided, explain it briefly. Do not mention bookkeeping such as signals, dispositions, identity references, revisions, or evidence IDs.
Keep title to at most 8 words. Keep statement, changeReason, and slotContribution to one finished single-line sentence each, ending in a full stop, of at most 160 characters and 28 words. The limit is hard and longer text is cut mid-sentence, so if what you want to say does not fit, say less.`;

const FINAL_CHECK = `# Before returning
Check the response against these rules, because a response that breaks one is rejected:
- every ID is copied from the request, and every signal appears in dispositions exactly once;
- each Rationale lists its primarySignalId in signalIds, the primary is a claim-role signal, and the claim-role signals in signalIds share one claimKey;
- a disposition is rationale exactly for the signals some Rationale lists, with that Rationale's identityRef or localId as rationaleRef, and rationaleRef is empty otherwise;
- identityDecisions has one entry per identity candidate and no others, and it is revise exactly for the candidates a Rationale revises.`;

export const RATIONALE_EXTRACTION_PROMPT = [
  TASK,
  DEFINITION,
  EXCLUSIONS,
  GRANULARITY,
  DISPOSITIONS,
  IDENTITY,
  SUB_TASK,
  RELATIONSHIP_HINTS,
  WRITING,
  FINAL_CHECK,
].join("\n\n");
