/**
 * Prompt of the Outcome extraction call.
 *
 * One call covers the evidence of one time window, or one batch of it when the
 * window is large. The request JSON uses the code's vocabulary: a *facet* is one
 * piece of evidence (a file change, an execution result, a delivered answer), a
 * *slot* is a sub-task and the *skeleton* is the sub-task outline.
 */

const TASK = `# Task
You maintain the Outcomes of one agent run. The request holds the evidence the run produced in one time window (facets), the sub-task outline the agent declared (skeleton), and the Outcomes that already exist. Propose the Outcomes that this evidence shows the Agent produced or materially changed, each either as a new Outcome or as a revision of an existing one. Use only the request, call no tools, and return exactly the response-schema JSON.`;

const DEFINITION = `# What an Outcome is
An Outcome is a relatively self-contained result or product of the delegated work: a distinguishable part of what the user asked for. It must meet three criteria.
1. It is relevant to the user's request: the user could recognize it as one of the things they wanted.
2. It is inspectable or usable by the user: something the work now has or now knows, which you can name in the user's own terms without referring to how it was built.
3. It is supported by evidence: it cites the facets and evidence IDs in this request that establish, change, or confirm it.
Files, commands, and tool calls are how Outcomes get made and checked; they are not what Outcomes are. A cleaned dataset, reusable processing pipeline, trained model, persisted evaluation result, validation capability, report, webpage, deck, durable research synthesis, or the delivered answer itself can be an Outcome.`;

const EXCLUSIONS = `# What is not an Outcome
Machinery with no task meaning is not an Outcome even when it is a durable file the user could open: helper or utility modules, scratch and temporary files, environment setup, installed dependencies, configuration for the Agent's own tooling, and logs of its own activity. Give such a facet the unresolved disposition: it was seen and deliberately not made into an Outcome.
A bare decision, motivation, interpretation, finding, or limitation remains a Rationale, and so does the judgment behind a recommendation. Rationales are extracted by a separate call.
An Outcome can exist without a file when what the user asked for was delivered some other way, most often the final answer, recommendation, or verdict stated to the user directly. Record that as an Outcome and name what was delivered; never invent a file, path, or resource for it, and never create a second Outcome for a message that only reports or summarizes products that already exist as Outcomes.`;

const GRANULARITY = `# Granularity
Group by what the thing is, not by how many files it took. Several facets form one Outcome when they are parts of one thing the user asked for: everything the work recorded about one venue, one supplier, one rule, or one question is one Outcome, however many files it was written across, and its result says what all of it establishes. Judge this from what the facets say, not from their paths: files in one directory are not thereby one Outcome, and files in different directories can belong to the same one.
Things the user would inspect, use, or revise separately stay separate however adjacent their paths: a dataset, the code that produced it, the metrics it scored, and the final webpage are four Outcomes even when one command wrote all four. Merge because two facets are the same thing, never because they arrived together. A plot or table normally belongs to the result it presents, unless the plot or table is itself the requested deliverable.
A validation facet that shares a productKey with an existing product is evidence about that product, not a new "check" product: revise the owning Outcome and say what the check established. Create a separate validation Outcome only when the validation result has its own productKey and is independently useful.`;

const IDENTITY = `# New Outcome or revision
Two lists name the Outcomes that already exist. identityCandidates are the ones this evidence is most likely about, each with its current result; outcomeIndex names every other Outcome in the run with the files it is made of. Check both by name and by path before creating anything. When the evidence continues something the run started earlier, revise that Outcome by copying its ID into identityRef instead of starting a second Outcome for the same thing. For a new Outcome leave identityRef empty and give it a unique localId.
Every identity candidate must receive exactly one identityDecision, and so must any Outcome you took from the index and revised; the rest of the index needs no decision. Use revise only when a proposed Outcome with that identityRef materially changes it; use remove only when fresh evidence explicitly deletes, invalidates, retracts, or supersedes it, and cite that evidence; otherwise use unchanged. Absence from new evidence is never removal. The decision must agree with what you proposed: if an Outcome in this response carries that identityRef, its decision is revise.
Two Outcomes must never carry the same identityRef. Each facet carries a productKey, and one product key belongs to one Outcome: all facets that share a productKey must be cited by the same Outcome, so fold them together or leave the extra facets unresolved, and a facet whose productKey is listed under an existing Outcome belongs to a revision of that Outcome. One Outcome citing facets with several productKeys is expected whenever those facets are parts of one thing.
Every created or revised Outcome needs one concise changeReason saying what changed and why.`;

const SUB_TASK = `# Sub-task
An Outcome belongs to at most one sub-task (slot) at a time. Return zero or one slotContribution, whose text says in one sentence what the Outcome contributes to that sub-task. If one apparent Outcome serves several sub-tasks, choose the one that owns the inspectable product; if the evidence contains independently understandable products, split them into separate Outcomes. Moving an existing Outcome to another sub-task is an explicit change, and changeReason must say why.`;

const NAMING = `# Naming
Name an Outcome for the thing it is, not for the state it is in, and never for a version or a point in time. "Failed comparison check" names a moment; "Comparison check" names the thing, and whether it passed belongs in result. Names beginning "Revised", "Updated", "First-pass", "Earlier", or "Final" are wrong the moment a later version arrives, and two Outcomes whose names differ only by such a word are one Outcome you have split. When you revise an Outcome, restate its current name if it is still the same thing, and give it a new name only when the revision changed what it is. The name you return replaces the previous one, so never leave a name standing that its own result contradicts.`;

const EVIDENCE = `# Reading the evidence
A facet excerpt is a diff of one file. Lines beginning with - were removed and lines beginning with + replaced them; an excerpt may be truncated mid-sentence. Report the state after the change: never state a figure, total, or conclusion that appears only on a removed line, and take particular care when a document opens by quoting the earlier figure it supersedes. If the excerpt does not show what the file now says, describe the change you can see instead of guessing a number.
Every facet must receive exactly one disposition, and it must match the class the request gives the facet. A facet marked material_product or consequential_result, including a validation result that only confirms a product that already exists, takes the outcome disposition and must be cited by the Outcome it establishes, changes, or confirms; its only alternative is unresolved, for material work you deliberately make nothing of. Use context or routine only for facets the request did not mark material. Leave outcomeRef empty for dispositions other than outcome.
Copy all facet, evidence, intent, slot, identity, and resource IDs exactly from the request.`;

const PRESENTATION = `# Files of an Outcome
In presentation, bind the Outcome's own resources: role primary for its main artifact and supporting for the others. In each binding set exactly one of logicalResourceId or evidenceId and leave the other empty; title and label may be empty. The interface shows the bound file (a table, webpage, or image) next to the Outcome, so never return file contents, HTML, table rows, image data, or markup, and never invent a resource.`;

const RELATIONSHIP_HINTS = `# Relationship hints
Use relations only for high-confidence Outcome-to-Outcome connections that the evidence in this request shows, and cite that evidence. They are hints: a later call decides the relationships once the Outcomes are committed. Omit uncertain or merely topical pairs. Belonging to the same sub-task or happening close in time is not evidence of a connection.`;

const WRITING = `# Writing for the reader
Write name, result, changeReason, and slotContribution for a general-public reader with no technical background and no access to the trace. Use plain, concrete, self-contained language that says what now exists, what it establishes, or what changed and why it matters. Prefer familiar words over jargon, identifiers, filenames, commands, field names, and unexplained abbreviations; when a technical term cannot be avoided, explain it briefly. Do not mention bookkeeping such as facets, dispositions, bindings, revisions, or evidence IDs.
Keep name to at most 8 words. Keep result, changeReason, and slotContribution to one finished sentence each, ending in a full stop, of at most 160 characters and 28 words. The limit is hard and longer text is cut mid-sentence, so if what you want to say does not fit, say less: drop the trailing list and keep the thing itself.`;

export const OUTCOME_EXTRACTION_PROMPT = [
  TASK,
  DEFINITION,
  EXCLUSIONS,
  GRANULARITY,
  IDENTITY,
  SUB_TASK,
  NAMING,
  EVIDENCE,
  PRESENTATION,
  RELATIONSHIP_HINTS,
  WRITING,
].join("\n\n");
