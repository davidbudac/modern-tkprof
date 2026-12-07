import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { afterOpen, afterSave, cleanPath, DialogDirs, parseDirs, placeOf, startDir } from './dialogdirs'

const P = path.posix
const W = path.win32

describe('dialog folders: rules', () => {
  it('takes the purposes it knows only', () => {
    expect(placeOf('traces')).toBe('traces')
    expect(placeOf('documents')).toBe('documents')
    for (const bad of ['Traces', 'cache', '', null, undefined, 1, {}]) expect(placeOf(bad)).toBeNull()
  })

  it('takes absolute paths only', () => {
    expect(cleanPath('/a/b/../c.trc', P)).toBe('/a/c.trc')
    expect(cleanPath('C:\\t\\x.trc', W)).toBe('C:\\t\\x.trc')
    for (const bad of ['', 'rel/x.trc', './x', '/a\0b', 'x'.repeat(5000), 7, null, ['/a']]) expect(cleanPath(bad, P)).toBeNull()
    expect(cleanPath('/' + 'x'.repeat(5000), P)).toBeNull()
  })

  it('reads a file of folders and drops what is not an absolute path', () => {
    expect(parseDirs({ traces: '/t/case1', traceFolders: 'rel', documents: 3, other: '/x' }, P)).toEqual({ traces: '/t/case1' })
    for (const bad of [null, 'x', [], 42]) expect(parseDirs(bad, P)).toEqual({})
  })

  it('files: the folder they are in; a folder: itself for files, its parent for folders', () => {
    const files = afterOpen({}, 'traces', false, '/t/case1/a.trc', P)
    expect(files).toEqual({ traces: '/t/case1' })
    const folder = afterOpen(files, 'traces', true, '/t/case2', P)
    expect(folder).toEqual({ traces: '/t/case2', traceFolders: '/t' })
    // files opened later move the files dialog, not the folder dialog
    expect(afterOpen(folder, 'traces', false, '/u/x.trc', P)).toEqual({ traces: '/u', traceFolders: '/t' })
    expect(afterOpen(folder, 'documents', false, '/d/conn.json', P)).toEqual({ traces: '/t/case2', traceFolders: '/t', documents: '/d' })
    expect(afterSave(folder, 'C:\\r\\report.html', W).documents).toBe('C:\\r')
  })

  it('starts in the first remembered folder that is still there', () => {
    const d = { traces: '/t/case2', traceFolders: '/t', documents: '/d' }
    const all = () => true
    expect(startDir(d, 'traces', false, all)).toBe('/t/case2')
    expect(startDir(d, 'traces', true, all)).toBe('/t')
    expect(startDir(d, 'documents', false, all)).toBe('/d')
    // gone: the other trace folder, else the system's choice
    expect(startDir(d, 'traces', false, (p) => p !== '/t/case2')).toBe('/t')
    expect(startDir(d, 'traces', true, (p) => p !== '/t')).toBe('/t/case2')
    expect(startDir(d, 'documents', false, () => false)).toBeUndefined()
    expect(startDir({}, 'traces', true, all)).toBeUndefined()
    expect(startDir({ traces: '/t' }, 'documents', false, all)).toBeUndefined()
  })
})

describe('dialog folders: the file', () => {
  const tmp: string[] = []
  afterEach(() => tmp.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
  const scratch = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mtk-dialogdirs-'))
    tmp.push(d)
    return d
  }

  it('keeps the folders over a restart and skips one that is gone', () => {
    const root = scratch()
    const file = path.join(root, 'data', 'dialog-dirs.json')
    const traces = path.join(root, 'traces', 'case1')
    const reports = path.join(root, 'reports')
    fs.mkdirSync(traces, { recursive: true })
    fs.mkdirSync(reports)
    fs.writeFileSync(path.join(traces, 'a.trc'), '')

    const a = new DialogDirs(() => file)
    expect(a.start('traces', false)).toBeUndefined()
    a.opened('traces', false, [path.join(traces, 'a.trc'), '/elsewhere/b.trc'])
    a.saved(path.join(reports, 'r.html'))
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ traces, documents: reports })

    const b = new DialogDirs(() => file)
    expect(b.start('traces', false)).toBe(traces)
    expect(b.start('traces', true)).toBe(traces)
    expect(b.start('documents', false)).toBe(reports)
    fs.rmSync(reports, { recursive: true })
    expect(b.start('documents', false)).toBeUndefined()
  })

  it('notes a trace opened without a dialog when it is there, as a file or a folder', () => {
    const root = scratch()
    const file = path.join(root, 'dialog-dirs.json')
    const folder = path.join(root, 'case2')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, 'x.trc'), '')
    const d = new DialogDirs(() => file)

    d.noted([path.join(folder, 'x.trc')])
    expect(d.start('traces', false)).toBe(folder)
    d.noted([folder])
    expect(d.start('traces', true)).toBe(root)
    // not there, relative, not a list: nothing changes
    for (const bad of [[path.join(root, 'gone.trc')], ['x.trc'], path.join(folder, 'x.trc'), [], null, [7]]) d.noted(bad)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ traces: folder, traceFolders: root })
  })

  it('starts empty from a file it cannot read, and says when it cannot write', () => {
    const root = scratch()
    const file = path.join(root, 'dialog-dirs.json')
    fs.writeFileSync(file, '{not json')
    const warned: string[] = []
    const d = new DialogDirs(() => file, (m) => warned.push(m))
    expect(d.start('documents', false)).toBeUndefined()
    d.saved(path.join(root, 'r.html'))
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ documents: root })

    const blocked = new DialogDirs(() => path.join(file, 'below-a-file.json'), (m) => warned.push(m))
    blocked.saved('/r/x.html')
    expect(warned).toHaveLength(1)
  })
})
