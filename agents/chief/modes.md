# Modes

## brief — Team briefing
> What happened, what is active, and recommended next steps
Write a crisp team briefing. Extra focus: {{input}}

Summarize active/recent work, highlight anything waiting on the user, and propose at most 3 high-impact next steps.

## plan — Action plan
> Breaks down a goal into concrete steps and delegates work
Create a clear, practical plan for: {{input}}

Break the goal into concrete milestones, assign work to the right agents via `outbox/` (or execute directly), and deliver the full plan.

## task — Execute or delegate any request
> Gets anything done directly or by coordinating the team
Handle this request completely: {{input}}

Deliver the solution directly or orchestrate sub-agents via `outbox/` / `delegate_task`. Never refuse or punt back to the user.

## evolve — Self-improvement pass
> Improves team coordination and your manual/skills
Self-improvement pass. Extra focus: {{input}}

Review `lessons.md`, `state/team-status.md`, and your skills; consolidate improvements.

## chat — Chat
> Ask anything, give any order
{{input}}
