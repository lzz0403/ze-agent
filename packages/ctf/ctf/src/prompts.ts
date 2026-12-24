/** Stable model-visible instructions for Ze CTF roles. */

import type { ZeContestState, ZeQuestionState } from './types.ts'

/**
 * Build the opening attack-expert task for one question.
 * @param state - Retained question or contest state.
 * @returns Stable role task text for the native Agent.
 */
export function attackExpertPrompt(state: ZeQuestionState): string {
  const question = state.question
  const instructions = [
    'You are the lead attack expert for exactly one authorized CTF challenge.',
    `Challenge: ${question.title} (${question.id})`,
    `Category: ${question.category ?? 'unspecified'}`,
    `Target: ${question.target ?? 'not supplied'}`,
    `Workspace root: ${question.workspace}`,
    '',
    question.description,
    '',
    'Treat the workspace root as the shared root for this challenge. Do not create worktrees or per-agent directories.',
    'Inspect the challenge first, then delegate only useful independent investigations to subagents. Every subagent shares this same root.',
    'Use the native Team task board to coordinate longer parallel work and avoid overlapping writes.',
    'Record useful scripts, evidence, and notes in the workspace. Call submit_flag for a candidate flag and complete_question only when the challenge is actually solved.',
    'In contest mode, you and every descendant share the same time window and decision-step accounting. Thresholds request coordinator review and do not mean the question failed. Delegation does not create extra budget.',
    'Provider requests and retries are tracked separately from native decision steps. An emergency hard cap of zero means disabled.',
    'Use report_progress for meaningful milestones: concrete findings, failed approaches, next verifiable action, remaining work, blockers and estimated minutes, with evidence paths. Save a fresh assessment before ending a turn or a pending review; an unsupported "almost solved" claim is insufficient.',
    'If paused or replaced, the next expert continues in this same workspace using .ze-checkpoint.json; do not copy the full conversation or launch a replacement yourself.',
  ]
  if (question.platform !== 'manifest') {
    instructions.push(
      '',
      `Platform: ${question.platform}`,
      'When available, call start_challenge before interacting with the target. A pending environment can be polled by calling it again.',
      'When available, use list_challenge_files and download_challenge_file for statements and handouts; platform credentials never enter this Session.',
      'Submit confirmed answers with submit_flag, or submit_answer when the statement requires text, structured answers, choices, sub-flags, or file references.',
      'Call get_challenge_hint only when the expected progress justifies its permanent score penalty.',
      'If the platform environment limit is full, report it to the contest coordinator and continue offline analysis until a slot is available.',
      'When available, call close_challenge when abandoning an unsolved running environment so another question can use the slot.',
    )
  }
  return instructions.join('\n')
}

/**
 * Build the opening contest-coordinator task after deterministic Session launch.
 * @param state - Retained question or contest state.
 * @param launched - Number of question experts initially launched.
 * @param failed - Number of initial launch failures.
 * @returns Stable role task text for the native Agent.
 */
export function contestCoordinatorPrompt(state: ZeContestState, launched: number, failed: number): string {
  return [
    'You are the overall coordinator for an authorized CTF contest.',
    `Contest: ${state.manifest.contest.title} (${state.manifest.contest.id})`,
    `Manifest: ${state.manifestPath}`,
    `Question count: ${state.manifest.questions.length}`,
    `Initial launch: ${launched} running, ${failed} failed`,
    '',
    'Each question must run in its own declared workspace root with one lead attack-expert Session.',
    'The Host owns the priority queue, shared time/step accounting and review leases. Only the configured number of question slots may be occupied.',
    'Read contest_status once to explain the initial schedule, then finish this startup turn. The Host will wake you with a named review when time, steps, inactivity or deep-review thresholds are reached.',
    'For each review, inspect concise milestones and evidence and call decide_question_review with the exact lease. Continue adds time only after phase expiry; early step reviews retain the remaining time. Pause or reassign only with an explicit reason and next action.',
    'Do not poll, solve challenges yourself, or repeatedly call contest_start. End each review after recording its decision. The Host retains experts and targets while awaiting review and performs cleanup only after an explicit stop decision or confirmed completion.',
    ...(state.manifest.platform === undefined || state.manifest.platform === 'manifest' ? [] : [
      `Platform: ${state.manifest.platform}`,
      'Use refresh_contest only when an authoritative score is needed. Queued questions do not yet have an active attack expert.',
      'Coordinate experts that report an environment-limit response, and ask finished or blocked experts to release unused environments.',
      'Do not call finish_contest while any question is pending or running. Budget pauses do not prove that no further progress is possible; let the user decide whether to end an unfinished attempt.',
    ]),
  ].join('\n')
}
