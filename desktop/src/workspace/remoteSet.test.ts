import { describe, expect, it } from 'vitest'
import type { Entry } from '../connections/model'
import { cleanRemote, connectionsFor, copyStamp, filesOf, offlineOf, offlineText, originLabel, parseRemoteSpec, remotePathOf, remoteSummary, remoteTooltip, specText, splitPasted } from './remoteSet'

const ssh = (id: string, user: string, host: string, port = 0): Entry => ({ id, name: id.toUpperCase(), kind: 'ssh', host, port, user, transport: 'lib' }) as Entry
const db = (id: string): Entry => ({ id, name: id, kind: 'db', host: 'dbhost', port: 1521, user: 'system', service: 'x' }) as Entry

describe('parseRemoteSpec (the same lines the command line reads: internal/remote/filespec_test.go)', () => {
  const ok: [string, { user: string; host: string; port: number; path: string }][] = [
    ['oracle@dbhost:/u01/a.trc', { user: 'oracle', host: 'dbhost', port: 0, path: '/u01/a.trc' }],
    ['oracle@dbhost:2200:/u01/a.trc', { user: 'oracle', host: 'dbhost', port: 2200, path: '/u01/a.trc' }],
    ['oracle@db.example.com:22:/a.trc', { user: 'oracle', host: 'db.example.com', port: 22, path: '/a.trc' }],
    ['oracle@[::1]:/a.trc', { user: 'oracle', host: '::1', port: 0, path: '/a.trc' }],
    ['oracle@[::1]:2200:/a.trc', { user: 'oracle', host: '::1', port: 2200, path: '/a.trc' }],
    ['oracle@[fe80::1]:/x y/a.trc', { user: 'oracle', host: 'fe80::1', port: 0, path: '/x y/a.trc' }],
    ['oracle@dbhost:/home/a@b/x:y.trc', { user: 'oracle', host: 'dbhost', port: 0, path: '/home/a@b/x:y.trc' }],
    ['oracle@dbhost:/', { user: 'oracle', host: 'dbhost', port: 0, path: '/' }],
    ['ssh://oracle@dbhost/u01/a.trc', { user: 'oracle', host: 'dbhost', port: 0, path: '/u01/a.trc' }],
    ['ssh://oracle@dbhost:2200/u01/a.trc', { user: 'oracle', host: 'dbhost', port: 2200, path: '/u01/a.trc' }],
    ['SSH://oracle@dbhost/u01/a.trc', { user: 'oracle', host: 'dbhost', port: 0, path: '/u01/a.trc' }],
    ['ssh://oracle@[::1]:2200/u01/a.trc', { user: 'oracle', host: '::1', port: 2200, path: '/u01/a.trc' }],
    ['ssh://oracle@dbhost/u01/a%20b%23c.trc', { user: 'oracle', host: 'dbhost', port: 0, path: '/u01/a b#c.trc' }],
  ]
  it.each(ok)('%s is a remote file', (line, want) => {
    expect(parseRemoteSpec(line)).toEqual({ spec: want })
  })

  it('the scp form of a spec reads back as the spec', () => {
    for (const [line] of ok) {
      const r = parseRemoteSpec(line)
      expect(r && 'spec' in r).toBe(true)
      if (r && 'spec' in r) expect(parseRemoteSpec(specText(r.spec))).toEqual(r)
    }
  })

  it.each([
    '', 'x.trc', 'C:/x.trc', 'C:\\x.trc', '/abs/x.trc', './a@b:/x', 'dir/a@b:c', 'a@b:c', 'oracle@dbhost', 'oracle@dbhost:2200', 'oracle@[::1]:2200',
    'oracle@dbhost:2200:x.trc', 'oracle@dbhost:x.trc', '@dbhost:/x', 'oracle@:/x', 'oracle@:2200:/x', 'user name@dbhost:/x', 'oracle@[::1:/x',
    'oracle@[::1]x:/x', 'oracle@dbhost:22a:/x', 'https://oracle@dbhost/x', 'sftp://oracle@dbhost/x',
  ])('%j is a local line', (line) => {
    expect(parseRemoteSpec(line)).toBeNull()
  })

  it.each([
    ['oracle@dbhost:99999:/x', 'bad port'],
    ['oracle@dbhost:0:/x', 'bad port'],
    ['ssh://oracle@dbhost:99999/x', 'bad port'],
    ['ssh://dbhost/x', 'user is required'],
    ['ssh://:pw@dbhost/x', 'user is required'],
    ['ssh://oracle:pw@dbhost/x', 'password'],
    ['ssh://oracle@dbhost/x?y', 'percent-encoded'],
    ['ssh://oracle@dbhost/x#y', 'percent-encoded'],
    ['ssh://oracle@dbhost', 'absolute path'],
    ['ssh://oracle@dbhost/a%zz', 'invalid URL escape'],
    ['ssh:///x', 'user is required'],
    ['ssh://oracle@/x', 'no host'],
    ['ssh://oracle@dbhost/a%0Ab', 'bad character'],
    ['-oProxyCommand=x@dbhost:/x', 'bad host or user'],
    ['oracle@-oProxyCommand=x:/x', 'bad host or user'],
    ['ssh://oracle@-oProxyCommand=x/x', 'bad host or user'],
    ["oracle@db'host:/x", 'bad host or user'],
  ])('%s cannot be used: %s', (line, why) => {
    const r = parseRemoteSpec(line)
    expect(r && 'error' in r ? r.error : r).toContain(why)
  })
})

describe('connectionsFor', () => {
  const lab = ssh('lab', 'oracle', 'DbHost', 2200)
  it('matches the user, the host (any case) and the port, with 0 the same as 22', () => {
    const spec = (port: number) => ({ user: 'oracle', host: 'dbhost', port, path: '/x' })
    expect(connectionsFor(spec(2200), [lab])).toEqual([lab])
    expect(connectionsFor(spec(0), [lab])).toEqual([]) // 22, not 2200
    expect(connectionsFor(spec(22), [ssh('a', 'oracle', 'dbhost')])).toHaveLength(1)
    expect(connectionsFor(spec(0), [ssh('a', 'oracle', 'dbhost', 22)])).toHaveLength(1)
    expect(connectionsFor({ ...spec(2200), user: 'root' }, [lab])).toEqual([])
    expect(connectionsFor(spec(2200), [db('d')])).toEqual([])
  })
})

describe('splitPasted', () => {
  const lab = ssh('lab', 'oracle', 'dbhost', 2200)
  const prod = ssh('prod', 'oracle', 'prodhost')
  it('keeps local lines, groups remote ones by the connection that reaches them, and says what does not', () => {
    const r = splitPasted(
      ['/local/a.trc', 'oracle@dbhost:2200:/u01/a.trc', 'ssh://oracle@dbhost:2200/u01/b.trc', 'oracle@dbhost:2200:/u01/a.trc', 'oracle@prodhost:/p/c.trc', 'oracle@elsewhere:/e/1.trc', 'oracle@elsewhere:/e/2.trc', 'ssh://oracle:pw@dbhost/x', 'C:/x.trc'],
      [lab, prod, db('d')],
    )
    expect(r.local).toEqual(['/local/a.trc', 'C:/x.trc'])
    expect(r.remote.map((g) => [g.connection.id, g.paths])).toEqual([['lab', ['/u01/a.trc', '/u01/b.trc']], ['prod', ['/p/c.trc']]])
    expect(r.unmatched.map((u) => [u.spec.host, u.lines])).toEqual([['elsewhere', ['oracle@elsewhere:/e/1.trc', 'oracle@elsewhere:/e/2.trc']]])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0].line).toBe('ssh://oracle:pw@dbhost/x')
    expect(r.errors[0].message).toContain('password')
  })
  it('with no ssh connections every remote line is unmatched', () => {
    const r = splitPasted(['oracle@dbhost:/a.trc'], [])
    expect(r.remote).toEqual([])
    expect(r.unmatched).toHaveLength(1)
  })
})

describe('origin words', () => {
  const lab = ssh('lab', 'oracle', 'dbhost', 2200)
  it('names the connection and its address, or says it is gone', () => {
    expect(originLabel({ connection: 'lab' }, [lab])).toEqual({ name: 'LAB', target: 'oracle@dbhost:2200', gone: false })
    expect(originLabel({ connection: 'old' }, [lab])).toEqual({ name: 'old', target: '', gone: true })
    expect(remoteTooltip(originLabel({ connection: 'lab' }, [lab]), ['/u01/a.trc'])).toEqual(['LAB (oracle@dbhost:2200)', '/u01/a.trc'])
    expect(remoteTooltip(originLabel({ connection: 'old' }, [lab]), ['/u01/a.trc'])).toEqual(['old (connection removed)', '/u01/a.trc'])
  })
  it('summarises a file, a folder and a set', () => {
    const l = originLabel({ connection: 'lab' }, [lab])
    expect(remoteSummary(l, ['/u01/a.trc'])).toBe('LAB · /u01/a.trc')
    expect(remoteSummary(l, ['/u01/a.trc', '/u01/b.trc'])).toBe('LAB · 2 files in /u01')
    expect(remoteSummary(l, ['/u01/trace/'], 40)).toBe('LAB · /u01/trace/')
    expect(remoteSummary(l, ['/a.trc', '/b.trc'], 1)).toBe('LAB · 1 file in /')
  })
})

describe('cleanRemote', () => {
  it('reads a connection id and nothing else', () => {
    expect(cleanRemote({ connection: 'lab' })).toEqual({ connection: 'lab' })
    expect(cleanRemote({ connection: 'lab', junk: 1 })).toEqual({ connection: 'lab' })
    for (const v of [undefined, null, 'lab', 7, [], {}, { connection: '' }, { connection: 3 }]) expect(cleanRemote(v)).toBeUndefined()
  })
})

describe('local copies back to remote paths', () => {
  const cache = '/cache/remote/lab/0123456789ab'
  const info = { paths: [`${cache}/a.trc`, `${cache}/b.trc`], remote: { connection: 'lab', paths: ['/u01/trace/a.trc', '/u01/trace/b.trc'] } }
  it('maps a copy to the path it came from, and a chain part to its own name in the same remote folder', () => {
    expect(remotePathOf(`${cache}/b.trc`, info)).toBe('/u01/trace/b.trc')
    expect(remotePathOf(`${cache}/a_ora_1_1.trc`, info)).toBe('/u01/trace/a_ora_1_1.trc')
    expect(remotePathOf('/elsewhere/x.trc', info)).toBe('/elsewhere/x.trc')
  })
  it('leaves a local session alone', () => {
    expect(remotePathOf('/t/a.trc', { paths: ['/t/a.trc'] })).toBe('/t/a.trc')
    const files = [{ path: '/t/a.trc', name: 'a.trc', size: 1 }]
    expect(filesOf({ files, paths: ['/t/a.trc'] })).toBe(files)
  })
  it('gives the files of a remote session under their remote paths', () => {
    const files = [{ path: `${cache}/a.trc`, name: 'a.trc', size: 5 }, { path: `${cache}/c.trc`, name: 'c.trc', size: 6 }]
    expect(filesOf({ ...info, files }).map((f) => [f.path, f.size])).toEqual([['/u01/trace/a.trc', 5], ['/u01/trace/c.trc', 6]])
  })
})

describe('a session read from its copies because the host was unreachable', () => {
  const remote = { connection: 'lab', paths: ['/u01/a.trc'] }
  it('is read from what the engine says, and only when it says so', () => {
    expect(offlineOf({ remote: { ...remote, offline: true, copiedAt: '2026-12-21T13:03:09Z', offlineError: 'ssh: connect to host lab port 22: Connection refused' } }))
      .toEqual({ copiedAt: '2026-12-21T13:03:09Z', error: 'ssh: connect to host lab port 22: Connection refused' })
    expect(offlineOf({ remote: { ...remote, offline: true } })).toEqual({ copiedAt: '', error: '' }) // an engine that says no more still says it
    expect(offlineOf({ remote })).toBeUndefined()
    expect(offlineOf({ remote: { ...remote, offline: false } })).toBeUndefined()
    expect(offlineOf({})).toBeUndefined() // a local session
  })

  it('names the time of the copy the way the command line does (local time, to the minute)', () => {
    const d = new Date(2026, 11, 21, 9, 5, 59) // local time: the zone of the machine that runs the test does not matter
    expect(copyStamp(d.toISOString())).toBe('2026-12-21 09:05')
    expect(copyStamp('')).toBe('')
    expect(copyStamp('yesterday')).toBe('')
  })

  it('says what the trace is, and does not invent a time', () => {
    expect(offlineText({ copiedAt: new Date(2026, 11, 21, 13, 3).toISOString(), error: 'x' })).toBe('copy of 2026-12-21 13:03, because the host was unreachable')
    expect(offlineText({ copiedAt: '', error: '' })).toBe('an earlier copy, because the host was unreachable')
  })
})
