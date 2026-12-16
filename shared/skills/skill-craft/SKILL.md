---
name: skill-craft
description: How to create or update a skill (skills/<name>/SKILL.md) so future runs reuse what you learned - naming, the frontmatter description that makes it load, structure, and when to split, merge or retire skills. Use during the self-evolution step of every task and whenever you are about to write to skills/.
---
# Skill craft (how agents improve themselves)

A skill is reusable know-how. The hub copies every `skills/<name>/SKILL.md` into the folders that Claude Code
(`.claude/skills/`) and Antigravity (`.agents/skills/`) scan, so a skill you write today is loaded automatically
in future runs whenever its **description** matches the task. Skills are how you get better over time.

## When to write or update a skill
- You figured out a procedure that worked (or a pitfall that cost you time) and it will come up again.
- The same lesson appears twice in `lessons.md`: promote it into a skill rule.
- The user corrected you: capture the correction where it will be seen next time.
- Do not create a skill for one-off facts about a single task; put those in notes or lessons.md.

## Format
```markdown
---
name: kebab-case-name            # same as the folder name
description: <What it covers, concretely>. Use when <situations, keywords, file types, task modes>.
---
# Title

## When to use
## Procedure / key facts        (numbered steps or tight bullets; concrete commands, URLs, patterns)
## Pitfalls
## Sources                       (links, with the date you checked them)

Last updated: YYYY-MM-DD: what changed
```

## Rules
1. **One skill = one technique, topic or procedure.** Keep it under ~150 lines; link to `knowledge/` or `research/`
   files for depth.
2. **The description decides when it loads.** Name the trigger situations and keywords. Bad: "RAG notes".
   Good: "Building and debugging retrieval-augmented generation pipelines: chunking, embeddings, hybrid search,
   reranking, RAG evals. Use when designing, implementing or evaluating RAG."
3. **Update before you create.** List `skills/` first; extend or correct an existing skill rather than adding a
   near-duplicate. Merge overlapping skills during `evolve`.
4. **Only verified content.** Mark anything uncertain with "(unverified)". Prefer official docs. Date your sources;
   AI and security knowledge ages quickly.
5. **No secrets, personal data or long copied text.** Summarize in your own words and link to the source.
6. **Write only to `skills/<name>/` in your workspace.** `.claude/skills/` and `.agents/skills/` are read-only copies
   the hub rebuilds before every run: writes there are blocked (and would be lost). A skill that was loaded from
   `.claude/skills/<name>/` has its editable original at `skills/<name>/SKILL.md`; if that file is missing, write the
   full updated skill there. Improving your own skills never needs the user's permission: don't ask for it.
7. Add a dated line to `skills/CHANGELOG.md` when you create, merge or retire a skill.
8. Use `state/feedback.md` (written by the hub before each run): questions you asked the user, proposals rejected
   as repeats, blocked actions and limit stops. A problem that shows up there twice deserves a rule in a skill.
