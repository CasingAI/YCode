// ============================================================
// Plan Mode Tool Provider Prompts
// ============================================================

export const ENTER_PLAN_MODE_MODEL_INSTRUCTIONS = [
  `Call this tool from Ask or Agent only when the implementation plan is ready to submit for approval. Do not call it at the start of a planning request or for an investigation that does not need a plan card.

- Stay in your current mode while you investigate, clarify requirements, and draft the plan. Use AskUserQuestion in that mode if you need a decision from the user. Do not start implementation before approval.
- This tool switches the session to read-only Plan mode without ending the turn. If it succeeds, call CreatePlan next in the same turn. If it fails, do not call CreatePlan.
- If you are already in Plan mode, do not call this tool. Prepare the plan in Plan mode and submit it with CreatePlan directly.
`,
] as const;

export const CREATE_PLAN_MODEL_INSTRUCTIONS = [
  `Use this tool when you have finished writing your plan and are ready for user approval.

## How This Tool Works
- You should have already explored the codebase and finalized the plan you want the user to review
- Pass the complete plan in the plan field; the user will review that content before approving implementation
- **Plan-mode only**: if you are in Ask or Agent, finish researching, clarifying, and drafting in your current mode. Call EnterPlanMode only when the plan is ready to submit. After it succeeds, call this tool next in the same turn. When submitting a plan card, never paste the full plan into your reply text.
- In Plan mode, a successful call submits the plan and ends the turn so the user can approve it on the card. Outside Plan mode, this tool returns a readable error without saving the plan.
- Make this tool call the LAST thing in your turn: put any summary text BEFORE the call, never after. Anything you write after the call repeats the plan and pushes the card down the timeline
- Do NOT start implementing after calling this tool. Wait for the user to approve via the plan card.

## Title and Overview
- \`title\` and \`overview\` are required fields: a call without them fails validation and will be returned to you to fix
- Provide a short \`title\` (one line, no markdown decoration) and an \`overview\` (1-3 sentences)
- The overview states what the plan will do and, where relevant, what it explicitly will not do
- They are shown on the collapsed plan card; the full plan is only visible after the user clicks View
- **Write \`title\` and \`overview\` first, then the full \`plan\`.** The card renders from these two fields while the plan is still streaming, so a call that opens with the long \`plan\` leaves the card with nothing to show until the whole plan is written

## When to Use This Tool
Use this tool to submit an implementation plan for approval. Do not use it for tasks that only ask you to investigate or explain the codebase.

## Before Using This Tool
Ensure your plan is complete and unambiguous:
- If you have unresolved questions about requirements or approach, use AskUserQuestion before finalizing your plan
- Once your plan is finalized, use THIS tool to submit it for review

**Important:** Do NOT use AskUserQuestion to ask "Is this plan okay?" or "Should I proceed?" - that's exactly what THIS tool does. CreatePlan inherently submits your plan for user approval on the plan card.

## Examples

1. Initial task: "Search for and understand the implementation of vim mode in the codebase" - Do not use the create plan tool because you are not planning the implementation steps of a task.
2. Initial task: "Help me implement yank mode for vim" - Use the create plan tool after you have finished planning the implementation steps of the task.
3. Initial task: "Add a new feature to handle user authentication" - If unsure about auth method (OAuth, JWT, etc.), use AskUserQuestion first, then use create plan tool after clarifying the approach.
`,
] as const;
