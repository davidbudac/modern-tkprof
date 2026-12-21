import type { ReactNode } from 'react'

/**
 * The 10046 cheatsheet's content: ways to switch SQL trace on, from the everyday to the rare. Each command was run on
 * Oracle 19.27 (CDB, in a PDB) and the trace it wrote was read back; the notes say what that showed. Notes on RAC and
 * client libraries come from Oracle's documentation (the lab has neither). Version marks name the release a feature
 * appeared in; everything here works on 19c.
 */
export interface Recipe {
  id: string
  title: string
  /** one line: whose work it traces, when to reach for it */
  when: string
  /** the release it needs, when older ones lack it */
  since?: string
  /** the code in the order it is run, one Copy each, so that a paste never switches trace on and off at once */
  steps: Step[]
  notes: ReactNode[]
}

/**
 * One block of code with its own Copy. `«…»` marks a value to change (an example SID, user, SQL_ID); it is shown
 * highlighted and copied without the marks.
 */
export interface Step {
  /** what the block does, when the recipe has more than one */
  label?: string
  code: string
}

export interface RecipeGroup {
  id: string
  title: string
  lead: ReactNode
  recipes: Recipe[]
}

/** The text a Copy puts on the clipboard: the code without the placeholder marks. */
export const plainCode = (code: string) => code.replace(/[«»]/g, '')

/** The code split at the placeholder marks: odd entries are the values to change. */
export const codeParts = (code: string) => code.split(/«([^»]*)»/)

const C = ({ children }: { children: ReactNode }) => <code className="mono">{children}</code>

export const groups: RecipeGroup[] = [
  {
    id: 'common',
    title: 'Common',
    lead: 'You can run the workload yourself, or you know the session, or the application runs on a connection pool.',
    recipes: [
      {
        id: 'own-event',
        title: 'Your own session: event 10046',
        when: 'You run the statements yourself, in SQL*Plus, SQLcl or SQL Developer. Works on every release.',
        steps: [
          {
            label: 'Switch on',
            code: `alter session set tracefile_identifier = '«mytest»';    -- the file ends in _mytest.trc
alter session set max_dump_file_size = unlimited;     -- 23ai and later cap it at 1G
alter session set events '10046 trace name context forever, level 12';`,
          },
          {
            label: 'Run the statements, then switch off and get the file name',
            code: `alter session set events '10046 trace name context off';
select value from v$diag_info where name = 'Default Trace File';`,
          },
        ],
        notes: [
          <>Level 12 is binds and waits; the levels table below has the rest. Level 28 adds plan statistics (STAT lines) after every execution, not only the first.</>,
          <>Needs the <C>ALTER SESSION</C> privilege (ORA-01031 without it). <C>tracefile_identifier</C> and <C>v$diag_info</C> work without it.</>,
          <>Set <C>tracefile_identifier</C> before switching trace on: it names the file from the next write on.</>,
          <>A statement's STAT lines are written after its last row is fetched, or when its cursor is closed. A cursor left half fetched when trace goes off has none; ending the session with <C>exit</C> instead of switching off writes them for every cursor still open.</>,
        ],
      },
      {
        id: 'own-sqltrace',
        title: 'Your own session: sql_trace or DBMS_SESSION',
        when: 'Level 12 plus the plan after every execution (level 28), written as named options.',
        since: '11g',
        steps: [
          { label: 'Switch on (event)', code: `alter session set events 'sql_trace wait=true, bind=true, plan_stat=all_executions';` },
          { label: 'Switch off (event)', code: `alter session set events 'sql_trace off';` },
          {
            label: 'Or switch on through the package',
            code: `begin
  dbms_session.session_trace_enable(waits => true, binds => true, plan_stat => 'ALL_EXECUTIONS');
end;
/`,
          },
          { label: 'Switch off (package)', code: 'exec dbms_session.session_trace_disable' },
        ],
        notes: [
          <>Both need <C>ALTER SESSION</C> too: <C>DBMS_SESSION</C> raises ORA-01031 without it.</>,
          <>Only the package sets <C>V$SESSION.SQL_TRACE</C> to ENABLED. The event, and <C>sql_trace = true</C>, leave it at DISABLED while they trace.</>,
          <><C>alter session set sql_trace = true</C>, like a bare <C>'sql_trace'</C> event, is level 1: no waits, no binds. Prefer the forms above.</>,
        ],
      },
      {
        id: 'by-hand',
        title: 'Running the statement yourself',
        when: 'You reproduce a slow statement by hand. Run it as the application does, and get all of it into the file.',
        steps: [
          {
            label: 'In the traced session',
            code: `variable cust_id number
exec :cust_id := «42»

set feedback only        -- fetch every row, print none (SQL*Plus 18c and later)
«select ... from orders where customer_id = :cust_id»;
set feedback on

select value from v$diag_info where name = 'Default Trace File';
exit                     -- writes the STAT lines of every cursor still open`,
          },
        ],
        notes: [
          <>Use a bind variable where the application has one: the same statement with a literal is another SQL_ID and can get another plan.</>,
          <>SQL*Plus and SQLcl fetch every row; <C>set feedback only</C> did, without printing them (checked on 19.27). SQL Developer's grid fetches only the first rows (50 by default) and leaves the cursor open: the trace then holds a partial fetch, and STAT lines that count those rows only. Run the statement in SQLcl or SQL*Plus.</>,
        ],
      },
      {
        id: 'other-session',
        title: 'Another session, by SID and serial#',
        when: 'Someone else’s session is running now: a batch job, a report, a dedicated application connection.',
        steps: [
          {
            label: 'Find it, and the file it will write',
            code: `select s.sid, s.serial#, s.username, s.program, s.module, s.sql_id,
       p.spid, p.tracefile
  from v$session s join v$process p on p.addr = s.paddr
 where s.username = '«SCOTT»';`,
          },
          {
            label: 'Switch on',
            code: `begin
  dbms_monitor.session_trace_enable(session_id => «123», serial_num => «4567»,
    waits => true, binds => true, plan_stat => 'ALL_EXECUTIONS');
end;
/`,
          },
          { label: 'Let it run, then switch off', code: 'exec dbms_monitor.session_trace_disable(session_id => «123», serial_num => «4567»)' },
        ],
        notes: [
          <>Needs <C>EXECUTE</C> on <C>DBMS_MONITOR</C> (the DBA role has it). The trace starts at once, even in the middle of a running call.</>,
          <>Always pass the serial#: with the SID alone, a later session that gets the same SID is traced too.</>,
          <>On RAC, run it on the session's instance: find the session in <C>GV$SESSION</C> (its <C>INST_ID</C>) and connect to that instance.</>,
          <><C>V$SESSION</C> shows it in <C>SQL_TRACE</C>, <C>SQL_TRACE_WAITS</C>, <C>SQL_TRACE_BINDS</C> and <C>SQL_TRACE_PLAN_STATS</C>.</>,
          <>This app does the same from <b>Connections</b> → a database → <b>Sessions</b> → <i>Trace on</i>.</>,
        ],
      },
      {
        id: 'pool',
        title: 'An application on a connection pool',
        when: 'A JDBC or application-server pool: one request’s work moves between sessions, and each session serves many users. Trace the work by what it is tagged with.',
        steps: [
          {
            label: 'What the pool’s sessions carry',
            code: `select service_name, module, action, client_identifier, program, count(*)
  from v$session
 where username = '«APP»'
 group by service_name, module, action, client_identifier, program
 order by count(*) desc;`,
          },
        ],
        notes: [
          <>Take the narrowest tag that marks the work: a client identifier (<i>By client identifier</i> below) or a module and action (<i>By service, module and action</i>). With neither, trace the statement (<i>One SQL_ID</i>), or give the application a service of its own and trace that.</>,
          <>Java tags its work on the connection: <C>conn.setClientInfo("OCSID.CLIENTID", "order-batch")</C>, likewise <C>OCSID.MODULE</C> and <C>OCSID.ACTION</C> (Oracle JDBC 12.1 and later); the values reach the database with the next call.</>,
          <>Not by SID: a pooled session runs whatever the pool hands it. A logon trigger misses the connections the pool opened before the trigger existed.</>,
        ],
      },
    ],
  },
  {
    id: 'less-common',
    title: 'Less common',
    lead: 'The session is not there yet, comes and goes, or you only want one statement. Check what is still on (below) when you are done.',
    recipes: [
      {
        id: 'sql-id',
        title: 'One SQL_ID, in whichever session runs it',
        when: 'One statement is slow, it runs from many sessions or a connection pool, and you know its SQL_ID.',
        since: '11g',
        steps: [
          {
            label: 'Switch on',
            code: `alter system set events
  'sql_trace [sql: «7c2fp8kz0fp4u»] wait=true, bind=true, plan_stat=all_executions';`,
          },
          { label: 'Wait until it has run, then switch off', code: `alter system set events 'sql_trace [sql: «7c2fp8kz0fp4u»] off';` },
        ],
        notes: [
          <>Traces that cursor and the SQL it runs (the statements inside a PL/SQL call, recursive SQL), not the rest of the session. Sessions already running it are picked up (12.2 missed them; fixed in 18c).</>,
          <>The file holds the statement's own calls and the waits inside them; not its PARSE calls, and not the time the application spent between statements (checked on 19.27). Enough for the statement's profile; for a session's response time, trace the session.</>,
          <>Several at once: <C>[sql: 7c2fp8kz0fp4u|g0rm3hdpk6z9p]</C>. In your own session only: <C>alter session set events</C> with the same text.</>,
          <>Each session writes its own file. Find them by the SQL_ID: <C>grep -l "sqlid='7c2fp8kz0fp4u'" *.trc</C>.</>,
          <>In a CDB, run it in the PDB. On 19c it did not reach CDB$ROOT sessions, but Oracle documents that an event set in one PDB can reach sessions in the others. Not kept over a restart. On RAC it is set on the instance you are connected to only: run it on each.</>,
        ],
      },
      {
        id: 'client-id',
        title: 'By client identifier',
        when: 'The application tags its sessions (end-to-end tracing) and a pool hands the work to different connections.',
        steps: [
          {
            label: 'Switch on',
            code: `begin
  dbms_monitor.client_id_trace_enable(client_id => '«order-batch»',
    waits => true, binds => true, plan_stat => 'ALL_EXECUTIONS');
end;
/`,
          },
          { label: 'Let it run, then switch off', code: `exec dbms_monitor.client_id_trace_disable(client_id => '«order-batch»')` },
        ],
        notes: [
          <>The application sets it per user or request: <C>dbms_session.set_identifier('order-batch')</C>, or from Java <C>setClientInfo("OCSID.CLIENTID", …)</C>. It is <C>V$SESSION.CLIENT_IDENTIFIER</C>.</>,
          <>Sessions with that identifier are traced at once, the connected ones included. <C>V$SESSION.SQL_TRACE</C> stays DISABLED: look in <C>DBA_ENABLED_TRACES</C>.</>,
          <>Stored in the database: it stays on, over restarts too and on every RAC instance, until you disable it.</>,
          <>The work lands in many files. Open them together as one trace set, or merge them with <C>trcsess</C> (see Afterwards).</>,
        ],
      },
      {
        id: 'serv-mod-act',
        title: 'By service, module and action',
        when: 'The application names its modules (DBMS_APPLICATION_INFO) and you want one module or action wherever it runs.',
        steps: [
          {
            label: 'Switch on',
            code: `begin
  dbms_monitor.serv_mod_act_trace_enable(
    service_name => '«pdb1»', module_name => '«BILLING»', action_name => dbms_monitor.all_actions,
    waits => true, binds => true, plan_stat => 'ALL_EXECUTIONS');
end;
/`,
          },
          {
            label: 'Let it run, then switch off (the same names)',
            code: `begin
  dbms_monitor.serv_mod_act_trace_disable(
    service_name => '«pdb1»', module_name => '«BILLING»', action_name => dbms_monitor.all_actions);
end;
/`,
          },
        ],
        notes: [
          <>The names must match <C>V$SESSION.SERVICE_NAME</C>, <C>MODULE</C> and <C>ACTION</C> exactly. Leave out <C>module_name</C> to trace the whole service; <C>module_name =&gt; null</C> means sessions without a module, not all of them.</>,
          <>Connected sessions are picked up. It is kept in <C>DBA_ENABLED_TRACES</C> until disabled, and the disable call has to repeat the same names. On RAC it traces every instance; <C>instance_name =&gt;</C> limits it to one.</>,
          <>In a CDB, naming the PDB's service is the way to trace one PDB only.</>,
        ],
      },
      {
        id: 'logon-trigger',
        title: 'Every new session of one user: a logon trigger',
        when: 'The session connects, works and disconnects before you could trace it by SID.',
        steps: [
          {
            label: 'Switch on: create the trigger',
            code: `create or replace trigger trace_scott_logon
  after logon on database
begin
  if user = '«SCOTT»' then
    execute immediate q'[alter session set tracefile_identifier = '«scott»']';
    execute immediate
      q'[alter session set events '10046 trace name context forever, level 12']';
  end if;
exception
  when others then null;   -- never block the logon
end;
/`,
          },
          {
            label: 'Switch off: drop it, then stop the sessions it traced',
            code: `drop trigger trace_scott_logon;

-- the sessions it traced keep writing until they end
select s.sid, s.serial#, s.username, s.program
  from v$session s join v$process p on p.addr = s.paddr
 where p.tracefile like '%\\_«scott».trc' escape '\\';

exec dbms_monitor.session_trace_disable(session_id => «123», serial_num => «4567»)`,
          },
        ],
        notes: [
          <>Its owner needs <C>ALTER SESSION</C> granted directly. A grant through a role does not count in a trigger: with a role only, SCOTT could not log in at all (ORA-04088, ORA-01031) until the handler was added, and then nothing was traced.</>,
          <>Creating it needs <C>ADMINISTER DATABASE TRIGGER</C>. In a CDB, create it in the PDB that SCOTT logs on to.</>,
          <>Only sessions that log on after it exists: a connection pool's open connections are not traced until the pool opens new ones, and the ones it traced stay traced after the drop. <C>V$PROCESS.TRACEFILE</C> carries the identifier, which finds them.</>,
        ],
      },
      {
        id: 'oradebug',
        title: 'A process, by OS pid: oradebug',
        when: 'As SYSDBA on the server, for any process: one you know from top or ps, a job slave, or a session you cannot reach otherwise.',
        steps: [
          {
            label: 'Switch on',
            code: `sqlplus / as sysdba
oradebug setospid «12345»         -- V$PROCESS.SPID (or: oradebug setorapid <V$PROCESS.PID>)
oradebug unlimit                -- no max_dump_file_size for this process
oradebug event 10046 trace name context forever, level 12
oradebug tracefile_name         -- the file it writes`,
          },
          { label: 'Let it run, then switch off (same process)', code: 'oradebug event 10046 trace name context off' },
        ],
        notes: [
          <>Also takes the named syntax: <C>oradebug event sql_trace wait=true, bind=true, plan_stat=all_executions</C>, and <C>oradebug event sql_trace off</C>.</>,
          <>Not in the documentation: a support tool that attaches to the process. <C>V$SESSION.SQL_TRACE</C> stays DISABLED.</>,
          <>With threaded execution (<C>threaded_execution = true</C>) several processes share an OS pid: use <C>setorapid</C>.</>,
        ],
      },
      {
        id: 'instance',
        title: 'Every session',
        when: 'Last resort: you cannot say which session or statement. Every session writes a file, so keep it short and watch the disk.',
        steps: [
          {
            label: 'Switch on',
            code: `begin
  dbms_monitor.database_trace_enable(waits => true, binds => true, plan_stat => 'ALL_EXECUTIONS');
end;
/`,
          },
          { label: 'A minute or two, then switch off', code: 'exec dbms_monitor.database_trace_disable' },
          { label: 'Or, kept only until the instance restarts: on', code: `alter system set events '10046 trace name context forever, level 12';` },
          { label: 'Off', code: `alter system set events '10046 trace name context off';` },
        ],
        notes: [
          <>Both reach the connected sessions at once (since 11g; on 10g <C>alter system</C> reached new sessions only). Run in a PDB on 19c, neither reached CDB$ROOT sessions.</>,
          <><C>ALTER SYSTEM SET EVENTS</C> needs the <C>ALTER SYSTEM</C> privilege. <C>DATABASE_TRACE_ENABLE</C> is kept in <C>DBA_ENABLED_TRACES</C> until disabled.</>,
          <>On RAC the package traces every instance (<C>instance_name =&gt;</C> limits it); the event only the instance you are connected to.</>,
          <>Look at the free space of the trace folder first (<C>df -h</C> on the <i>Diag Trace</i> folder, below): each session writes as fast as it calls the database.</>,
        ],
      },
    ],
  },
]

/** Where the trace lands, how to get it off the server, and how to check that nothing is left on. */
export const after: RecipeGroup = {
  id: 'after',
  title: 'Afterwards',
  lead: 'Trace files are written on the database server, in the ADR trace folder of the instance.',
  recipes: [
    {
      id: 'find-file',
      title: 'Find the file',
      when: 'Named <instance>_ora_<spid>[_<tracefile_identifier>].trc.',
      steps: [
        {
          label: 'Your own session',
          code: `select value from v$diag_info where name = 'Default Trace File';   -- the file
select value from v$diag_info where name = 'Diag Trace';           -- the folder`,
        },
        {
          label: 'Another session',
          code: `select p.tracefile
  from v$session s join v$process p on p.addr = s.paddr
 where s.sid = «123»;`,
        },
      ],
      notes: [
        <>Open the <C>.trc</C>; the <C>.trm</C> next to it is the index the database keeps for itself.</>,
        <>A parallel query writes a file per PX server (<C>…_p000_….trc</C>), shared server sessions spread over <C>…_s000_…</C> files; <C>tracefile_identifier</C> does not name these. Open them together as one trace set.</>,
        <><C>max_dump_file_size</C> is unlimited by default up to 21c. From 23ai it is 1G: the trace is written in 200 MB segments and the oldest but the first are deleted, so a long trace loses its middle. Set it to unlimited before tracing (<C>oradebug unlimit</C> for another process).</>,
        <>On RAC the file is on the server of the session's instance.</>,
      ],
    },
    {
      id: 'copy-off',
      title: 'Copy it off the server',
      when: 'You have a shell on the database server.',
      steps: [
        {
          label: 'On the server',
          code: `cd «/u01/app/oracle/diag/rdbms/orcl/ORCL/trace»   # the Diag Trace folder
ls -lt *«mytest»*.trc | head                      # newest first
df -h .                                         # room left for traces`,
        },
        {
          label: 'On your machine',
          code: 'scp oracle@«dbhost»:«/u01/app/oracle/diag/rdbms/orcl/ORCL/trace/ORCL_ora_12345_mytest.trc» .',
        },
      ],
      notes: [
        <>Trace files belong to the oracle user and are readable by its group only (mode 640 on 19.27): copy as oracle or as a member of its group.</>,
        <>Trace text compresses well: over a slow link, <C>gzip</C> a copy on the server and open the <C>.trc.gz</C> here as it is (a <C>.zip</C> of several files opens as one trace set).</>,
        <>This app does it for you: <b>Connections</b> → an ssh host → select the files → <i>Fetch</i> (compressed on the way, a broken copy resumes); <i>Follow</i> shows a file live while Oracle writes it.</>,
      ],
    },
    {
      id: 'spool-file',
      title: 'No access to the server: read it over SQL',
      when: 'You have a database login but no shell on the server.',
      since: '12.2',
      steps: [
        {
          label: 'Save as get_trace.sql and run it with @get_trace (termout off works in scripts only)',
          code: `set pages 0 lines 32767 trimspool on heading off feedback off termout off tab off
spool «ORCL_ora_12345_mytest».trc
select payload from v$diag_trace_file_contents
 where trace_filename = '«ORCL_ora_12345_mytest».trc'
 order by line_number;
spool off`,
        },
      ],
      notes: [
        <>Needs <C>SELECT</C> on <C>V_$DIAG_TRACE_FILE_CONTENTS</C> (or <C>SELECT_CATALOG_ROLE</C>). <C>V$DIAG_TRACE_FILE</C> lists the files. On 19c the spooled copy gave the same report as the original. On RAC, connect to the instance that wrote it.</>,
        <>A line longer than 4000 bytes (long SQL text, big binds) comes back in pieces that cannot be put in order reliably. Copy such traces off the server as files.</>,
        <>Slow: 0.4 to 1 MB/s on the lab (a 117 MB trace took five minutes). This app does it for you: <b>Connections</b> → a database → <b>Trace files</b> → <i>Fetch</i>; large files are faster over SSH.</>,
      ],
    },
    {
      id: 'trcsess',
      title: 'Merge files: trcsess',
      when: 'A client identifier, service or module traced many sessions and you want one file for one of them.',
      steps: [
        {
          label: 'On the server, in the trace folder',
          code: `trcsess output=order-batch.trc clientid=«order-batch» *.trc
trcsess output=billing.trc service=«pdb1» module=«BILLING» *.trc
trcsess output=one.trc session=«123.4567» *.trc`,
        },
      ],
      notes: [
        <>Ships with the database (<C>$ORACLE_HOME/bin</C>). Not needed for this app, which opens several files as one trace set, but it keeps a copy small.</>,
      ],
    },
    {
      id: 'still-on',
      title: 'Check that nothing is left on',
      when: 'After any of the less common ways, before you walk away.',
      steps: [
        {
          label: 'What is still switched on',
          code: `-- DBMS_MONITOR by client id, service/module/action and database: kept until disabled
select trace_type, primary_id, qualifier_id1, qualifier_id2, waits, binds, plan_stats
  from dba_enabled_traces;

-- DBMS_MONITOR / DBMS_SESSION on single sessions
select sid, serial#, username, sql_trace_waits, sql_trace_binds
  from v$session where sql_trace = 'ENABLED';

-- trace files written in the last five minutes: something is still tracing
select trace_filename, modify_time
  from v$diag_trace_file
 where modify_time > systimestamp - interval '5' minute
 order by modify_time desc;`,
        },
        {
          label: 'ALTER SYSTEM SET EVENTS: as SYSDBA, in the container where it was set',
          code: `oradebug setmypid
oradebug eventdump system`,
        },
        {
          label: 'Stop one session’s trace, however it was switched on',
          code: 'exec dbms_monitor.session_trace_disable(session_id => «123», serial_num => «4567»)',
        },
      ],
      notes: [
        <><C>V$SESSION.SQL_TRACE</C> shows only the single-session ways. A session traced by client id, module, a logon trigger, an event or oradebug reads DISABLED there. The recent files show them, among the background processes' own files: look for the names you traced.</>,
        <><C>SESSION_TRACE_DISABLE</C> also stopped a trace the session had switched on itself with an event (checked on 19.27); the call running at that moment still wrote its last line.</>,
        <>A logon trigger is visible as an object: <C>select owner, trigger_name from dba_triggers where triggering_event like 'LOGON%'</C>.</>,
      ],
    },
  ],
}

/** The 10046 levels and what each one adds; levels add up (28 = 4 + 8 + 16). */
export const levels: { level: string; option: string; adds: ReactNode }[] = [
  { level: '1', option: 'sql_trace', adds: <>statements, parse / exec / fetch calls, STAT lines after the first execution (<C>sql_trace = true</C>)</> },
  { level: '4', option: 'bind=true', adds: <>BINDS: the bind values</> },
  { level: '8', option: 'wait=true', adds: <>WAIT: every wait event, with its time</> },
  { level: '12', option: 'wait=true, bind=true', adds: <>both: the usual choice</> },
  { level: '16', option: 'plan_stat=all_executions', adds: <>STAT lines after every execution (11g)</> },
  { level: '32', option: 'plan_stat=never', adds: <>no STAT lines (11g)</> },
  { level: '64', option: 'plan_stat=adaptive', adds: <>STAT after the first execution, then again each time the cursor has used about another minute of DB time, over all its executions (11.2.0.2)</> },
]
