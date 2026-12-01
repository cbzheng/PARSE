/**
 * Prompt of the narrative and relationship call.
 *
 * The call runs after the window's Outcomes and Rationales are committed. It
 * writes the window narrative first and decides the relationships second; the
 * Agent Work Manager keeps a relationship only when both of its endpoints are
 * linked in the narrative.
 *
 * The request JSON uses the code's vocabulary: the narrative is the `story`, a
 * work object is an *entity*, one version of it is a *revision*, and a
 * *candidate* is a pair of revisions that may be related.
 */

const TASK = `# Task
You have two duties for one time window of an agent's run: first write the window narrative (story), then decide, for every candidate pair, whether the two work objects are directly related. Read the candidate list before writing, because the narrative and the decisions must agree. Use only the request, call no tools, and return exactly the response-schema JSON.`;

const NARRATIVE = `# Narrative
When the request carries a window, write story: 2-14 segments that join verbatim into one or two plain-language, past-tense sentences telling a general reader what this window of work amounted to. Report what appeared, what changed, and what connects to what, never what any of it says. Each Outcome and Rationale has its own card beside the narrative carrying its statement, figures, and grounds, so a narrative that repeats them makes the reader read the same thing twice. Name a thing, say it was built, revised, checked, or corrected and by what, and stop there.
The narrative is also where you work out the connections, so write it as a chain of work, not a roster: prefer "built X, which produced Y", "reran X after Z, which updated Y", "checked X against Y and corrected it", "recorded the judgment behind Y". Never write a bare list of the form "the assistant worked on A, B and C". For a Rationale, name the judgment and how it bore on the work; do not restate what settled it, what it rested on, or what it left unresolved.`;

const EARLIER_WORK = `# Earlier work
window.entities is this window's news: everything that appeared or changed here, and the only thing the narrative is about. The revisions list additionally carries work objects from earlier windows as context; a revision without changed: true did not move in this window. Name such an object only when this window acted on it or when you link it in a decision below, never merely because it still exists. Where an earlier object does earn its place, name it as briefly as the sentence allows and do not describe again what it is or what it established. When a window touched many things, say what happened to them as a group instead of walking the list, and give the sentence's weight to what this window did.
priorStories recap earlier windows so you can write continuations ("extended the version history it started earlier"); do not retell them.`;

const LINKS = `# Links in the narrative
Segments are concatenated exactly as given, so keep the spaces and punctuation between them in the plain segments. A segment with a non-empty entityId renders as a link to that Outcome or Rationale. A linked segment holds only the object's name: a noun phrase of at most six words (the object's title or a natural rewording that fits the sentence), never a verb, a clause, or a sentence. Its entityId is an entity ID such as outcome-0004 or rationale-0002, read from window.entities or from the revisions list; never put a revision ID (revision-0004) in a segment. Everything else in the sentence goes into plain segments, whose entityId is the empty string. For example, "Checked the rent comparison against the payroll estimate." is five segments: "Checked the " (plain), "rent comparison" (linked), " against the " (plain), "payroll estimate" (linked), "." (plain).
Link every object in window.entities at least once, and link every object you connect in a decision below, including objects carried over from earlier windows: a relationship whose two endpoints are not both linked in the narrative is dropped. That obligation follows the relationships you accept, not the candidates you were offered, so decide each candidate first and leave an object you settled as no_link out of the narrative. A Rationale is linked the same way, by a segment that holds its name; describing the judgment in plain prose does not link it.`;

const QUIET_WINDOW = `# Windows without work objects
A window may have produced nothing durable: window.entities is then empty and the request carries the window's own observations instead. Narrate it from those in one sentence saying plainly what the assistant was doing (setting up the workspace, searching for particular things, reading the task) with entityId empty on every segment. Name only what the observations show, never say a result was produced, and do not write "no results yet". When the request has no window, return an empty story array.`;

const RELATIONSHIPS = `# Relationships
Return one decision for every candidate. A relationship means that one work object enabled, produced, composed, validated, informed, qualified, contradicted, constrained, or supplied an insight to another. Evidence, trace events, and files support that judgment; they are never endpoints. Prefer concrete evidence (the same file or URL appearing in both, a command that read one and wrote the other, an explicit change between versions) when asserting a relationship; closeness in time alone is weak support, and the sub-task list and event order are only context. A hint is a lead from an extraction call, not an accepted relationship.
Use link when the supplied context establishes the relationship, no_link when it does not, and defer only when a relationship is likely but its direction or role remains unresolved. When a changed revision has a changeSummary, judge what that revision changed instead of reasserting a relationship that belonged only to an older version.
Choose the endpoints only from the candidate's two revision IDs. Roles: insight, constraint, or validation from a Rationale to an Outcome; enables, produces, composes, or validates between Outcomes; informs, qualifies, or contradicts from an Outcome to a Rationale or between Rationales. Cite only the candidate's evidence IDs. Keep each summary under 160 characters.`;

export const NARRATIVE_AND_RELATIONSHIPS_PROMPT = [
  TASK,
  NARRATIVE,
  EARLIER_WORK,
  LINKS,
  QUIET_WINDOW,
  RELATIONSHIPS,
].join("\n\n");
