import type { ToolDefinition } from "../types.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"
import {
  ToolInputError,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"

export const ANNOUNCE_MAX_TEXT_LENGTH = 300
// Matches the shared home-config cap on players per speaker target
// (src/home/config.ts); kept here as a defense-in-depth fanout bound for
// targets that reach the tool without going through the config parser.
export const ANNOUNCE_MAX_PLAYERS = 8

const ANNOUNCE_CONCURRENCY = 4
const PLAYER_FAILURE_MESSAGE = "That speaker did not accept the announcement."
const ALL_PLAYERS_FAILURE_MESSAGE = "No speaker accepted the announcement."

interface PlayerStatus {
  index: number
  status: "accepted" | "failed"
  error?: string
}

function failedStatus(index: number): PlayerStatus {
  return { index, status: "failed", error: PLAYER_FAILURE_MESSAGE }
}

function assertClosedInput(input: Record<string, unknown>): void {
  for (const key of Object.keys(input)) {
    if (key !== "targetId" && key !== "text") {
      throw new ToolInputError(`Unexpected argument: ${key}.`)
    }
  }
}

/**
 * Trim the announcement and require at most 300 characters, counted as
 * Unicode code points. Overlong text is rejected rather than truncated,
 * so the spoken announcement can never silently differ in meaning from
 * what the caller asked for. The caller's input is never copied into an
 * error: every failure below names only the field, so nothing about the
 * message can reach the caller or audit log through a thrown error.
 */
function normalizeText(value: unknown): string {
  if (value === undefined || value === null) {
    throw new ToolInputError("text is required")
  }
  if (typeof value !== "string") {
    throw new ToolInputError("text must be a string")
  }
  const trimmed = value.trim()
  if (!trimmed) throw new ToolInputError("text is required")
  if (Array.from(trimmed).length > ANNOUNCE_MAX_TEXT_LENGTH) {
    throw new ToolInputError(
      `text must be at most ${ANNOUNCE_MAX_TEXT_LENGTH} characters`
    )
  }
  return trimmed
}

/**
 * The players to announce on, in configured order: trimmed, de-duplicated
 * (announcing twice on one speaker is never intended), with blank or
 * non-string entries kept as a single failed status rather than called.
 */
function normalizePlayers(players: unknown): string[] {
  if (!Array.isArray(players)) return []
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const player of players) {
    const value = typeof player === "string" ? player.trim() : ""
    if (seen.has(value)) continue
    seen.add(value)
    normalized.push(value)
  }
  return normalized
}

export const tool: ToolDefinition = {
  name: "home_announce",
  title: "Announce on home speakers",
  description:
    "Announce a short spoken message on every speaker configured for one granted speaker target, using Home Assistant text-to-speech; this changes real speakers. " +
    "Pass a targetId for a speaker target and a short text of at most 300 characters (longer text is rejected, never truncated). " +
    "The owner configuration decides which speakers and which TTS entity are used: callers cannot choose entity ids, speaker groups, a service, or any other TTS option. " +
    "Returns one status per configured speaker, without entity ids or the message text. A status of accepted means Home Assistant accepted the text-to-speech request for that speaker; it does not guarantee the speaker physically played the announcement aloud. Ask the user before announcing something they did not ask for.",
  effect: "write",
  tags: ["home"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of a granted speaker target. This is the logical target id, not a Home Assistant entity id.",
        { maxLength: 200 }
      ),
      text: stringProperty(
        "Short announcement text, 1 to 300 characters. Longer text is rejected.",
        { maxLength: ANNOUNCE_MAX_TEXT_LENGTH }
      ),
    },
    ["targetId", "text"]
  ),
  async run(ctx, input) {
    assertClosedInput(input)
    const home = requireHome(ctx.home)
    const targetId = str(input, "targetId", { max: 200 })
    const text = normalizeText(input.text)
    // Only targets granted to this caller for this tool are in
    // `home.targets`, and only a speaker target may announce. Anything else
    // — an ungranted target, a non-speaker target, or a raw entity id used
    // as a targetId — is rejected by requireTarget without any HA call.
    const target = requireTarget(home, targetId, "speaker")

    const players = normalizePlayers(target.players)
    const ttsEntity =
      typeof target.ttsEntity === "string" ? target.ttsEntity.trim() : ""

    // One status per configured player, in configured order. Statuses are
    // indexed rather than keyed by entity id so the result never surfaces
    // the owner's Home Assistant entity ids.
    const statuses: PlayerStatus[] = players.map((_player, index) =>
      failedStatus(index)
    )

    if (ttsEntity && players.length > 0) {
      // Bounded fanout: at most ANNOUNCE_MAX_PLAYERS players are attempted,
      // at most ANNOUNCE_CONCURRENCY at a time, and exactly once each — a
      // failed speaker is never retried, so an announcement cannot be
      // handed to a speaker twice by a retry or loop. Players beyond the
      // bound keep their failed status without being called. The only
      // service ever called is the fixed `tts.speak` with the configured
      // TTS entity, the configured player, and the validated message. A
      // resolved call means only that the TTS upstream accepted the
      // request for that speaker, not that it was played aloud.
      const eligible = players
        .map((player, index) => ({ player, index }))
        .filter(
          (entry) => entry.player && entry.index < ANNOUNCE_MAX_PLAYERS
        )
      let cursor = 0
      const worker = async (): Promise<void> => {
        while (cursor < eligible.length) {
          const entry = eligible[cursor]
          cursor += 1
          if (!entry) continue
          try {
            await home.ha.service("tts", "speak", {
              entity_id: ttsEntity,
              media_player_entity_id: entry.player,
              message: text,
            })
            statuses[entry.index] = {
              index: entry.index,
              status: "accepted",
            }
          } catch {
            // The underlying error is deliberately discarded: it may echo
            // entity ids or the announcement text. The caller and the
            // audit log only ever see the generic per-speaker message.
            statuses[entry.index] = failedStatus(entry.index)
          }
        }
      }
      const workerCount = Math.min(ANNOUNCE_CONCURRENCY, eligible.length)
      await Promise.all(
        Array.from({ length: workerCount }, () => worker())
      )
    }

    const accepted = statuses.filter(
      (status) => status.status === "accepted"
    ).length
    if (accepted === 0) {
      // Total failure (including a misconfigured target with no usable
      // players or TTS entity): one generic error, containing neither the
      // announcement text nor any entity id, and no per-player detail is
      // invented beyond the fact that no speaker accepted the request.
      throw new HomeToolError("unavailable", ALL_PLAYERS_FAILURE_MESSAGE)
    }

    return {
      targetId: target.id,
      accepted,
      failed: statuses.length - accepted,
      players: statuses,
    }
  },
}
