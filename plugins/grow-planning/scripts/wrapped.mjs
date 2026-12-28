#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readStories, pageTexts } from '../assets/wrapped-stories.mjs'
import { agentLogFolders, readAgentMessages } from './agent-messages.mjs'
import { request, GrowError } from './client.mjs'
import { readConnectionSelection, resolveConnection } from './connections.mjs'
import { loadCredential } from './credentials.mjs'

const usage = `wrapped.mjs fetch                    Save your tracked year from Grow on this computer
wrapped.mjs messages                 Save when you wrote to Claude Code and Codex here: times only
wrapped.mjs check --stories FILE     Check the pages your agent wrote and print what they will say
wrapped.mjs build [--stories FILE]   Make the page
check and build leave saved message times out unless you add --include-messages
Every command takes --folder DIR; the default is ~/.local/share/grow-planning/wrapped-2026`

const YEAR_FILE = 'year.json'
const MESSAGES_FILE = /^messages-.+\.json$/
const PAGE_FILE = 'wrapped-2026.html'
const assets = new URL('../assets/', import.meta.url)

/** Written whole or not at all, readable by this user alone. */
async function savePrivately(path, content) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const draft = `${path}.${randomUUID()}.tmp`
    try {
        // `wx` refuses a file or link that is already there.
        await writeFile(draft, content, { mode: 0o600, flag: 'wx' })
        await rename(draft, path)
    } catch (error) {
        await rm(draft, { force: true })
        throw error
    }
    return path
}

async function readJson(path, missing) {
    const text = await readFile(path, 'utf8').catch((error) => {
        throw error.code === 'ENOENT' ? new Error(missing) : error
    })
    try {
        return JSON.parse(text)
    } catch {
        throw new Error(`${path} is not valid JSON.`)
    }
}

async function fetchYear(folder, { home, loadCredential, request }) {
    const { alias, port, origin } = resolveConnection({}, await readConnectionSelection(home))
    const token = loadCredential(origin)
    const { data } = await request({
        alias,
        port,
        token,
        path: 'read',
        body: { operation: 'wrapped.year', input: { year: 2026 } },
        maxBytes: 4 * 1024 * 1024,
    })
    if (!data.wrapped) {
        // A year saved here belongs to another account or no longer holds.
        await rm(join(folder, YEAR_FILE), { force: true })
        throw new Error('Wrapped starts at 40 tracked hours in 2026. This account is not there yet.')
    }
    const { entries, tasks, projects, timeZones } = data.wrapped
    return {
        saved: await savePrivately(join(folder, YEAR_FILE), JSON.stringify(data.wrapped)),
        entries: entries.length,
        tasks: tasks.length,
        projects: projects.length,
        timeZones,
    }
}

async function saveMessages(folder, { home, environment }) {
    const { claude, codex, quarterHours, quarters } = await readAgentMessages(agentLogFolders(home, environment))
    const computer = hostname().replace(/[^A-Za-z0-9-]+/g, '-')
    return {
        saved: await savePrivately(join(folder, `messages-${computer}.json`), JSON.stringify(quarters)),
        claudeMessages: claude,
        codexMessages: codex,
        // The page itself dates each message in the time zones Grow recorded.
        countedFor: `2026 in ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
        quarterHours,
    }
}

async function checkedStories(path, wrapped) {
    if (!path) return []
    const result = readStories(await readJson(path, `There is no file at ${path}.`), wrapped)
    if (!result.ok) throw new Error(`The stories need changes:\n- ${result.problems.join('\n- ')}`)
    return result.stories
}

const isMessageTimes = (value) =>
    Array.isArray(value) &&
    value.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((part) => Number.isSafeInteger(part)))

async function readMessageTimes(folder) {
    const files = (await readdir(folder)).filter((name) => MESSAGES_FILE.test(name)).sort()
    return await Promise.all(
        files.map(async (name) => {
            const times = await readJson(join(folder, name), `There is no ${name}.`)
            if (!isMessageTimes(times)) throw new Error(`${name} must be a list of [minute, messages] pairs.`)
            return { name, times }
        })
    )
}

async function readContent(folder, { stories, includesMessages }) {
    const wrapped = await readJson(join(folder, YEAR_FILE), 'Run wrapped.mjs fetch first.')
    return {
        wrapped,
        // Privacy mode hides stories, so they are not read and their words stay out of the file.
        stories: wrapped.privacyMode ? [] : await checkedStories(stories, wrapped),
        messageFiles: includesMessages ? await readMessageTimes(folder) : [],
    }
}

async function buildPage(folder, additions) {
    const { wrapped, stories, messageFiles } = await readContent(folder, additions)
    const content = {
        wrapped,
        stories,
        messageTimes: messageFiles.map(({ times }) => times),
    }
    const page = await readFile(new URL(PAGE_FILE, assets), 'utf8')
    // Escaping every `<` keeps a task title from closing the script element it is stored in.
    const json = JSON.stringify(content).replaceAll('<', String.raw`\u003c`)
    return {
        saved: await savePrivately(
            join(folder, PAGE_FILE),
            page.replace('__WRAPPED_CONTENT__', () => json)
        ),
        stories: content.stories.length,
        messageFiles: messageFiles.map(({ name }) => name),
    }
}

export async function runWrapped(
    args,
    services = { home: homedir(), environment: process.env, loadCredential, request }
) {
    const [command, ...flags] = args
    const includesMessages = flags.includes('--include-messages')
    const rest = flags.filter((flag) => flag !== '--include-messages')
    const options = {}
    for (let index = 0; index < rest.length; index += 2) {
        const [flag, value] = rest.slice(index, index + 2)
        if (!['--folder', '--stories'].includes(flag) || value === undefined || options[flag]) throw new Error(usage)
        options[flag] = resolve(value)
    }
    const folder = options['--folder'] ?? join(services.home, '.local', 'share', 'grow-planning', 'wrapped-2026')
    const stories = options['--stories']
    const isPlain = !stories && !includesMessages
    if (command === 'fetch' && isPlain)
        return await fetchYear(folder, services).catch((error) => {
            if (existsSync(join(folder, YEAR_FILE)))
                error.message += ' The year saved earlier is unchanged; build from it only if it is the same account.'
            throw error
        })
    if (command === 'messages' && isPlain) return await saveMessages(folder, services)
    if (command === 'check' && stories) {
        const { wrapped, stories: checked, messageFiles } = await readContent(folder, { stories, includesMessages })
        if (wrapped.privacyMode)
            throw new Error(
                'This year was fetched in privacy mode, so the page shows no stories and none were checked. Build without --stories, or turn privacy mode off in Grow and fetch again.'
            )
        return pageTexts(wrapped, {
            stories: checked,
            messageTimes: messageFiles.map(({ times }) => times),
        })
    }
    if (command === 'build') return await buildPage(folder, { stories, includesMessages })
    throw new Error(usage)
}

if (
    process.argv[1] &&
    existsSync(process.argv[1]) &&
    fileURLToPath(import.meta.url) === realpathSync(resolve(process.argv[1]))
)
    runWrapped(process.argv.slice(2)).then(
        (result) => console.log(JSON.stringify(result, null, 2)),
        (error) => {
            console.error(error instanceof GrowError ? `${error.code}: ${error.message}` : error.message)
            process.exitCode = 1
        }
    )
