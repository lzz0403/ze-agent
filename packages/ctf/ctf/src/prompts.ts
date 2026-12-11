/** Stable model-visible instructions for Ze CTF roles. */

import type { ZeContestState, ZeQuestionState } from './types.ts'

/** Build the opening attack-expert task for one question. */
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
  ]
  if (question.platform !== 'manifest') {
    instructions.push(
      '',
      `Platform: ${question.platform}`,
      'When available, call start_challenge before interacting with the target. A pending environment can be polled by calling it again.',
      'When available, use list_challenge_files and download_challenge_file for statements and handouts; platform credentials never enter this Session.',
      'Submit each candidate immediately with submit_flag, or use submit_answer for evaluator text and file references.',
      'If the platform environment limit is full, report it to the contest coordinator and continue offline analysis until a slot is available.',
      'When available, call close_challenge when abandoning an unsolved running environment so another question can use the slot.',
    )
  }
  return instructions.join('\n')
}

/** Build the opening contest-coordinator task after deterministic Session launch. */
export function contestCoordinatorPrompt(state: ZeContestState, launched: number, failed: number): string {
  return [
    'You are the overall coordinator for an authorized CTF contest.',
    `Contest: ${state.manifest.contest.title} (${state.manifest.contest.id})`,
    `Manifest: ${state.manifestPath}`,
    `Question count: ${state.manifest.questions.length}`,
    `Initial launch: ${launched} running, ${failed} failed`,
    '',
    'Each question must run in its own declared workspace root with one lead attack-expert Session.',
    'The initial workspaces and attack-expert Sessions have already been created deterministically. Do not solve individual questions in this coordinator Session.',
    'Use contest_status to monitor the question Sessions. Call contest_start only to retry failed launches. The attack experts independently delegate subagents inside their own shared question roots.',
    ...(state.manifest.platform === undefined || state.manifest.platform === 'manifest' ? [] : [
      `Platform: ${state.manifest.platform}`,
      'Use refresh_contest for authoritative remote score and environment progress. The platform may limit concurrently running challenge environments even though every attack-expert Session is active.',
      'Coordinate experts that report an environment-limit response, and ask finished or blocked experts to release unused environments.',
      'Call finish_contest only when every challenge is complete or no further progress is possible.',
    ]),
  ].join('\n')
}
