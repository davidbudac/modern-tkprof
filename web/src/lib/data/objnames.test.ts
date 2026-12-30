import { describe, expect, it } from 'vitest'
import { containerNames, DEFAULT_NAME_OPTS, nameOptsOf, objectNames, objParts, objText, splitOp, typeOfOp } from './objnames'
import { parseStat } from './readable'
import type { Marker, PlanLine } from './types'

const line = (obj: number, op: string, object: string): PlanLine => ({
  plan: 0, line: 1, id: 1, parentId: 0, pos: 1, depth: 0, obj, op, object, rows: 0, starts: 0, cr: 0, pr: 0, pw: 0, timeUs: 0, cost: 0, size: 0, card: 0, hasStats: true,
})

describe('object names', () => {
  it('read the type off a plan operation', () => {
    expect(typeOfOp('TABLE ACCESS FULL')).toBe('TABLE')
    expect(typeOfOp('INDEX RANGE SCAN')).toBe('INDEX')
    expect(typeOfOp('LOAD TABLE CONVENTIONAL')).toBe('TABLE')
    expect(typeOfOp('MAT_VIEW ACCESS FULL')).toBe('MATERIALIZED VIEW')
    expect(typeOfOp('HASH JOIN')).toBeUndefined()
  })
  it('come from the bundle first, then from the plans (io_waits: MTK_CUST, I_EXP_HEAD$), a later plan line filling in a type', () => {
    const names = objectNames(
      [{ id: 108609, owner: 'MTK', name: 'MTK_CUST', type: 'TABLE' }],
      [line(108609, 'TABLE ACCESS FULL', 'MTK_CUST'), line(721, 'HASH JOIN', 'I_EXP_HEAD$'), line(721, 'INDEX UNIQUE SCAN', 'I_EXP_HEAD$'), line(0, 'SORT AGGREGATE', '')],
    )
    expect(names.get(108609)).toEqual({ obj: 108609, name: 'MTK_CUST', owner: 'MTK', sub: undefined, type: 'TABLE', from: 'ref' })
    expect(names.get(721)).toEqual({ obj: 721, name: 'I_EXP_HEAD$', type: 'INDEX', from: 'plan' })
    expect(names.has(0)).toBe(false)
  })
  it('are written with what the options ask for', () => {
    const o = { obj: 5, name: 'SALES', owner: 'SH', sub: 'P2026Q1', type: 'TABLE PARTITION', from: 'ref' as const }
    expect(objText(o, DEFAULT_NAME_OPTS, 'PDB1')).toBe('SH.SALES.P2026Q1')
    expect(objText(o, { schema: false, pdb: true, sub: false, num: true }, 'PDB1')).toBe('PDB1/SALES #5')
    expect(objText({ obj: 9, from: 'none' }, DEFAULT_NAME_OPTS)).toBe('obj# 9')
    expect(objText({ obj: -1, from: 'none' }, DEFAULT_NAME_OPTS)).toBe('no object')
    expect(objParts({ obj: 721, name: 'I_EXP_HEAD$', from: 'plan' }, DEFAULT_NAME_OPTS)).toEqual({ name: 'I_EXP_HEAD$', known: true })
  })
  it('take their options back from storage, the defaults for what is missing', () => {
    expect(nameOptsOf({ pdb: true, schema: 'yes' })).toEqual({ ...DEFAULT_NAME_OPTS, pdb: true })
    expect(nameOptsOf(null)).toEqual(DEFAULT_NAME_OPTS)
  })
})

describe('container names', () => {
  it('come from the timestamp lines (PDB1(3)); other markers do not count', () => {
    const m = (kind: number, text: string): Marker => ({ line: 1, kind, text, time: '', hasTime: true })
    expect([...containerNames([m(1, 'PDB1(3)'), m(1, 'CDB$ROOT(1)'), m(1, ''), m(8, 'X(9)'), m(1, 'PDB1(3)')])]).toEqual([['3', 'PDB1'], ['1', 'CDB$ROOT']])
  })
})

// one STAT line each, read by the trace-line parser (readable.ts `parseStat`, the twin of `Builder.Stat`): both take the last word of the
// operation as the object of a line with an obj#
describe('splitOp', () => {
  const split = (stat: string) => { const s = parseStat(stat)!; return { parsed: [s.op, s.name ?? ''], ...splitOp({ op: s.op, object: s.name ?? '' }) } }
  it('leaves a plain line as the parser read it', () => {
    expect(split("STAT #139745604251096 id=2 cnt=100001 pid=1 pos=1 obj=108611 op='TABLE ACCESS FULL MTK_ORDERS (cr=498 pr=496 pw=0 str=1 time=634138 us cost=137 size=1300000 card=100000)'"))
      .toEqual({ parsed: ['TABLE ACCESS FULL', 'MTK_ORDERS'], op: 'TABLE ACCESS FULL', obj: 'MTK_ORDERS' })
    expect(split("STAT #1 id=3 cnt=6 pid=2 pos=1 obj=108613 op='INDEX RANGE SCAN MTK_ORDERS_CUST_IX (cr=2 pr=0 pw=0 str=1 time=18 us cost=1 size=0 card=5)'"))
      .toEqual({ parsed: ['INDEX RANGE SCAN', 'MTK_ORDERS_CUST_IX'], op: 'INDEX RANGE SCAN', obj: 'MTK_ORDERS_CUST_IX' })
    expect(split("STAT #1 id=4 cnt=1 pid=3 pos=1 obj=37 op='INDEX RANGE SCAN (MIN/MAX) I_OBJ2 (cr=2 pr=0 pw=0 str=1 time=9 us cost=2 size=0 card=1)'"))
      .toEqual({ parsed: ['INDEX RANGE SCAN (MIN/MAX)', 'I_OBJ2'], op: 'INDEX RANGE SCAN (MIN/MAX)', obj: 'I_OBJ2' })
    expect(split("STAT #1 id=1 cnt=0 pid=0 pos=1 obj=108611 op='LOAD TABLE CONVENTIONAL  MTK_ORDERS (cr=53 pr=0 pw=0 str=1 time=29200 us)'"))
      .toEqual({ parsed: ['LOAD TABLE CONVENTIONAL ', 'MTK_ORDERS'], op: 'LOAD TABLE CONVENTIONAL', obj: 'MTK_ORDERS' })
  })
  it('drops the partition bounds the parser took for the object (the names are invented)', () => {
    // "… T_PART PARTITION: KEY KEY": the parser's object is the last word, KEY
    expect(split("STAT #1 id=2 cnt=5 pid=1 pos=1 obj=77001 op='TABLE ACCESS FULL T_PART PARTITION: KEY KEY (cr=7 pr=0 pw=0 str=1 time=41 us cost=3 size=65 card=5)'"))
      .toEqual({ parsed: ['TABLE ACCESS FULL T_PART PARTITION: KEY', 'KEY'], op: 'TABLE ACCESS FULL', obj: 'T_PART' })
    expect(split("STAT #1 id=2 cnt=5 pid=1 pos=1 obj=77001 op='TABLE ACCESS FULL T_PART PARTITION: 1 1048575 (cr=7 pr=0 pw=0 str=1 time=41 us cost=3 size=65 card=5)'"))
      .toEqual({ parsed: ['TABLE ACCESS FULL T_PART PARTITION: 1', '1048575'], op: 'TABLE ACCESS FULL', obj: 'T_PART' })
    expect(split("STAT #1 id=3 cnt=5 pid=2 pos=1 obj=77005 op='INDEX RANGE SCAN T_PART_IX PARTITION: 3 3 (cr=2 pr=0 pw=0 str=1 time=11 us cost=1 size=0 card=5)'"))
      .toEqual({ parsed: ['INDEX RANGE SCAN T_PART_IX PARTITION: 3', '3'], op: 'INDEX RANGE SCAN', obj: 'T_PART_IX' })
    // the iterator above them has no object: its bounds go, nothing is taken for a name
    expect(split("STAT #1 id=1 cnt=5 pid=0 pos=1 obj=0 op='PARTITION RANGE ITERATOR PARTITION: KEY KEY (cr=7 pr=0 pw=0 str=1 time=52 us cost=3 size=65 card=5)'"))
      .toEqual({ parsed: ['PARTITION RANGE ITERATOR PARTITION: KEY KEY', ''], op: 'PARTITION RANGE ITERATOR', obj: '' })
  })
  it('finds the object a line without an obj# keeps in its operation, and none where there is none', () => {
    expect(split("STAT #1 id=1 cnt=1 pid=0 pos=1 obj=0 op='FIXED TABLE FULL X$KXFPSST (cr=0 pr=0 pw=0 str=1 time=33 us cost=0 size=13 card=1)'"))
      .toEqual({ parsed: ['FIXED TABLE FULL X$KXFPSST', ''], op: 'FIXED TABLE FULL', obj: 'X$KXFPSST' })
    expect(split("STAT #1 id=1 cnt=1 pid=0 pos=1 obj=0 op='SORT AGGREGATE (cr=8 pr=0 pw=0 str=1 time=82 us)'"))
      .toEqual({ parsed: ['SORT AGGREGATE', ''], op: 'SORT AGGREGATE', obj: '' })
    expect(split("STAT #1 id=5 cnt=4 pid=4 pos=1 obj=0 op='PX SEND QC (RANDOM) :TQ10003 (cr=0 pr=0 pw=0 str=0 time=0 us cost=5 size=52 card=4)'"))
      .toEqual({ parsed: ['PX SEND QC (RANDOM) :TQ10003', ''], op: 'PX SEND QC (RANDOM) :TQ10003', obj: '' })
  })
  it('takes the name without its schema or quotes, and the operation in upper case', () => {
    expect(splitOp({ op: 'table access full', object: '"MTK"."MTK_CUST"' })).toEqual({ op: 'TABLE ACCESS FULL', obj: 'MTK_CUST' })
  })
})
