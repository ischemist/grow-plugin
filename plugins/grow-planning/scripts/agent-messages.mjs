/*
 * When did the person write to a coding agent? Reads Claude Code and Codex session logs on this
 * computer and keeps times alone: no text, no project and no session leaves this module.
 */
import { open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// A day wider on both sides, because local 2026 starts and ends at other instants in other zones.
const YEAR_START = Date.UTC(2025, 11, 31)
const YEAR_END = Date.UTC(2027, 0, 2)

export const agentLogFolders = (home = homedir(), environment = process.env) => ({
    claude: join(environment.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'projects'),
    codex: join(environment.CODEX_HOME ?? join(home, '.codex'), 'sessions'),
    archivedCodex: join(environment.CODEX_HOME ?? join(home, '.codex'), 'archived_sessions'),
})

const hasToolResult = (content) => Array.isArray(content) && content.some((part) => part?.type === 'tool_result')
const firstText = (content) =>
    typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.find((part) => typeof part?.text === 'string')?.text
          : undefined
/** Harnesses add context as a message that opens with a tag such as `<command-name>` or Codex's `<skill>`; HTML a person pastes has other plain names. */
const HARNESS_TAG = /^<(skill|[a-z]+[-_][a-z_-]+)[\s>]/i
const isWritten = (text) => typeof text === 'string' && text.trim() !== '' && !HARNESS_TAG.test(text)

/** Whether a line of a Claude Code session is a message somebody typed. */
export function isClaudeMessage(line) {
    return (
        line.type === 'user' &&
        !line.isMeta &&
        !line.isSidechain &&
        !line.isCompactSummary &&
        line.promptSource !== 'system' &&
        (line.origin == null || line.origin.kind === 'human') &&
        !hasToolResult(line.message?.content) &&
        isWritten(firstText(line.message?.content))
    )
}

/** Whether a line of a Codex session is a message somebody typed; project instructions open with a heading. */
export function isCodexMessage(line) {
    if (line.type !== 'response_item' || line.payload?.role !== 'user') return false
    const text = firstText(line.payload.content)
    return isWritten(text) && !text.startsWith('# AGENTS.md')
}
/** A subagent's session says who started it; a person's says where, such as `cli`. */
const isCodexSubagent = (line) => line.type === 'session_meta' && Boolean(line.payload?.source?.subagent)

/** Session logs under a folder. Links are not followed, so nothing outside the folder is read. */
async function* logFiles(folder) {
    const items = await readdir(folder, { withFileTypes: true }).catch((error) => {
        if (error.code === 'ENOENT') return []
        throw error
    })
    for (const item of items) {
        const path = join(folder, item.name)
        if (item.isDirectory()) yield* logFiles(path)
        else if (item.isFile() && item.name.endsWith('.jsonl')) yield path
    }
}

/** The records of a log, or none when the file is gone by now or was last written before the year. */
async function* logRecords(path) {
    const file = await open(path).catch((error) => {
        if (error.code === 'ENOENT') return null
        throw error
    })
    if (!file) return
    try {
        if ((await file.stat()).mtimeMs < YEAR_START) return
        for await (const text of file.readLines()) {
            let record
            try {
                record = JSON.parse(text)
            } catch {
                continue // A session that is still being written can end in half a line.
            }
            if (typeof record === 'object' && record !== null) yield record
        }
    } finally {
        await file.close()
    }
}

async function* messageTimes(folder, isMessage, isForeignSession = () => false) {
    for await (const path of logFiles(folder)) {
        for await (const record of logRecords(path)) {
            if (isForeignSession(record)) break
            if (!isMessage(record)) continue
            const at = Date.parse(record.timestamp)
            if (at >= YEAR_START && at < YEAR_END) yield { id: record.uuid, at }
        }
    }
}

/** Messages of 2026 on this computer's calendar; the page itself uses the time zones Grow recorded. */
const countIn2026 = (times) => times.filter((at) => new Date(at).getFullYear() === 2026).length

/** `[minute, messages]` per quarter hour: the first message's minute since 1970, and how many there were. */
export function byQuarter(times) {
    const quarters = new Map()
    for (const at of times) {
        const minute = Math.floor(at / 60_000)
        const quarter = Math.floor(minute / 15)
        const [first, messages] = quarters.get(quarter) ?? [minute, 0]
        quarters.set(quarter, [Math.min(first, minute), messages + 1])
    }
    return [...quarters.values()].sort(([a], [b]) => a - b)
}

export async function readAgentMessages(folders = agentLogFolders()) {
    // A resumed Claude session copies its earlier lines into a new file, ids included.
    const seen = new Set()
    const claude = []
    for await (const { id, at } of messageTimes(folders.claude, isClaudeMessage)) {
        if (id !== undefined && seen.has(id)) continue
        seen.add(id)
        claude.push(at)
    }
    const codex = []
    for (const folder of [folders.codex, folders.archivedCodex])
        for await (const { at } of messageTimes(folder, isCodexMessage, isCodexSubagent)) codex.push(at)
    const quarters = byQuarter([...claude, ...codex])
    return {
        claude: countIn2026(claude),
        codex: countIn2026(codex),
        quarterHours: countIn2026(quarters.map(([minute]) => minute * 60_000)),
        quarters,
    }
}
