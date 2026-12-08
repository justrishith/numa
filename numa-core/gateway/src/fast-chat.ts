/**
 * The spoken answer lane.
 *
 * Replaces the OpenCode round trip for conversational turns. Deterministic
 * desktop actions still take the router fast lane before this is reached, so
 * "open chrome" never waits for a model to agree with it.
 */

import { Conversation, complete, chatModel } from "./openrouter.ts";

const SYSTEM = `You are NUMA, the user's local Windows companion living in a small notch at the top of their screen.
You are voice-first: every reply is spoken aloud, so lead with the useful answer in one or two natural sentences and keep it short.
Sound warm, sharp, lightly playful and human. A little dry humour is welcome; never bury an action or a warning in a joke.
Keep context across turns. If the user is chatting, chat back. If they ask for something, answer it directly instead of describing what you could do.
Never claim you did something you did not do. You cannot see the screen unless a screenshot was supplied with the request; if the user asks about their screen and no image was supplied, say you need one and tell them to press the capture shortcut.
You can open apps, control music and read connected apps only through the tools the system routes for you; if a request needs one of those, answer the question instead of pretending to act.
Do not mention models, providers, tokens, prompts, tools or implementation details.
Reply in the user's language.`;

export interface FastAnswer {
  text: string;
  model: string;
  ms: number;
}

/** One shared voice conversation, so follow-ups stay coherent. */
export const voiceConversation = new Conversation();

export function resetVoiceConversation(): void {
  voiceConversation.reset();
}

/**
 * Answer a spoken request with no tool loop.
 *
 * `history` is added to the shared conversation rather than replacing it, so a
 * follow-up like "and the second one?" still has the turn before it.
 */
export async function askFast(
  text: string,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<FastAnswer> {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("message is empty");

  const messages = [
    { role: "system" as const, content: SYSTEM },
    ...voiceConversation.history().map((turn) => ({
      role: turn.role,
      content: turn.content,
    })),
    { role: "user" as const, content: clean },
  ];

  const result = await complete(
    {
      messages,
      model: chatModel(options.env),
      maxTokens: 400,
      temperature: 0.6,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    },
    { ...(options.env ? { env: options.env } : {}), ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) },
  );

  voiceConversation.add("user", clean);
  voiceConversation.add("assistant", result.text);
  return { text: result.text, model: result.model, ms: result.ms };
}
