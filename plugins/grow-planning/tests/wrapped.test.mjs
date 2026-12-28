import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import claudeManifest from '../.claude-plugin/plugin.json' with { type: 'json' }
import plugin from '../plugin.json' with { type: 'json' }
import { byQuarter } from '../scripts/agent-messages.mjs'
import { GrowError } from '../scripts/client.mjs'
import { saveConnectionSelection } from '../scripts/connections.mjs'
import { runWrapped } from '../scripts/wrapped.mjs'

/** Two weeks of three-hour days: 42 hours. */
const YEAR = {
    year: 2026,
    privacyMode: false,
    days: 20,
    completedDays: 19,
    projects: [{ name: 'Thesis', color: 'blue', createdThisYear: true }],
    tasks: [{ title: 'Write </script><script>alert(1)</script>', project: 0, hoursToFinish: null }],
    entries: Array.from({ length: 14 }, (_, day) => ({
        startedAt: Date.UTC(2026, 0, 1 + day, 9) / 60_000,
        day,
        startMinute: 540,
        minutes: 180,
        kind: 'STUDY',
        task: 0,
    })),
    timeZones: [{ startedAt: 0, timeZone: 'UTC' }],
    lastYear: null,
    favoriteTimer: null,
    forecasts: [],
}
const STORY = {
    chapter: 'The thesis',
    title: 'All in',
    headline: 'The thesis took January',
    body: '**{hours:Thesis}** in {sessions:Thesis} sessions.',
    layout: 'weeks',
    groups: [{ name: 'Thesis', match: { projects: ['Thesis'] } }],
}

async function person(t) {
    const home = await mkdtemp(join(tmpdir(), 'grow-wrapped-'))
    t.after(() => rm(home, { recursive: true }))
    const folder = join(home, '.local', 'share', 'grow-planning', 'wrapped-2026')
    return {
        home,
        folder,
        write: async (path, value) => {
            await mkdir(dirname(join(home, path)), { recursive: true })
            await writeFile(join(home, path), typeof value === 'string' ? value : JSON.stringify(value))
            return join(home, path)
        },
        run: (args, services = {}) =>
            runWrapped(args, {
                home,
                environment: {},
                loadCredential: () => 'fixture-secret',
                request: () => assert.fail('no request expected'),
                ...services,
            }),
    }
}

void test('both plugin manifests carry one version', () => {
    assert.equal(claudeManifest.version, plugin.version)
    assert.equal(claudeManifest.name, plugin.name)
})

void test('fetch saves the year from the selected connection, readable by its owner alone', async (t) => {
    const { home, folder, run } = await person(t)
    await saveConnectionSelection({ alias: 'local', port: 4123, origin: 'http://127.0.0.1:4123' }, home)
    const requests = []
    const result = await run(['fetch'], {
        request: async (options) => {
            requests.push(options)
            return { data: { wrapped: YEAR } }
        },
    })
    assert.deepEqual(requests, [
        {
            alias: 'local',
            port: 4123,
            token: 'fixture-secret',
            path: 'read',
            body: { operation: 'wrapped.year', input: { year: 2026 } },
            maxBytes: 4 * 1024 * 1024,
        },
    ])
    assert.equal(result.entries, 14)
    assert.deepEqual(JSON.parse(await readFile(join(folder, 'year.json'), 'utf8')), YEAR)
    assert.equal((await stat(join(folder, 'year.json'))).mode & 0o777, 0o600)
    assert.equal((await stat(folder)).mode & 0o777, 0o700)
    // An outage keeps the saved year and says so.
    const offline = async () => {
        throw new GrowError('GROW_UNAVAILABLE', 'Grow did not answer.')
    }
    await assert.rejects(run(['fetch'], { request: offline }), /did not answer.*saved earlier is unchanged/)
    assert.deepEqual(JSON.parse(await readFile(join(folder, 'year.json'), 'utf8')), YEAR)
    await assert.rejects(run(['fetch'], { request: async () => ({ data: { wrapped: null } }) }), /40 tracked hours/)
    // The year of the account used before is not left to be built.
    await assert.rejects(run(['build']), /fetch first/)
})

void test('messages keeps the times a person wrote, and nothing else', async (t) => {
    const { home, folder, run, write } = await person(t)
    const claude = (timestamp, change = {}) => ({
        type: 'user',
        uuid: timestamp,
        timestamp,
        message: { role: 'user', content: 'private words' },
        ...change,
    })
    const typed = [
        claude('2026-03-01T10:01:00Z'),
        claude('2026-03-01T10:14:59Z', { message: { content: [{ type: 'text', text: 'private words' }] } }),
        claude('2026-03-01T10:15:00Z', { origin: { kind: 'human' } }),
    ]
    const notTyped = [
        claude('2026-03-02T10:00:00Z', { isMeta: true }),
        claude('2026-03-02T10:00:01Z', { isSidechain: true }),
        claude('2026-03-02T10:00:02Z', { isCompactSummary: true }),
        claude('2026-03-02T10:00:03Z', { origin: { kind: 'task-notification' } }),
        claude('2026-03-02T10:00:04Z', { message: { content: '<command-name>/clear</command-name>' } }),
        claude('2026-03-02T10:00:05Z', { message: { content: [{ type: 'tool_result', content: 'output' }] } }),
        claude('2026-03-02T10:00:06Z', { type: 'assistant' }),
        claude('2024-03-02T10:00:00Z'),
    ]
    // Kept, as it may be 2026 where the person was, but not counted as this year's here.
    const nextYear = [claude('2027-01-01T18:00:00Z')]
    const lines = (items) => items.map((item) => JSON.stringify(item)).join('\n')
    await write('.claude/projects/one/a.jsonl', `null\n${lines([...typed, ...notTyped, ...nextYear])}\n{"type":"us`)
    // Links are not followed out of the log folder, whole or broken.
    const outside = await write('elsewhere.jsonl', lines([claude('2026-03-06T10:00:00Z')]))
    await symlink(outside, join(home, '.claude/projects/one/link.jsonl'))
    await symlink(join(home, 'nowhere'), join(home, '.claude/projects/one/broken.jsonl'))
    // Resuming a session copies its lines into a new file.
    await write('.claude/projects/one/b.jsonl', lines(typed))
    const codex = (timestamp, text) => ({
        type: 'response_item',
        timestamp,
        payload: { role: 'user', content: [{ type: 'input_text', text }] },
    })
    await write(
        '.codex/sessions/2026/03/01/main.jsonl',
        lines([
            { type: 'session_meta', payload: { source: 'cli' } },
            codex('2026-03-01T10:20:00Z', '# AGENTS.md instructions'),
            codex('2026-03-01T10:20:01Z', '<environment_context>'),
            codex('2026-03-01T10:20:02Z', '<skill>\n<name>review</name>'),
            codex('2026-03-01T10:21:00Z', 'private words'),
        ])
    )
    await write(
        '.codex/sessions/2026/03/01/child.jsonl',
        lines([
            { type: 'session_meta', payload: { source: { subagent: 'review' } } },
            codex('2026-03-05T10:21:00Z', 'words of another agent'),
        ])
    )

    await write(
        '.codex/archived_sessions/old.jsonl',
        lines([
            { type: 'session_meta', payload: { source: 'cli' } },
            codex('2026-03-01T10:22:00Z', '<div> is not centred'),
        ])
    )

    const result = await run(['messages'])
    assert.deepEqual([result.claudeMessages, result.codexMessages], [3, 2])
    // Two quarter hours of March; the one of 2027 is saved but not counted.
    assert.equal(result.quarterHours, 2)
    assert.match(result.countedFor, /^2026 in \S+$/)
    const minute = (iso) => Date.parse(iso) / 60_000
    assert.deepEqual(JSON.parse(await readFile(result.saved, 'utf8')), [
        [minute('2026-03-01T10:01:00Z'), 2],
        [minute('2026-03-01T10:15:00Z'), 3],
        [minute('2027-01-01T18:00:00Z'), 1],
    ])
    assert.equal((await stat(result.saved)).mode & 0o777, 0o600)
    assert.equal(dirname(result.saved), folder)
})

void test('quarters start on the quarter hour and keep their first minute', () => {
    const at = (minute) => minute * 60_000
    assert.deepEqual(byQuarter([at(44.9), at(31), at(45)]), [
        [31, 2],
        [45, 1],
    ])
})

void test('check fills in the numbers of a story, or says what to change', async (t) => {
    const { run, write } = await person(t)
    const stories = await write('stories.json', [STORY])
    await assert.rejects(run(['check', '--stories', stories]), /fetch first/)
    await write('.local/share/grow-planning/wrapped-2026/year.json', YEAR)
    const pages = await run(['check', '--stories', stories])
    assert.deepEqual(
        pages.find((page) => page.title === 'All in'),
        {
            chapter: 'The thesis',
            title: 'All in',
            headline: 'The thesis took January',
            body: '42 hours in 14 sessions.',
        }
    )
    // With privacy mode on, the built page has no stories, so neither has the preview.
    await write('.local/share/grow-planning/wrapped-2026/year.json', { ...YEAR, privacyMode: true })
    const privatePages = await run(['check', '--stories', stories])
    assert.ok(privatePages.length > 0)
    assert.doesNotMatch(JSON.stringify(privatePages), /All in|Thesis/)
    await write('.local/share/grow-planning/wrapped-2026/year.json', YEAR)
    await write('stories.json', [{ ...STORY, layout: 'pie', body: '{hours:Garden}' }])
    await assert.rejects(run(['check', '--stories', stories]), /layout must be one of weeks, lanes/)
})

void test('build makes one page in which a title stays text', async (t) => {
    const { run, write, folder } = await person(t)
    await write('.local/share/grow-planning/wrapped-2026/year.json', YEAR)
    await write('.local/share/grow-planning/wrapped-2026/messages-desk.json', [[29_000_000, 2]])
    await write('.local/share/grow-planning/wrapped-2026/messages-idle.json', [])
    const stories = await write('stories.json', [STORY])
    assert.equal((await run(['build', '--stories', stories])).messageFiles.length, 0)
    const result = await run(['build', '--stories', stories, '--include-messages'])
    assert.equal(result.saved, join(folder, 'wrapped-2026.html'))
    assert.deepEqual(result.messageFiles, ['messages-desk.json', 'messages-idle.json'])
    const html = await readFile(result.saved, 'utf8')
    const [, json] = html.match(/<script type="application\/json" id="wrapped-content">(.*?)<\/script>/s)
    const content = JSON.parse(json)
    assert.deepEqual(content.wrapped, YEAR)
    assert.equal(content.stories[0].title, 'All in')
    assert.deepEqual(content.messageTimes, [[[29_000_000, 2]], []])
    assert.doesNotMatch(html, /<script>alert/)
    // A page built in privacy mode does not carry the words of its stories.
    await write('.local/share/grow-planning/wrapped-2026/year.json', { ...YEAR, privacyMode: true })
    // Hidden names no longer match its projects, which must not stop the build.
    await write('stories.json', [{ ...STORY, groups: [{ name: 'Thesis', match: { projects: ['Gone'] } }] }])
    assert.equal((await run(['build', '--stories', stories])).stories, 0)
    assert.doesNotMatch(await readFile(result.saved, 'utf8'), /The thesis took January/)
    // Its own policy refuses every request.
    assert.match(html, /default-src 'none'/)

    await write('.local/share/grow-planning/wrapped-2026/messages-desk.json', [{ text: 'hello' }])
    await assert.rejects(run(['build', '--include-messages']), /messages-desk\.json must be a list/)
})

void test('unknown commands and options explain themselves', async (t) => {
    const { run } = await person(t)
    for (const args of [
        [],
        ['publish'],
        ['build', '--out', 'x'],
        ['fetch', '--stories', 'x'],
        ['messages', '--include-messages'],
        ['check'],
    ])
        await assert.rejects(run(args), /wrapped\.mjs fetch/)
})
